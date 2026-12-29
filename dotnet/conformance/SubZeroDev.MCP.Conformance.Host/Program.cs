// The .NET conformance host. conformance/README.md says what any host does. It serves no content
// sources: the .NET content package does not exist yet.

using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using SubZeroDev.MCP.Contracts;
using SubZeroDev.MCP.Server;

var json = new JsonSerializerOptions(JsonSerializerOptions.Web)
{
    DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
};
var scenario = JsonSerializer.Deserialize<Scenario>(await File.ReadAllTextAsync(args[0]), json)!;
if (scenario.Content is not null)
{
    throw new NotSupportedException("This host serves no content sources");
}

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
control.Run(async context =>
{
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
    JsonElement? Content);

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
