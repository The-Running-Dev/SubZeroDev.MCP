using System.Net.Sockets;
using System.Text;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace SubZeroDev.MCP.Server.Tests;

public sealed class HttpTests
{
    private static readonly CancellationToken Stop = TestContext.Current.CancellationToken;

    // The request is written by hand, so that no client tidies the path or the headers.
    private static async Task<string> Send(string path, string body, string headers = "")
    {
        var builder = WebApplication.CreateBuilder();
        builder.Logging.ClearProviders();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Services.AddContractMcpServer(StdioTests.Server(_ => { }, new TaskCompletionSource()));
        await using var app = builder.Build();
        app.UseContractMcpServer();
        await app.StartAsync(Stop);
        var address = new Uri(app.Services.GetRequiredService<IServer>().Features
            .Get<IServerAddressesFeature>()!.Addresses.First());

        using var client = new TcpClient();
        await client.ConnectAsync(address.Host, address.Port, Stop);
        var target = path.Replace("{authority}", $"127.0.0.1:{address.Port}", StringComparison.Ordinal);
        var request = $"POST {target} HTTP/1.1\r\nHost: 127.0.0.1:{address.Port}\r\nConnection: close\r\n"
            + "Content-Type: application/json\r\nAccept: application/json, text/event-stream\r\n"
            + $"Content-Length: {Encoding.UTF8.GetByteCount(body)}\r\n{headers}\r\n{body}";
        await client.GetStream().WriteAsync(Encoding.UTF8.GetBytes(request), Stop);
        using var answer = new StreamReader(client.GetStream(), Encoding.UTF8);
        return await answer.ReadToEndAsync(Stop).WaitAsync(TimeSpan.FromSeconds(10), Stop);
    }

    private static string Message(string method, string parameters = "{}") =>
        $$"""{"jsonrpc":"2.0","id":1,"method":"{{method}}","params":{{parameters}}}""";

    [Theory]
    [InlineData("/%6Dcp")]
    [InlineData("/x/../mcp")]
    [InlineData("/x/%2e%2e/mcp")]
    [InlineData("/MCP")]
    [InlineData("/mcp/")]
    [InlineData("/__subzerodev-mcp")]
    [InlineData("http://{authority}/x/../mcp")]
    public async Task APathIsMatchedAsItWasSent(string path)
    {
        Assert.StartsWith("HTTP/1.1 404", await Send(path, Message("tools/list")), StringComparison.Ordinal);
    }

    [Theory]
    [InlineData("/mcp", "")]
    [InlineData("/mcp?a=b", "")]
    [InlineData("/mcp", "Mcp-Session-Id: anything\r\n")]
    public async Task ARequestToAnEndpointIsServed(string path, string headers)
    {
        var answer = await Send(path, Message("tools/list"), headers);

        Assert.StartsWith("HTTP/1.1 200", answer, StringComparison.Ordinal);
        Assert.Contains("docs_read", answer, StringComparison.Ordinal);
    }

    [Fact]
    public async Task ALoneSurrogateDoesNotFailTheRequest()
    {
        var answer = await Send("/mcp", "\"\\ud800\"");

        Assert.StartsWith("HTTP/1.1 4", answer, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData("""{"jsonrpc":"2.0","id":1,"method":"tools/list","params":5}""")]
    [InlineData("""{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"docs_read","_meta":5}}""")]
    [InlineData("""{"jsonrpc":"2.0","id":"a\ud800","method":"tools/list"}""")]
    public async Task AnInvalidRequestIsRefused(string body)
    {
        var answer = await Send("/mcp", body);

        Assert.StartsWith("HTTP/1.1 400", answer, StringComparison.Ordinal);
        Assert.Contains("-32600", answer, StringComparison.Ordinal);
    }

    [Fact]
    public async Task ARefusedMethodIsCheckedLikeAnyOther()
    {
        var answer = await Send("/mcp", """{"id":1,"method":"subscriptions/listen"}""");

        Assert.StartsWith("HTTP/1.1 4", answer, StringComparison.Ordinal);
    }

    // What a request of the 2026-07-28 protocol carries with its parameters.
    private const string Meta = """
        "_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28",
        "io.modelcontextprotocol/clientInfo":{"name":"a","version":"1"},
        "io.modelcontextprotocol/clientCapabilities":{}}
        """;

    [Fact]
    public async Task ASubscriptionIsNotHeldOpen()
    {
        var answer = await Send(
            "/mcp",
            Message("subscriptions/listen", $$"""{"notifications":{"toolsListChanged":true},{{Meta}}}""").ReplaceLineEndings(""),
            "MCP-Protocol-Version: 2026-07-28\r\nMcp-Method: subscriptions/listen\r\n");

        Assert.Contains("Subscription limit reached", answer, StringComparison.Ordinal);
    }

    [Fact]
    public async Task NamesInAnotherCaseAreNotRead()
    {
        var answer = await Send(
            "/mcp", Message("tools/call", """{"Name":"docs_read","arguments":{"uri":"docs:a"}}"""));

        Assert.Contains("Unknown tool", answer, StringComparison.Ordinal);
    }
}
