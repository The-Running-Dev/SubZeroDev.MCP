// The .NET conformance host. conformance/README.md says what any host does.

using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using SubZeroDev.MCP.Content;
using SubZeroDev.MCP.Contracts;
using SubZeroDev.MCP.Server;

var json = new JsonSerializerOptions(JsonSerializerOptions.Web)
{
    DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
};
var scenario = JsonSerializer.Deserialize<Scenario>(await File.ReadAllTextAsync(args[0]), json)!;
var gate = new Lock();
List<CallNote> calls = [];
List<AuditRecord> audit = [];

ToolHandler Noted(string name) => async (arguments, call) =>
{
    var note = new CallNote(name, arguments.Clone());
    lock (gate)
    {
        calls.Add(note);
    }

    call.CancellationToken.Register(() => note.Aborted = true);
    return await Synthetic.Run(name, arguments, call.CancellationToken);
};

var providers = scenario.Providers.Select(descriptor => new Provider
{
    Descriptor = descriptor,
    Handlers = (scenario.Handlers ?? Synthetic.Names(descriptor)).Distinct()
        .ToDictionary(name => name, Noted),
}).ToList();

IReadOnlyList<(string? Permission, SourceState State)> sources = [];

if (scenario.Content is not null)
{
    sources = await Load(scenario.Content);
    providers.Add(ContentProvider.Create(new ContentOptions
    {
        Sources = () => [.. sources.Select(source => source.State)],
        Visible = (sourceId, call) =>
        {
            var needed = sources.FirstOrDefault(source => source.State.SourceId == sourceId).Permission;
            return needed is null || call.Caller.Permissions.Contains(needed);
        },
    }));
}

ToolPolicy? policy = scenario.Policy switch
{
    "show_all" => (caller, tool, _, _) =>
        ValueTask.FromResult(new Visibility(true, caller.Permissions.Contains(tool.Permission))),
    "fail" => (_, _, _, _) => throw new InvalidOperationException("The policy cannot answer"),
    _ => null,
};

ContractServer server;
try
{
    server = ContractServer.Create(new ContractServerOptions
    {
        Config = scenario.Config,
        Providers = providers,
        Policy = policy,
        Authenticate = (request, endpoint) =>
        {
            var sent = request.Headers.Authorization.ToString();
            var token = scenario.Tokens?.FirstOrDefault(entry => sent == $"Bearer {entry.Token}");
            var held = token is not null && token.Audience == endpoint
                && DateTimeOffset.Parse(token.ExpiresAt, CultureInfo.InvariantCulture) > DateTimeOffset.UtcNow;
            return ValueTask.FromResult(held ? new Caller(token!.Permissions, token.Token) : null);
        },
        Audit = record =>
        {
            lock (gate)
            {
                audit.Add(record);
            }

            return ValueTask.CompletedTask;
        },
    });
}
catch (StartupException error)
{
    Console.WriteLine(JsonSerializer.Serialize(new { startupError = error.Code }));
    return 1;
}

// Reads each bundle with the content package's own reader.
static async Task<IReadOnlyList<(string? Permission, SourceState State)>> Load(IReadOnlyList<ContentSource> content)
{
    var loaded = new List<(string? Permission, SourceState State)>();
    foreach (var source in content)
    {
        if (source.Snapshot is not { } snapshot)
        {
            loaded.Add((source.Permission, new SourceState(source.SourceId)));
            continue;
        }

        var files = snapshot.Documents.ToDictionary(file => $"docs/{file.Key}.json", file => file.Value);
        files.Add("manifest.json", snapshot.Manifest);
        var bundle = await BundleReader.ReadAsync((path, _) =>
            ValueTask.FromResult(files.TryGetValue(path, out var text) ? Encoding.UTF8.GetBytes(text) : null));
        loaded.Add((source.Permission, new SourceState(source.SourceId, new ActiveSnapshot(bundle, snapshot.VerifiedAt, snapshot.Stale))));
    }

    return loaded;
}

static WebApplicationBuilder Listener()
{
    var builder = WebApplication.CreateBuilder();
    builder.Logging.ClearProviders();
    builder.WebHost.UseUrls("http://127.0.0.1:0");
    return builder;
}

static string Address(WebApplication app) =>
    app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First();

var serving = Listener();
serving.Services.AddContractMcpServer(server);
await using var mcp = serving.Build();
mcp.UseContractMcpServer();

await using var control = Listener().Build();
// A GET answers with what was noted; a POST replaces the content sources.
control.Run(async context =>
{
    if (HttpMethods.IsPost(context.Request.Method))
    {
        try
        {
            // The driver names no content type, which the request extensions insist on.
            var content = await JsonSerializer.DeserializeAsync<List<ContentSource>>(context.Request.Body, json);
            sources = await Load(content!);
        }
        catch (Exception error) when (error is BundleException or JsonException)
        {
            context.Response.StatusCode = StatusCodes.Status500InternalServerError;
            await context.Response.WriteAsync(error.Message);
        }

        return;
    }

    byte[] events;
    lock (gate)
    {
        events = JsonSerializer.SerializeToUtf8Bytes(new { calls, audit }, json);
    }

    context.Response.ContentType = "application/json";
    await context.Response.Body.WriteAsync(events);
});

await mcp.StartAsync();
await control.StartAsync();
Console.WriteLine(JsonSerializer.Serialize(new { url = Address(mcp), control = Address(control) }));

// The driver ends stdin to stop the host.
await Console.OpenStandardInput().CopyToAsync(Stream.Null);
return 0;

internal sealed record Held(string Token, string Audience, string ExpiresAt, IReadOnlyList<string> Permissions);

internal sealed record Scenario(
    JsonElement Config,
    IReadOnlyList<JsonElement> Providers,
    IReadOnlyList<string>? Handlers,
    IReadOnlyList<Held>? Tokens,
    string? Policy,
    IReadOnlyList<ContentSource>? Content);

internal sealed record Snapshot(string Manifest, Dictionary<string, string> Documents, string VerifiedAt, bool Stale);

internal sealed record ContentSource(string SourceId, string? Permission, Snapshot? Snapshot);

internal sealed class CallNote(string tool, JsonElement arguments)
{
    public string Tool { get; } = tool;

    public JsonElement Arguments { get; } = arguments;

    public bool Aborted { get; set; }
}

internal static class Synthetic
{
    public static IEnumerable<string> Names(JsonElement descriptor) =>
        descriptor.TryGetProperty("tools", out var tools) && tools.ValueKind == JsonValueKind.Array
            ? tools.EnumerateArray()
                .Where(tool => tool.ValueKind == JsonValueKind.Object && tool.TryGetProperty("name", out _))
                .Select(tool => tool.GetProperty("name").GetString()!)
            : [];

    public static async Task<JsonElement> Run(string name, JsonElement arguments, CancellationToken cancel)
    {
        switch (name)
        {
            case "synthetic_echo":
            case "synthetic_note":
                return Element(new { text = arguments.GetProperty("text") });
            case "synthetic_admin":
                return Element(new { text = "admin" });
            case "synthetic_wait":
                var ms = arguments.GetProperty("ms").GetDouble();
                await Task.Delay(TimeSpan.FromMilliseconds(ms), cancel);
                return Element(new { waitedMs = arguments.GetProperty("ms") });
            case "synthetic_slow":
                await Task.Delay(Timeout.Infinite, cancel);
                return default;
            case "synthetic_fail":
                return arguments.GetProperty("mode").GetString() switch
                {
                    "throw" => throw new InvalidOperationException("private detail"),
                    "not_found" => throw new ToolException(ErrorCodes.NotFound),
                    "bad_output" => Element(new { text = 1 }),
                    _ => Element(new { text = new string('x', 2000) }),
                };
            default:
                return Element(new { });
        }
    }

    private static JsonElement Element<T>(T value) => JsonSerializer.SerializeToElement(value);
}
