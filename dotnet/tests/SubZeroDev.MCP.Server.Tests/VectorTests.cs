using System.Text.Json;
using SubZeroDev.MCP.Contracts;

namespace SubZeroDev.MCP.Server.Tests;

public sealed class VectorTests
{
    private static JsonElement Vectors(string name)
    {
        using var document = JsonDocument.Parse(File.ReadAllBytes(Path.Combine(AppContext.BaseDirectory, "vectors", name)));
        return document.RootElement.Clone();
    }

    private static JsonElement Case(string file, string name) =>
        Vectors(file).EnumerateArray().Single(c => c.GetProperty("name").GetString() == name);

    private static TheoryData<string> Names(string file) =>
        [.. Vectors(file).EnumerateArray().Select(c => c.GetProperty("name").GetString()!)];

    private static string[] Strings(JsonElement holder, string name) =>
        holder.TryGetProperty(name, out var list) ? [.. list.EnumerateArray().Select(v => v.GetString()!)] : [];

    public static TheoryData<string> Validation() => Names("validation.json");

    public static TheoryData<string> Startups() => Names("startup.json");

    public static TheoryData<string> Requests() => Names("http.json");

    [Theory]
    [MemberData(nameof(Validation))]
    public void ArgumentsAreChecked(string name)
    {
        var vector = Case("validation.json", name);
        var failures = ValueCheck.Failures(vector.GetProperty("schema"), vector.GetProperty("instance"));

        Assert.Equal(vector.GetProperty("valid").GetBoolean(), failures is null);
        if (failures is not null)
        {
            Assert.Equal(Strings(vector, "paths"), failures);
        }
    }

    [Theory]
    [MemberData(nameof(Startups))]
    public void StartupIsChecked(string name)
    {
        var vector = Case("startup.json", name);
        var handlers = Strings(vector, "handlers")
            .ToDictionary(tool => tool, _ => (ToolHandler)((arguments, _) => ValueTask.FromResult(arguments)));
        var options = new ContractServerOptions
        {
            Config = vector.GetProperty("config"),
            Providers = [.. vector.GetProperty("providers").EnumerateArray()
                .Select(descriptor => new Provider { Descriptor = descriptor, Handlers = handlers })],
        };

        if (vector.GetProperty("error").GetString() is { } code)
        {
            Assert.Equal(code, Assert.Throws<StartupException>(() => ContractServer.Create(options)).Code);
        }
        else
        {
            Assert.NotNull(ContractServer.Create(options));
        }
    }

    [Theory]
    [MemberData(nameof(Requests))]
    public void HostAndOriginAreChecked(string name)
    {
        var vector = Case("http.json", name);
        string[] hosts = vector.TryGetProperty("allowedHosts", out _)
            ? Strings(vector, "allowedHosts")
            : ["localhost", "127.0.0.1", "[::1]"];
        var origin = vector.TryGetProperty("origin", out var sent) ? sent.GetString() : null;

        Assert.Equal(
            vector.GetProperty("accepted").GetBoolean(),
            Http.HostAllowed(vector.GetProperty("host").GetString(), hosts)
                && Http.OriginAllowed(origin, Strings(vector, "allowedOrigins")));
    }
}
