using System.IO.Pipelines;
using System.Text;
using System.Text.Json;
using SubZeroDev.MCP.Contracts;

namespace SubZeroDev.MCP.Server.Tests;

public sealed class StdioTests
{
    private const string Descriptor = """
        {"contractVersion":"1.0","provider":{"id":"docs","title":"Docs"},"tools":[
          {"name":"docs_list","title":"List","description":"Lists.","effect":"read","permission":"docs.read",
           "inputSchema":{"type":"object","properties":{"cursor":{"type":"string","maxLength":4}},"additionalProperties":false},
           "outputSchema":{"type":"object","properties":{"next":{"type":"string"}}},
           "output":{"untrusted":true},"limits":{"timeoutMs":5000,"maxResultBytes":1000}},
          {"name":"docs_read","title":"Read","description":"Reads.","effect":"read","permission":"docs.read",
           "inputSchema":{"type":"object","properties":{"uri":{"type":"string"}},"required":["uri"],"additionalProperties":false},
           "outputSchema":{"type":"object","properties":{"text":{"type":"string"}},"required":["text"]},
           "output":{"untrusted":true},"limits":{"timeoutMs":5000,"maxResultBytes":1000}},
          {"name":"docs_wait","title":"Wait","description":"Waits.","effect":"read","permission":"docs.read",
           "inputSchema":{"type":"object","additionalProperties":false},"outputSchema":{"type":"object"},
           "output":{"untrusted":false},"limits":{"timeoutMs":60000,"maxResultBytes":1000}}]}
        """;

    private const string Config = """
        {"http":{"maxRequestBytes":400},"endpoints":[{"id":"docs","path":"/mcp",
          "access":{"mode":"public","anonymousPermissions":["docs.read"]},
          "providers":["docs"],"expose":["docs_list","docs_read","docs_wait"]}]}
        """;

    private static readonly CancellationToken Stop = TestContext.Current.CancellationToken;

    private static JsonElement Json(string text)
    {
        using var document = JsonDocument.Parse(text);
        return document.RootElement.Clone();
    }

    private static string Request(int id, string method, string parameters = "{}") =>
        $$"""{"jsonrpc":"2.0","id":{{id}},"method":"{{method}}","params":{{parameters}}}""";

    private static string Call(int id, string name, string arguments = "{}") =>
        Request(id, "tools/call", $$"""{"name":"{{name}}","arguments":{{arguments}}}""");

    internal static ContractServer Server(Action<AuditRecord> audit, TaskCompletionSource waiting) =>
        ContractServer.Create(new ContractServerOptions
        {
            Config = Json(Config),
            Providers = [Docs(waiting)],
            Audit = record =>
            {
                audit(record);
                return ValueTask.CompletedTask;
            },
        });

    private static Provider Docs(TaskCompletionSource waiting) => new()
    {
        Descriptor = Json(Descriptor),
        Handlers = new Dictionary<string, ToolHandler>
        {
            ["docs_list"] = (arguments, _) => ValueTask.FromResult(
                Json(arguments.TryGetProperty("cursor", out var _) ? "{}" : """{"next":"two"}""")),
            ["docs_read"] = (arguments, _) => arguments.GetProperty("uri").GetString() == "docs:a"
                ? ValueTask.FromResult(Json("""{"text":"A"}"""))
                : throw new ToolException(ErrorCodes.NotFound),
            ["docs_wait"] = async (_, call) =>
            {
                waiting.TrySetResult();
                await Task.Delay(Timeout.Infinite, call.CancellationToken);
                return default;
            },
        },
        Resources = new ResourceSet
        {
            List = new ResourceList(
                "docs_list",
                cursor => Json(cursor is null ? "{}" : JsonSerializer.Serialize(new { cursor })),
                result => new ResourcePage(
                    [new ResourceEntry("docs:a", "a", MimeType: "application/json")],
                    result.TryGetProperty("next", out var next) ? next.GetString() : null)),
            Read = new ResourceRead(
                "docs_read",
                uri => uri.StartsWith("docs:", StringComparison.Ordinal)
                    ? Json(JsonSerializer.Serialize(new { uri }))
                    : null),
        },
    };

    private sealed class Session : IAsyncDisposable
    {
        private readonly Pipe toServer = new();
        private readonly Pipe fromServer = new();
        private readonly StreamReader answers;
        private readonly Task serving;

        public Session()
        {
            var server = Server(
                record =>
                {
                    lock (Audit)
                    {
                        Audit.Add(record);
                    }
                },
                Waiting);
            answers = new StreamReader(fromServer.Reader.AsStream(), Encoding.UTF8);
            serving = server.RunStdioAsync("docs", toServer.Reader.AsStream(), fromServer.Writer.AsStream(), Stop);
        }

        public List<AuditRecord> Audit { get; } = [];

        public TaskCompletionSource Waiting { get; } = new();

        public async Task Send(string line, bool end = true) =>
            await toServer.Writer.WriteAsync(Encoding.UTF8.GetBytes(end ? line + "\n" : line), Stop);

        public async Task<JsonElement> Receive() =>
            Json((await answers.ReadLineAsync(Stop).AsTask().WaitAsync(TimeSpan.FromSeconds(10), Stop))!);

        public async Task<JsonElement> Ask(string line)
        {
            await Send(line);
            return await Receive();
        }

        public async Task End()
        {
            await toServer.Writer.CompleteAsync();
            await serving.WaitAsync(TimeSpan.FromSeconds(10), Stop);
        }

        public async ValueTask DisposeAsync() => await End();
    }

    [Fact]
    public async Task ToolsAreListedAndCalled()
    {
        await using var session = new Session();

        var listed = await session.Ask(Request(1, "tools/list"));
        var answered = await session.Ask(Call(2, "docs_read", """{"uri":"docs:a"}"""));

        Assert.Equal(
            ["docs_list", "docs_read", "docs_wait"],
            listed.GetProperty("result").GetProperty("tools").EnumerateArray()
                .Select(tool => tool.GetProperty("name").GetString()));
        Assert.Equal("""{"text":"A"}""", answered.GetProperty("result").GetProperty("content")[0].GetProperty("text").GetString());
        Assert.Equal("A", answered.GetProperty("result").GetProperty("structuredContent").GetProperty("text").GetString());
        Assert.Equal("ok", Assert.Single(session.Audit).Outcome);
    }

    [Fact]
    public async Task AToolThatDoesNotExistIsRefusedWithOnlyACorrelationId()
    {
        await using var session = new Session();

        var error = (await session.Ask(Call(1, "docs_none"))).GetProperty("error");

        Assert.Equal(-32602, error.GetProperty("code").GetInt32());
        Assert.Equal("Unknown tool", error.GetProperty("message").GetString());
        Assert.Equal(["correlationId"], error.GetProperty("data").EnumerateObject().Select(member => member.Name));
    }

    [Theory]
    [InlineData("{", -32700, "Parse error")]
    [InlineData("[]", -32600, "Invalid request")]
    [InlineData("{}", -32600, "Invalid request")]
    public async Task ABadLineIsRefused(string line, int code, string message)
    {
        await using var session = new Session();

        var answer = await session.Ask(line);

        Assert.Equal(code, answer.GetProperty("error").GetProperty("code").GetInt32());
        Assert.Equal(message, answer.GetProperty("error").GetProperty("message").GetString());
    }

    [Fact]
    public async Task ALineThatIsTooLongIsRefusedAndTheNextOneIsRead()
    {
        await using var session = new Session();

        var refused = await session.Ask(new string(' ', 500));
        var next = await session.Ask(Request(1, "tools/list"));

        Assert.Equal("Request too large", refused.GetProperty("error").GetProperty("message").GetString());
        Assert.Equal(1, next.GetProperty("id").GetInt32());
    }

    [Fact]
    public async Task ACancelledCallIsNotAnsweredAndItsIdMayBeUsedAgain()
    {
        await using var session = new Session();

        await session.Send(Call(1, "docs_wait"));
        await session.Waiting.Task.WaitAsync(TimeSpan.FromSeconds(10), Stop);
        var taken = await session.Ask(Call(1, "docs_wait"));
        await session.Send("""{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":1}}""");
        var next = await session.Ask(Request(1, "tools/list"));

        Assert.Equal("This id is already in use", taken.GetProperty("error").GetProperty("message").GetString());
        Assert.True(next.GetProperty("result").TryGetProperty("tools", out _));
        await session.End();
        Assert.Equal(["canceled", "rejected"], session.Audit.Select(record => record.Outcome).Order());
    }

    [Fact]
    public async Task TheEndOfInputCancelsWhatIsWaiting()
    {
        var session = new Session();

        await session.Send(Call(1, "docs_wait"));
        await session.Waiting.Task.WaitAsync(TimeSpan.FromSeconds(10), Stop);
        await session.End();

        Assert.Equal("canceled", Assert.Single(session.Audit).Outcome);
    }

    [Fact]
    public async Task ACallSentAsANotificationIsRecordedAndALineWithoutItsEndingIsNotRead()
    {
        var session = new Session();

        await session.Send("""{"jsonrpc":"2.0","method":"tools/call","params":{"name":"docs_read"}}""");
        await session.Send(Call(1, "docs_read"), end: false);
        await session.End();

        Assert.Equal("rejected", Assert.Single(session.Audit).Outcome);
    }

    [Fact]
    public async Task ResourcesAreListedAndRead()
    {
        await using var session = new Session();

        var listed = (await session.Ask(Request(1, "resources/list"))).GetProperty("result");
        var templates = (await session.Ask(Request(2, "resources/templates/list"))).GetProperty("result");
        var read = (await session.Ask(Request(3, "resources/read", """{"uri":"docs:a"}"""))).GetProperty("result");

        Assert.Equal("two", listed.GetProperty("nextCursor").GetString());
        var entry = listed.GetProperty("resources")[0];
        Assert.True(entry.GetProperty("_meta").GetProperty("subzerodev/untrusted").GetBoolean());
        Assert.Empty(templates.GetProperty("resourceTemplates").EnumerateArray());
        var contents = read.GetProperty("contents")[0];
        Assert.Equal("""{"text":"A"}""", contents.GetProperty("text").GetString());
        Assert.True(contents.GetProperty("_meta").GetProperty("subzerodev/untrusted").GetBoolean());
        Assert.Equal(["docs_list", "docs_read"], session.Audit.Select(record => record.Tool));
    }

    [Theory]
    [InlineData("resources/list", """{"cursor":"too long"}""", "cursor_invalid", "invalid_arguments", "cursor_invalid")]
    [InlineData("resources/read", """{"uri":"docs:b"}""", "Resource not found", "not_found", null)]
    [InlineData("resources/read", """{"uri":"web:a"}""", "Resource not found", "rejected", null)]
    public async Task ARefusedResourceRequestSaysNoMoreThanItMay(
        string method, string parameters, string message, string outcome, string? code)
    {
        await using var session = new Session();

        var error = (await session.Ask(Request(1, method, parameters))).GetProperty("error");

        Assert.Equal(-32602, error.GetProperty("code").GetInt32());
        Assert.Equal(message, error.GetProperty("message").GetString());
        var data = error.GetProperty("data");
        Assert.Equal(code, data.TryGetProperty("code", out var sent) ? sent.GetString() : null);
        Assert.True(data.TryGetProperty("correlationId", out _));
        Assert.Equal(outcome, Assert.Single(session.Audit).Outcome);
    }

    [Theory]
    [InlineData("subscriptions/listen", -32601, null)]
    [InlineData("logging/setLevel", -32601, null)]
    public async Task AMethodThisServerDoesNotServeIsRefused(string method, int code, string? message)
    {
        var session = new Session();

        var error = (await session.Ask(Request(1, method))).GetProperty("error");
        await session.End();

        Assert.Equal(code, error.GetProperty("code").GetInt32());
        if (message is not null)
        {
            Assert.Equal(message, error.GetProperty("message").GetString());
        }
    }

    [Fact]
    public async Task InputEndsTheServerAfterASubscriptionWasAsked()
    {
        var session = new Session();
        const string Parameters = """
            {"notifications":{"toolsListChanged":true},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28",
            "io.modelcontextprotocol/clientInfo":{"name":"a","version":"1"},
            "io.modelcontextprotocol/clientCapabilities":{}}}
            """;

        var error = (await session.Ask(Request(1, "subscriptions/listen", Parameters.ReplaceLineEndings(""))))
            .GetProperty("error");
        await session.End();

        Assert.Equal("Subscription limit reached", error.GetProperty("message").GetString());
    }

    [Fact]
    public async Task LoggingIsNotOffered()
    {
        await using var session = new Session();

        var started = await session.Ask(Request(
            1,
            "initialize",
            """{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"a","version":"1"}}"""));

        Assert.False(started.GetProperty("result").GetProperty("capabilities").TryGetProperty("logging", out _));
    }

    [Theory]
    [InlineData("\"x\"")]
    [InlineData("[1]")]
    [InlineData("null")]
    public async Task ArgumentsThatAreNotAnObjectAreInvalid(string arguments)
    {
        await using var session = new Session();

        var result = (await session.Ask(Call(1, "docs_read", arguments))).GetProperty("result");

        Assert.Contains("\"invalid_arguments\"", result.GetProperty("content")[0].GetProperty("text").GetString());
        Assert.Equal("invalid_arguments", Assert.Single(session.Audit).Outcome);
    }

    [Theory]
    [InlineData("""{"Name":"docs_read","arguments":{"uri":"docs:a"}}""")]
    [InlineData("""{"name":5}""")]
    [InlineData("""{"name":"\ud800"}""")]
    public async Task ANameIsReadAsItWasSent(string parameters)
    {
        await using var session = new Session();

        var error = (await session.Ask(Request(1, "tools/call", parameters))).GetProperty("error");

        Assert.Equal("Unknown tool", error.GetProperty("message").GetString());
        Assert.Single(session.Audit);
    }

    [Theory]
    [InlineData("""{"name":"docs_read","arguments":{"uri":"docs:a"},"_meta":{"a":1,"a":2}}""")]
    [InlineData("""{"name":"docs_read","arguments":{"uri":"docs:a"},"\ud800":1}""")]
    public async Task WhatTheSdkCannotBindDoesNotFailACall(string parameters)
    {
        await using var session = new Session();

        var answer = await session.Ask(Request(1, "tools/call", parameters));

        Assert.Equal("A", answer.GetProperty("result").GetProperty("structuredContent").GetProperty("text").GetString());
    }

    [Theory]
    [InlineData("""{"uri":"\ud800"}""")]
    [InlineData("""{"uri":"docs:a","\ud800":1}""")]
    public async Task ArgumentsWithALoneSurrogateAreInvalid(string arguments)
    {
        await using var session = new Session();

        var result = (await session.Ask(Call(1, "docs_read", arguments))).GetProperty("result");

        Assert.Contains("\"invalid_arguments\"", result.GetProperty("content")[0].GetProperty("text").GetString());
    }

    [Fact]
    public async Task DeeplyNestedArgumentsAreCheckedLikeAnyOther()
    {
        await using var session = new Session();
        var nested = new string('[', 100) + new string(']', 100);

        var result = (await session.Ask(Call(1, "docs_read", $$"""{"uri":{{nested}}}"""))).GetProperty("result");

        Assert.Contains("/uri", result.GetProperty("content")[0].GetProperty("text").GetString());
    }

    [Fact]
    public async Task AUriThatCannotBeReadIsNotReadAsAnother()
    {
        await using var session = new Session();

        var error = (await session.Ask(Request(1, "resources/read", """{"uri":"docs:\ud800"}"""))).GetProperty("error");

        Assert.Equal("Resource not found", error.GetProperty("message").GetString());
        Assert.Equal("rejected", Assert.Single(session.Audit).Outcome);
    }

    [Fact]
    public async Task ACursorThatCannotBeReadIsInvalid()
    {
        await using var session = new Session();

        var answer = await session.Ask(Request(1, "resources/list", """{"cursor":"\udc00"}"""));

        Assert.Contains("cursor_invalid", answer.GetProperty("error").GetRawText());
    }

    [Fact]
    public async Task AByteOrderMarkBeforeALineIsNotPartOfIt()
    {
        await using var session = new Session();

        var answer = await session.Ask("\uFEFF" + Request(1, "tools/list"));

        Assert.True(answer.GetProperty("result").TryGetProperty("tools", out _));
    }

    [Fact]
    public async Task TheTokenStopsAReadThatDoesNotWatchIt()
    {
        using var stop = CancellationTokenSource.CreateLinkedTokenSource(Stop);
        var server = Server(_ => { }, new TaskCompletionSource());
        var serving = server.RunStdioAsync("docs", new Silent(), Stream.Null, stop.Token);

        await stop.CancelAsync();

        await serving.WaitAsync(TimeSpan.FromSeconds(10), Stop);
    }

    // Input that never ends and never looks at the token.
    private sealed class Silent : MemoryStream
    {
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default) =>
            new(new TaskCompletionSource<int>().Task);
    }
}
