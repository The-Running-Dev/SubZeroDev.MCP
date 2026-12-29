using System.Text.Json;
using System.Text.RegularExpressions;
using SubZeroDev.MCP.Contracts;

namespace SubZeroDev.MCP.Server;

internal sealed record ExposedTool(ToolDescriptor Descriptor, ToolHandler Handler)
{
    public ToolInfo Info { get; } = new(Descriptor.Name, Descriptor.Permission, Descriptor.Effect);
}

// Resources are present when a provider has them and the endpoint exposes both tools behind them.
// Tools are sorted by name.
internal sealed record Endpoint(
    string Id,
    string Path,
    IReadOnlyList<string>? AnonymousPermissions,
    IReadOnlyDictionary<string, ExposedTool> Tools,
    ResourceSet? Resources)
{
    public bool IsPublic => AnonymousPermissions is not null;
}

internal sealed record Setup(
    IReadOnlyList<string> AllowedHosts,
    IReadOnlyList<string> AllowedOrigins,
    long MaxRequestBytes,
    IReadOnlyList<Endpoint> Endpoints);

// The startup checks of contract/spec/configuration.md, in its order. Each one covers every endpoint
// and every installed provider before the next one starts.
internal static class Startup
{
    public static Setup Check(JsonElement config, IReadOnlyList<Provider> providers)
    {
        foreach (var endpoint in Items(Member(config, "endpoints")))
        {
            if (endpoint.ValueKind != JsonValueKind.Object)
            {
                continue;
            }

            var access = Member(endpoint, "access");
            if (access is null || (access is { ValueKind: JsonValueKind.Object } && Member(access, "mode") is null))
            {
                Fail("access_mode_missing", Text(Member(endpoint, "id")));
            }
        }

        if (!Shapes.Config(config))
        {
            Fail("config_invalid", "the configuration does not match its schema");
        }

        var declared = config.GetProperty("endpoints").EnumerateArray().Select(Read).ToList();
        if ((Repeated(declared.Select(e => e.Id)) ?? Repeated(declared.Select(e => e.Path))) is { } shared)
        {
            Fail("duplicate_endpoint", shared);
        }

        var tools = providers
            .SelectMany(provider => Items(Member(provider.Descriptor, "tools")))
            .Where(tool => tool.ValueKind == JsonValueKind.Object)
            .ToList();
        foreach (var tool in tools)
        {
            if (Member(tool, "permission") is null)
            {
                Fail("permission_missing", Text(Member(tool, "name")));
            }
        }

        foreach (var tool in tools)
        {
            foreach (var member in (string[])["inputSchema", "outputSchema"])
            {
                if (Member(tool, member) is { } schema
                    && (SchemaProfile.Violations(schema).Count > 0 || Text(Member(schema, "type")) != "object"))
                {
                    Fail("schema_outside_profile", $"{Text(Member(tool, "name"))} {member}");
                }
            }
        }

        foreach (var provider in providers)
        {
            if (!Representable(provider.Descriptor) || !Shapes.Descriptor(provider.Descriptor))
            {
                Fail("descriptor_invalid", Text(Member(Member(provider.Descriptor, "provider"), "id")));
            }
        }

        var installed = new Dictionary<string, (Provider Code, ProviderDescriptor Descriptor)>(StringComparer.Ordinal);
        foreach (var provider in providers)
        {
            var descriptor = Parse(provider.Descriptor);
            if (!installed.TryAdd(descriptor.Provider.Id, (provider, descriptor)))
            {
                Fail("duplicate_provider", descriptor.Provider.Id);
            }
        }

        foreach (var id in declared.SelectMany(e => e.Providers))
        {
            if (!installed.ContainsKey(id))
            {
                Fail("unknown_provider", id);
            }
        }

        // Every name each endpoint's providers offer, once.
        var offered = declared.Select(endpoint =>
        {
            var found = new Dictionary<string, (ToolDescriptor Tool, ToolHandler? Handler)>(StringComparer.Ordinal);
            foreach (var (code, descriptor) in endpoint.Providers.Select(id => installed[id]))
            {
                foreach (var tool in descriptor.Tools)
                {
                    if (!found.TryAdd(tool.Name, (tool, code.Handlers.GetValueOrDefault(tool.Name))))
                    {
                        Fail("duplicate_tool_name", $"{endpoint.Id} {tool.Name}");
                    }
                }
            }

            return found;
        }).ToList();

        var exposed = declared.Select((endpoint, index) =>
        {
            foreach (var name in endpoint.Expose.Concat(endpoint.AllowWrites))
            {
                if (!offered[index].ContainsKey(name))
                {
                    Fail("unknown_tool", $"{endpoint.Id} {name}");
                }
            }

            return endpoint.Expose.Order(StringComparer.Ordinal).Select(name => offered[index][name]).ToList();
        }).ToList();

        for (var index = 0; index < declared.Count; index++)
        {
            var endpoint = declared[index];
            if (endpoint.Anonymous is not null
                && exposed[index].FirstOrDefault(e => e.Tool.Effect == Effect.Write).Tool is { } write)
            {
                Fail("write_tool_on_public_endpoint", $"{endpoint.Id} {write.Name}");
            }
        }

        for (var index = 0; index < declared.Count; index++)
        {
            foreach (var (tool, _) in exposed[index])
            {
                if (tool.Effect == Effect.Write && !declared[index].AllowWrites.Contains(tool.Name))
                {
                    Fail("write_not_enabled", $"{declared[index].Id} {tool.Name}");
                }
            }
        }

        for (var index = 0; index < declared.Count; index++)
        {
            foreach (var (tool, handler) in exposed[index])
            {
                if (handler is null)
                {
                    Fail("handler_missing", $"{declared[index].Id} {tool.Name}");
                }
            }
        }

        // Resources are code, not configuration, so a mistake in them has no code of the contract.
        foreach (var (code, descriptor) in installed.Values)
        {
            if (code.Resources is not { } resources)
            {
                continue;
            }

            foreach (var name in (string[])[resources.List.Tool, resources.Read.Tool])
            {
                if (descriptor.Tools.FirstOrDefault(tool => tool.Name == name)?.Effect != Effect.Read)
                {
                    throw new InvalidOperationException(
                        $"Resources of {descriptor.Provider.Id}: {name} is not its read tool");
                }
            }
        }

        var endpoints = declared.Select((endpoint, index) =>
        {
            var found = endpoint.Providers.Select(id => installed[id].Code.Resources).OfType<ResourceSet>().ToList();
            if (found.Count > 1)
            {
                throw new InvalidOperationException($"Endpoint {endpoint.Id}: only one provider may have resources");
            }

            var resources = found.FirstOrDefault();
            if (resources is not null
                && !(endpoint.Expose.Contains(resources.List.Tool) && endpoint.Expose.Contains(resources.Read.Tool)))
            {
                resources = null;
            }

            return new Endpoint(
                endpoint.Id,
                endpoint.Path,
                endpoint.Anonymous,
                exposed[index].ToDictionary(
                    e => e.Tool.Name, e => new ExposedTool(e.Tool, e.Handler!), StringComparer.Ordinal),
                resources);
        }).ToList();

        var http = Member(config, "http");
        var hosts = Strings(Member(http, "allowedHosts"));
        return new Setup(
            hosts.Count > 0 ? hosts : ["localhost", "127.0.0.1", "[::1]"],
            Strings(Member(http, "allowedOrigins")),
            Member(http, "maxRequestBytes") is { } limit ? Shapes.Integer(limit) : 65536,
            endpoints);
    }

    private sealed record Declared(
        string Id,
        string Path,
        IReadOnlyList<string>? Anonymous,
        IReadOnlyList<string> Providers,
        IReadOnlyList<string> Expose,
        IReadOnlyList<string> AllowWrites);

    private static Declared Read(JsonElement endpoint)
    {
        var access = endpoint.GetProperty("access");
        return new Declared(
            endpoint.GetProperty("id").GetString()!,
            endpoint.GetProperty("path").GetString()!,
            access.GetProperty("mode").GetString() == "public" ? Strings(Member(access, "anonymousPermissions")) : null,
            Strings(Member(endpoint, "providers")),
            Strings(Member(endpoint, "expose")),
            Strings(Member(endpoint, "allowWrites")));
    }

    // Copied, so that disposing what was passed in afterwards changes nothing that is served.
    private static ProviderDescriptor Parse(JsonElement descriptor)
    {
        var info = descriptor.GetProperty("provider");
        return new ProviderDescriptor
        {
            ContractVersion = descriptor.GetProperty("contractVersion").GetString()!,
            Provider = new ProviderInfo
            {
                Id = info.GetProperty("id").GetString()!,
                Title = info.GetProperty("title").GetString()!,
            },
            Tools = [.. descriptor.GetProperty("tools").EnumerateArray().Select(tool => new ToolDescriptor
            {
                Name = tool.GetProperty("name").GetString()!,
                Title = tool.GetProperty("title").GetString()!,
                Description = tool.GetProperty("description").GetString()!,
                InputSchema = tool.GetProperty("inputSchema").Clone(),
                OutputSchema = tool.GetProperty("outputSchema").Clone(),
                Effect = tool.GetProperty("effect").GetString() == "write" ? Effect.Write : Effect.Read,
                Permission = tool.GetProperty("permission").GetString()!,
                Output = new ToolOutput { Untrusted = tool.GetProperty("output").GetProperty("untrusted").GetBoolean() },
                Limits = new ToolLimits
                {
                    TimeoutMs = Shapes.Integer(tool.GetProperty("limits").GetProperty("timeoutMs")),
                    MaxResultBytes = Shapes.Integer(tool.GetProperty("limits").GetProperty("maxResultBytes")),
                },
            })],
        };
    }

    public static bool Representable(JsonElement value)
    {
        try
        {
            CanonicalJson.Canonicalize(value);
            return true;
        }
        catch (ArgumentException)
        {
            return false;
        }
    }

    private static void Fail(string code, string detail) => throw new StartupException(code, detail);

    private static string? Repeated(IEnumerable<string> values)
    {
        var seen = new HashSet<string>(StringComparer.Ordinal);
        return values.FirstOrDefault(value => !seen.Add(value));
    }

    private static JsonElement? Member(JsonElement? value, string name) =>
        value is { ValueKind: JsonValueKind.Object } holder && holder.TryGetProperty(name, out var found) ? found : null;

    private static List<JsonElement> Items(JsonElement? value) =>
        value is { ValueKind: JsonValueKind.Array } array ? [.. array.EnumerateArray()] : [];

    private static List<string> Strings(JsonElement? value) => [.. Items(value).Select(item => item.GetString()!)];

    // For details of a failure only, where what was declared may be anything.
    private static string Text(JsonElement? value)
    {
        try
        {
            return value is { ValueKind: JsonValueKind.String } text ? text.GetString()! : "?";
        }
        catch (InvalidOperationException)
        {
            return "?";
        }
    }
}

// The shapes of endpoint-config.schema.json and provider.schema.json. The profile of the tool schemas
// is checked separately.
internal static partial class Shapes
{
    public static bool Config(JsonElement config) =>
        Object(config, ["endpoints"], new()
        {
            ["http"] = http => Object(http, [], new()
            {
                ["allowedHosts"] = v => Array(v, item => Matches(item, Host()), least: 1),
                ["allowedOrigins"] = v => Array(v, item => Matches(item, Origin())),
                ["maxRequestBytes"] = Positive,
            }),
            ["endpoints"] = v => Array(v, Endpoint, least: 1),
        });

    private static bool Endpoint(JsonElement endpoint) =>
        Object(endpoint, ["id", "path", "access", "providers", "expose"], new()
        {
            ["id"] = v => Matches(v, Id()),
            ["path"] = v => Matches(v, Path()),
            ["access"] = access => Object(access, ["mode", "anonymousPermissions"], new()
            {
                ["mode"] = v => Is(v, "public"),
                ["anonymousPermissions"] = v => Array(v, item => Matches(item, Permission()), unique: true),
            }) || Object(access, ["mode"], new() { ["mode"] = v => Is(v, "authenticated") }),
            ["providers"] = v => Array(v, item => item.ValueKind == JsonValueKind.String, unique: true),
            ["expose"] = v => Array(v, ToolName, unique: true),
            ["allowWrites"] = v => Array(v, ToolName, unique: true),
        });

    public static bool Descriptor(JsonElement descriptor) =>
        Object(descriptor, ["contractVersion", "provider", "tools"], new()
        {
            ["contractVersion"] = v => Is(v, "1.0"),
            ["provider"] = provider => Object(provider, ["id", "title"], new()
            {
                ["id"] = v => Matches(v, Id()),
                ["title"] = Filled,
            }),
            ["tools"] = v => Array(v, Tool),
        });

    private static bool Tool(JsonElement tool) =>
        Object(tool, ["name", "title", "description", "inputSchema", "outputSchema", "effect", "permission", "output", "limits"], new()
        {
            ["name"] = ToolName,
            ["title"] = Filled,
            ["description"] = Filled,
            ["inputSchema"] = _ => true,
            ["outputSchema"] = _ => true,
            ["effect"] = v => Is(v, "read") || Is(v, "write"),
            ["permission"] = v => Matches(v, Permission()),
            ["output"] = output => Object(output, ["untrusted"], new()
            {
                ["untrusted"] = v => v.ValueKind is JsonValueKind.True or JsonValueKind.False,
            }),
            ["limits"] = limits => Object(limits, ["timeoutMs", "maxResultBytes"], new()
            {
                ["timeoutMs"] = Positive,
                ["maxResultBytes"] = Positive,
            }),
        });

    public static bool ToolName(JsonElement value) => Matches(value, Name());

    public static bool IsToolName(string name) => Name().IsMatch(name);

    // 1.0 and 1e3 are integers, and a bound past the range of a long is as good as no bound.
    public static long Integer(JsonElement value) => (long)Math.Min(value.GetDouble(), long.MaxValue / 2);

    private static bool Positive(JsonElement value) =>
        value.ValueKind == JsonValueKind.Number && value.TryGetDouble(out var number)
        && double.IsInteger(number) && number >= 1;

    private static bool Object(JsonElement value, string[] required, Dictionary<string, Func<JsonElement, bool>> members) =>
        value.ValueKind == JsonValueKind.Object
        && required.All(name => value.TryGetProperty(name, out _))
        && value.EnumerateObject().All(member =>
            Known(member, members) is { } check && check(member.Value));

    // A name holding a lone surrogate cannot be read, and is no known member.
    private static Func<JsonElement, bool>? Known(JsonProperty member, Dictionary<string, Func<JsonElement, bool>> members)
    {
        try
        {
            return members.GetValueOrDefault(member.Name);
        }
        catch (InvalidOperationException)
        {
            return null;
        }
    }

    private static bool Array(JsonElement value, Func<JsonElement, bool> item, int least = 0, bool unique = false) =>
        value.ValueKind == JsonValueKind.Array
        && value.GetArrayLength() >= least
        && value.EnumerateArray().All(item)
        && (!unique || value.EnumerateArray().Select(v => v.GetString()).Distinct(StringComparer.Ordinal).Count()
            == value.GetArrayLength());

    private static bool Is(JsonElement value, string text) =>
        value.ValueKind == JsonValueKind.String && value.ValueEquals(text);

    private static bool Filled(JsonElement value) =>
        value.ValueKind == JsonValueKind.String && value.GetRawText().Length > 2;

    private static bool Matches(JsonElement value, Regex pattern)
    {
        try
        {
            return value.ValueKind == JsonValueKind.String && pattern.IsMatch(value.GetString()!);
        }
        catch (InvalidOperationException)
        {
            return false;
        }
    }

    [GeneratedRegex(@"^([a-z0-9.-]+|\[[0-9a-f:.]+\])(?![\s\S])")]
    private static partial Regex Host();

    [GeneratedRegex(@"^https?://([a-z0-9.-]+|\[[0-9a-f:.]+\])(:[0-9]{1,5})?(?![\s\S])")]
    private static partial Regex Origin();

    [GeneratedRegex(@"^[a-z][a-z0-9-]{0,63}(?![\s\S])")]
    private static partial Regex Id();

    [GeneratedRegex(@"^(/|(/[a-z0-9_~-][a-z0-9._~-]*)+)(?![\s\S])")]
    private static partial Regex Path();

    [GeneratedRegex(@"^(?!.*__)[a-z][a-z0-9_]{0,63}(?![\s\S])")]
    private static partial Regex Name();

    [GeneratedRegex(@"^[!-~]{1,128}(?![\s\S])")]
    private static partial Regex Permission();
}
