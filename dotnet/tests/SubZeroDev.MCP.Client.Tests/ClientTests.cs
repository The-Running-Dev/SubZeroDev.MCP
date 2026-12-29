using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using SubZeroDev.MCP.Contracts;

namespace SubZeroDev.MCP.Client.Tests;

// What a caller of the client sees when a call works, is denied, is invalid, takes too long or is
// canceled. conformance/client.test.ts asks the same of the TypeScript client.
public sealed class ClientTests
{
    private const string EveryToolDigest = "sha256:a38d53c7e4fdc5d075dba25beb06ec9c11b16e9f0813988db6d34db366d0fa6a";

    private static readonly string[] Settings = ["auto", "2025-06-18", "2025-11-25", "2026-07-28"];

    private static CancellationToken Cancel => TestContext.Current.CancellationToken;

    private static JsonNode Vector(string name) =>
        JsonNode.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "vectors", name)))!;

    private static JsonArray Strings(params IEnumerable<string> values) =>
        new([.. values.Select(value => (JsonNode)value)]);

    private static JsonObject Token(string name, string[] permissions, string expiresAt = "2999-01-01T00:00:00Z") => new()
    {
        ["token"] = name,
        ["audience"] = "main",
        ["expiresAt"] = expiresAt,
        ["permissions"] = Strings(permissions),
    };

    private static JsonObject Scenario(string provider, JsonNode tools, JsonArray providers, params JsonObject[] tokens) => new()
    {
        ["config"] = new JsonObject
        {
            ["endpoints"] = new JsonArray(new JsonObject
            {
                ["id"] = "main",
                ["path"] = "/mcp",
                ["access"] = new JsonObject { ["mode"] = "authenticated" },
                ["providers"] = Strings(provider),
                ["expose"] = Strings(tools.AsArray().Select(tool => tool!["name"]!.GetValue<string>())),
                ["allowWrites"] = provider == "synthetic" ? Strings("synthetic_note") : new JsonArray(),
            }),
        },
        ["providers"] = providers,
        ["tokens"] = new JsonArray([.. tokens]),
    };

    private static JsonObject Synthetic()
    {
        var provider = Vector("provider.json");
        return Scenario(
            "synthetic",
            provider["tools"]!,
            new JsonArray(provider),
            Token("reader", ["synthetic.read"]),
            Token("writer", ["synthetic.read", "synthetic.write", "synthetic.admin"]),
            Token("expired", ["synthetic.read"], "2000-01-01T00:00:00Z"));
    }

    private static Task<McpContractClient> Connect(
        Host host,
        string token = "writer",
        string protocolVersion = "auto",
        string? digest = null,
        long maxResultBytes = 1_048_576,
        Uri? url = null,
        TimeSpan? timeout = null,
        Func<CancellationToken, ValueTask<string>>? source = null) =>
        McpContractClient.ConnectAsync(
            new McpContractClientOptions
            {
                Url = url ?? host.Url,
                Token = source ?? (_ => ValueTask.FromResult(token)),
                ProtocolVersion = protocolVersion,
                ExpectedContractDigest = digest,
                MaxResultBytes = maxResultBytes,
                Timeout = timeout ?? TimeSpan.FromSeconds(30),
            },
            Cancel);

    private static async Task<McpContractException> Refusal(Func<Task> action) =>
        await Assert.ThrowsAsync<McpContractException>(action);

    private static void Refused(
        McpContractException error,
        string code,
        string category,
        bool retryable = false,
        bool outcomeUnknown = false) =>
        Assert.Equal(
            (code, category, retryable, outcomeUnknown),
            (error.Code, error.Category, error.Retryable, error.OutcomeUnknown));

    private static Dictionary<string, object?> Arguments(string name, object value) => new() { [name] = value };

    [Fact]
    public async Task EveryProtocolSettingListsCallsAndAgreesOnTheDigest()
    {
        await using var host = await Host.StartAsync(Synthetic());
        foreach (var setting in Settings)
        {
            await using var client = await Connect(host, protocolVersion: setting, digest: EveryToolDigest);
            Assert.Equal(setting == "auto" ? "2026-07-28" : setting, client.ProtocolVersion);
            Assert.Equal(EveryToolDigest, client.ContractDigest());
            var echoed = await client.CallToolAsync("synthetic_echo", Arguments("text", "a"), cancellationToken: Cancel);
            Assert.Equal("a", echoed.Data.GetProperty("text").GetString());
            Assert.True(echoed.Untrusted);
            Assert.False((await client.CallToolAsync("synthetic_admin", cancellationToken: Cancel)).Untrusted);
            var noted = await client.CallToolAsync("synthetic_note", Arguments("text", "b"), cancellationToken: Cancel);
            Assert.Equal("b", noted.Data.GetProperty("text").GetString());
        }
    }

    [Fact]
    public async Task ACallerSeesItsOwnToolsAndAnotherDigestRefusesTheConnection()
    {
        await using var host = await Host.StartAsync(Synthetic());
        await using var client = await Connect(host, "reader");
        var names = (await client.ListToolsAsync(cancellationToken: Cancel)).Select(tool => tool.Name).ToList();
        Assert.DoesNotContain("synthetic_note", names);
        Assert.DoesNotContain("synthetic_admin", names);
        var error = await Refusal(() => Connect(host, "reader", digest: EveryToolDigest));
        Assert.Equal("precondition_failed", error.Code);
    }

    [Fact]
    public async Task DeniedCallsSayWhy()
    {
        await using var host = await Host.StartAsync(Synthetic());
        foreach (var setting in Settings)
        {
            foreach (var bad in new[] { "", "expired", "nobody" })
            {
                Refused(
                    await Refusal(() => Connect(host, bad, setting)),
                    "authentication_required",
                    "authorization");
            }

            await using var client = await Connect(host, "reader", setting);
            // Hidden from this caller, and not there at all: told apart by nothing.
            foreach (var name in new[] { "synthetic_note", "synthetic_admin", "no_such_tool" })
            {
                var error = await Refusal(() =>
                    client.CallToolAsync(name, Arguments("text", "a"), cancellationToken: Cancel));
                Assert.Equal("not_found", error.Code);
                Assert.NotNull(error.CorrelationId);
            }

            Assert.Empty(await host.CallsAsync());
        }
    }

    [Fact]
    public async Task InvalidAndFailingCallsCarryTheContractError()
    {
        await using var host = await Host.StartAsync(Synthetic());
        foreach (var setting in Settings)
        {
            await using var client = await Connect(host, protocolVersion: setting);
            var invalid = await Refusal(() =>
                client.CallToolAsync("synthetic_echo", Arguments("text", 1), cancellationToken: Cancel));
            Refused(invalid, "invalid_arguments", "validation");
            Assert.Equal(["/text"], invalid.Paths!);
            Assert.NotNull(invalid.CorrelationId);

            foreach (var (mode, code, category) in new[]
            {
                ("throw", "internal", "infrastructure"),
                ("not_found", "not_found", "not_found"),
                ("too_large", "result_too_large", "limit"),
            })
            {
                var error = await Refusal(() =>
                    client.CallToolAsync("synthetic_fail", Arguments("mode", mode), cancellationToken: Cancel));
                Refused(error, code, category);
                Assert.Equal(code, error.Message);
            }

            // The server's own time limit on a read is safe to try again.
            Refused(
                await Refusal(() => client.CallToolAsync("synthetic_slow", cancellationToken: Cancel)),
                "timeout",
                "timeout",
                retryable: true);
        }
    }

    [Fact]
    public async Task ACanceledCallAndOneOverTheTimeLimitEndInTheServerToo()
    {
        await using var host = await Host.StartAsync(Synthetic());
        var count = 0;
        foreach (var setting in Settings)
        {
            await using var client = await Connect(host, protocolVersion: setting);

            using var cancel = CancellationTokenSource.CreateLinkedTokenSource(Cancel);
            var waiting = client.CallToolAsync(
                "synthetic_wait", Arguments("ms", 20000), cancellationToken: cancel.Token);
            count++;
            await host.UntilAsync(calls => calls.Count == count);
            await cancel.CancelAsync();
            Refused(await Refusal(() => waiting), "canceled", "timeout");
            await host.UntilAsync(calls => calls[^1].Aborted);

            Refused(
                await Refusal(() => client.CallToolAsync(
                    "synthetic_wait", Arguments("ms", 20000), TimeSpan.FromMilliseconds(500), Cancel)),
                "timeout",
                "timeout",
                retryable: true);
            count++;
            await host.UntilAsync(calls => calls.Count == count && calls[^1].Aborted);

            // The connection still works.
            var echoed = await client.CallToolAsync("synthetic_echo", Arguments("text", "a"), cancellationToken: Cancel);
            Assert.Equal("a", echoed.Data.GetProperty("text").GetString());
            count++;

            var already = await Refusal(() => client.CallToolAsync(
                "synthetic_echo", Arguments("text", "a"), cancellationToken: new CancellationToken(true)));
            Assert.Equal("canceled", already.Code);
            Assert.Equal(count, (await host.CallsAsync()).Count);
        }
    }

    [Fact]
    public async Task AWriteWhoseResultIsRefusedIsNotSafeToRepeat()
    {
        await using var host = await Host.StartAsync(Synthetic());
        await using var client = await Connect(host, maxResultBytes: 200);
        var large = Arguments("text", new string('x', 500));
        Refused(
            await Refusal(() => client.CallToolAsync("synthetic_note", large, cancellationToken: Cancel)),
            "result_too_large",
            "limit",
            outcomeUnknown: true);
        Refused(
            await Refusal(() => client.CallToolAsync("synthetic_echo", large, cancellationToken: Cancel)),
            "result_too_large",
            "limit");
        Assert.Equal(2, (await host.CallsAsync()).Count);
    }

    private static Answer? OnCall(string? method, Answer answer) => method == "tools/call" ? answer : null;

    private static JsonObject Result(JsonObject result) => new() { ["result"] = result };

    [Fact]
    public async Task AWriteIsSentOnceWhateverTheServerAnswers()
    {
        await using var host = await Host.StartAsync(Synthetic());
        using var other = new Proxy(host.Url, _ => new Answer(200));
        var elicitation = new JsonObject
        {
            ["method"] = "elicitation/create",
            ["params"] = new JsonObject
            {
                ["mode"] = "form",
                ["message"] = "Name?",
                ["requestedSchema"] = new JsonObject { ["type"] = "object", ["properties"] = new JsonObject() },
            },
        };
        var answers = new (string Name, Answer Answer)[]
        {
            ("the call again", new(200, Result(new() { ["resultType"] = "input_required", ["requestState"] = "a" }))),
            ("more input", new(200, Result(new()
            {
                ["resultType"] = "input_required",
                ["inputRequests"] = new JsonObject { ["name"] = elicitation },
            }))),
            ("a header mismatch", new(400, new()
            {
                ["error"] = new JsonObject { ["code"] = -32020, ["message"] = "Header mismatch" },
            })),
            ("a redirect", new(307, Location: other.Url)),
            ("no structured result", new(200, Result(new()
            {
                ["resultType"] = "complete",
                ["content"] = new JsonArray(new JsonObject { ["type"] = "text", ["text"] = "{}" }),
            }))),
        };
        foreach (var (name, answer) in answers)
        {
            foreach (var setting in Settings)
            {
                using var proxy = new Proxy(host.Url, method => OnCall(method, answer));
                await using var client = await Connect(host, protocolVersion: setting, url: proxy.Url);
                var error = await Refusal(() =>
                    client.CallToolAsync("synthetic_note", Arguments("text", "a"), cancellationToken: Cancel));
                Assert.Equal(
                    (name, setting, "internal", false, true, 1),
                    (name, setting, error.Code, error.Retryable, error.OutcomeUnknown, proxy.Calls));
            }
        }

        Assert.Equal(0, other.Requests);
    }

    [Fact]
    public async Task AWriteThatWasSentAndNotAnsweredIsNotSafeToRepeat()
    {
        await using var host = await Host.StartAsync(Synthetic());
        foreach (var setting in Settings)
        {
            using var proxy = new Proxy(host.Url, method => OnCall(method, Answer.Never));
            await using var client = await Connect(host, protocolVersion: setting, url: proxy.Url);
            Task Note(TimeSpan? timeout = null, CancellationToken? token = null) =>
                client.CallToolAsync("synthetic_note", Arguments("text", "a"), timeout, token ?? Cancel);
            async Task Arrived(int count)
            {
                while (proxy.Calls < count)
                {
                    await Task.Delay(10, Cancel);
                }
            }

            Refused(
                await Refusal(() => Note(TimeSpan.FromMilliseconds(500))),
                "timeout",
                "timeout",
                outcomeUnknown: true);

            using var cancel = CancellationTokenSource.CreateLinkedTokenSource(Cancel);
            var canceled = Note(token: cancel.Token);
            await Arrived(2);
            await cancel.CancelAsync();
            Refused(await Refusal(() => canceled), "canceled", "timeout", outcomeUnknown: true);

            var closed = Note();
            await Arrived(3);
            await client.DisposeAsync();
            Refused(await Refusal(() => closed), "upstream_unavailable", "upstream", outcomeUnknown: true);
        }
    }

    [Fact]
    public async Task AWriteThatWasNeverSentIsSafeToRepeat()
    {
        await using var host = await Host.StartAsync(Synthetic());
        foreach (var setting in Settings)
        {
            using var proxy = new Proxy(host.Url, _ => null);
            Func<ValueTask<string>> source = () => ValueTask.FromResult("writer");
            await using var client = await Connect(
                host, protocolVersion: setting, url: proxy.Url, source: _ => source());
            Task Note(object value) => client.CallToolAsync(
                "synthetic_note", Arguments("text", value), TimeSpan.FromMilliseconds(300), Cancel);

            source = () => throw new InvalidOperationException("no token");
            Refused(await Refusal(() => Note("a")), "upstream_unavailable", "upstream", retryable: true);

            // The token comes after the time is up: the call must not follow it out.
            source = async () =>
            {
                await Task.Delay(600, Cancel);
                return "writer";
            };
            Refused(await Refusal(() => Note("a")), "timeout", "timeout", retryable: true);
            await Task.Delay(600, Cancel);

            source = () => ValueTask.FromResult("writer");
            Refused(await Refusal(() => Note(double.NaN)), "invalid_arguments", "validation");
            Assert.Equal(0, proxy.Calls);
        }
    }

    [Fact]
    public async Task ARefusalForTheScopeItLacksSaysSo()
    {
        await using var host = await Host.StartAsync(Synthetic());
        var forbidden = new Answer(403, Challenge: "Bearer error=\"insufficient_scope\", scope=\"synthetic.write\"");
        foreach (var setting in Settings)
        {
            using var proxy = new Proxy(host.Url, method => OnCall(method, forbidden));
            await using var client = await Connect(host, protocolVersion: setting, url: proxy.Url);
            Refused(
                await Refusal(() =>
                    client.CallToolAsync("synthetic_note", Arguments("text", "a"), cancellationToken: Cancel)),
                "insufficient_scope",
                "authorization");
        }
    }

    [Fact]
    public async Task AServerThatNeverFinishesTheHandshakeIsGivenUpOn()
    {
        await using var host = await Host.StartAsync(Synthetic());
        using var proxy = new Proxy(
            host.Url, method => method == "notifications/initialized" ? Answer.Never : null);
        foreach (var setting in new[] { "2025-06-18", "2025-11-25" })
        {
            var error = await Refusal(() => Connect(
                host, protocolVersion: setting, url: proxy.Url, timeout: TimeSpan.FromSeconds(1)));
            Assert.Equal("timeout", error.Code);
        }
    }

    [Fact]
    public async Task TheSizeOfAResultCountsItsTextAsItIs()
    {
        await using var host = await Host.StartAsync(Synthetic());
        await using var client = await Connect(host, maxResultBytes: 3200);
        var text = new string('\u00e9', 300);
        var echoed = await client.CallToolAsync("synthetic_echo", Arguments("text", text), cancellationToken: Cancel);
        Assert.Equal(text, echoed.Data.GetProperty("text").GetString());
    }

    [Fact]
    public async Task AServerThatIsNotThereAndAVersionThatIsNotOne()
    {
        var gone = new Uri("http://127.0.0.1:1/mcp");
        Refused(
            await Refusal(() => McpContractClient.ConnectAsync(new McpContractClientOptions { Url = gone }, Cancel)),
            "upstream_unavailable",
            "upstream",
            retryable: true);
        await Assert.ThrowsAsync<ArgumentException>(() => McpContractClient.ConnectAsync(
            new McpContractClientOptions { Url = gone, ProtocolVersion = "2024-01-01" }, Cancel));
    }

    [Fact]
    public async Task TheTypedContentMethods()
    {
        var content = Vector("content-tools.json");
        var scenario = Scenario("content", content["tools"]!, [], Token("reader", ["content:read"]));
        scenario["content"] = new JsonArray(Guide("A sentence about installing."));
        await using var host = await Host.StartAsync(scenario);

        foreach (var setting in Settings)
        {
            await using var client = await Connect(host, "reader", setting);
            var sources = await client.Content.SourcesAsync(cancellationToken: Cancel);
            var source = Assert.Single(sources.Data.Sources);
            Assert.Equal(("alpha", true, (int?)1), (source.SourceId, source.Available, source.DocumentCount));
            Assert.True(sources.Untrusted);

            var listed = await client.Content.ListAsync(new ContentFilter(Tag: "setup"), cancellationToken: Cancel);
            var summary = Assert.Single(listed.Data.Documents);
            Assert.Equal(("docs/guide", "docs", "Guide"), (summary.DocumentId, summary.Collection, summary.Title));

            var found = await client.Content.SearchAsync("installing", cancellationToken: Cancel);
            Assert.Equal("docs/guide", Assert.Single(found.Data.Hits).DocumentId);

            var outline = await client.Content.SectionsAsync("alpha", "docs/guide", cancellationToken: Cancel);
            Assert.Single(outline.Data.Sections);

            var got = await client.Content.GetAsync("alpha", "docs/guide", cancellationToken: Cancel);
            Assert.Equal("A sentence about installing.", Assert.Single(got.Data.Sections).Text);

            var missing = await Refusal(() =>
                client.Content.GetAsync("alpha", "docs/none", cancellationToken: Cancel));
            Assert.Equal("not_found", missing.Code);
        }
    }

    // A source with a bundle of one page, as contract/spec/content-bundle.md says to write it.
    private static JsonObject Guide(string text)
    {
        static string Canonical(JsonNode node) =>
            CanonicalJson.Canonicalize(JsonSerializer.SerializeToElement(node));
        static string Sha(string data) =>
            "sha256:" + Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(data)));

        var body = Canonical(new JsonObject
        {
            ["formatVersion"] = "1.0",
            ["sections"] = new JsonArray(new JsonObject
            {
                ["anchor"] = null,
                ["headingPath"] = Strings("Guide"),
                ["level"] = 1,
                ["text"] = text,
                ["links"] = new JsonArray(),
                ["codeBlocks"] = new JsonArray(),
            }),
        });
        var manifest = new JsonObject
        {
            ["formatVersion"] = "1.0",
            ["sourceId"] = "alpha",
            ["siteUrl"] = "https://alpha.test",
            ["baseUrl"] = "/",
            ["locale"] = "en",
            ["documents"] = new JsonArray(new JsonObject
            {
                ["documentId"] = "docs/guide",
                ["revisionId"] = Sha(body),
                ["collection"] = "docs",
                ["title"] = "Guide",
                ["canonicalUrl"] = "https://alpha.test/docs/guide",
                ["language"] = "en",
                ["tags"] = Strings("setup"),
                ["state"] = "published",
                ["visibility"] = "public",
                ["completeness"] = "complete",
                ["sizeBytes"] = Encoding.UTF8.GetByteCount(body),
            }),
        };
        manifest["snapshotId"] = Sha(Canonical(manifest));
        manifest["build"] = new JsonObject { ["generator"] = "test" };

        return new JsonObject
        {
            ["sourceId"] = "alpha",
            ["snapshot"] = new JsonObject
            {
                ["manifest"] = Canonical(manifest),
                ["documents"] = new JsonObject { [Sha(body)[7..]] = body },
                ["verifiedAt"] = "2026-01-01T00:00:00Z",
                ["stale"] = false,
            },
        };
    }
}
