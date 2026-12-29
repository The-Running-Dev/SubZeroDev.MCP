using System.Buffers;
using System.Collections.Concurrent;
using System.Text;
using System.Text.Json;
using System.Threading.Channels;
using ModelContextProtocol;
using ModelContextProtocol.Protocol;
using ModelContextProtocol.Server;
using SubZeroDev.MCP.Contracts;

namespace SubZeroDev.MCP.Server;

// The stdio rules of contract/spec/requests.md, as a transport of the SDK. Each request is given an id of
// the server's own, so that a cancelled one is never confused with a later one of the same id.
internal sealed class Stdio : ITransport
{
    private readonly ContractServer server;
    private readonly Endpoint endpoint;
    private readonly Stream output;
    private readonly Channel<JsonRpcMessage> incoming = Channel.CreateUnbounded<JsonRpcMessage>();
    private readonly SemaphoreSlim writing = new(1, 1);

    // By the server's id, until the SDK has answered.
    private readonly ConcurrentDictionary<long, Open> open = new();

    // By the client's id, until answered or cancelled.
    private readonly ConcurrentDictionary<RequestId, long> named = new();

    private long last;

    private Stdio(ContractServer server, Endpoint endpoint, Stream output)
    {
        this.server = server;
        this.endpoint = endpoint;
        this.output = output;
    }

    private sealed record Open(RequestId Id, Exchange Exchange, CancellationTokenSource Cancelled, string? Call);

    public string? SessionId => null;

    public ChannelReader<JsonRpcMessage> MessageReader => incoming.Reader;

    public static async Task Run(
        ContractServer server, Endpoint endpoint, Stream input, Stream output, CancellationToken cancel)
    {
        var transport = new Stdio(server, endpoint, output);
        var options = new McpServerOptions();
        Protocol.Configure(options, server, endpoint, transport.ExchangeOf);
        var mcp = McpServer.Create(transport, options);
        using var ended = CancellationTokenSource.CreateLinkedTokenSource(cancel);
        await using (mcp.ConfigureAwait(false))
        {
            var running = mcp.RunAsync(ended.Token);
            try
            {
                await transport.ReadAll(input, cancel).ConfigureAwait(false);
            }
            finally
            {
                await transport.Disconnect().ConfigureAwait(false);
                await ended.CancelAsync().ConfigureAwait(false);
                await running.ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
            }
        }
    }

    public async Task SendMessageAsync(JsonRpcMessage message, CancellationToken cancellationToken = default)
    {
        if (message is JsonRpcMessageWithId { Id.Id: long own } answer
            && message is JsonRpcResponse or JsonRpcError
            && open.TryRemove(own, out var request))
        {
            if (request.Cancelled.IsCancellationRequested)
            {
                return;
            }

            named.TryRemove(request.Id, out _);
            if (request.Call is { } tool && request.Exchange.Claim())
            {
                await server.Pipeline.Record(request.Exchange, tool, "rejected", request.Exchange.Started)
                    .ConfigureAwait(false);
            }

            answer.Id = request.Id;
        }

        await Write(message).ConfigureAwait(false);
    }

    public ValueTask DisposeAsync()
    {
        incoming.Writer.TryComplete();
        return ValueTask.CompletedTask;
    }

    private Exchange ExchangeOf(JsonRpcRequest request) => open[(long)request.Id.Id!].Exchange;

    private async Task Write(JsonRpcMessage message)
    {
        var line = JsonSerializer.SerializeToUtf8Bytes(message, McpJsonUtilities.DefaultOptions);
        await writing.WaitAsync().ConfigureAwait(false);
        try
        {
            await output.WriteAsync(line).ConfigureAwait(false);
            output.WriteByte((byte)'\n');
            await output.FlushAsync().ConfigureAwait(false);
        }
        catch (Exception error) when (error is IOException or ObjectDisposedException)
        {
            // The client is gone.
        }
        finally
        {
            writing.Release();
        }
    }

    private Task Refuse(McpErrorCode code, string message, RequestId id = default) =>
        Write(new JsonRpcError { Id = id, Error = new JsonRpcErrorDetail { Code = (int)code, Message = message } });

    // Whole lines only: a last one without its ending is not read.
    private async Task ReadAll(Stream input, CancellationToken cancel)
    {
        var limit = server.Setup.MaxRequestBytes;
        var buffer = new byte[8192];
        var line = new ArrayBufferWriter<byte>();
        var tooLong = false;
        int read;
        try
        {
            // Some streams, standard input among them, do not watch the token while they wait.
            while ((read = await input.ReadAsync(buffer, cancel).AsTask().WaitAsync(cancel).ConfigureAwait(false)) > 0)
            {
                var rest = buffer.AsMemory(0, read);
                while (rest.Length > 0)
                {
                    var end = rest.Span.IndexOf((byte)'\n');
                    var part = end < 0 ? rest : rest[..end];
                    rest = end < 0 ? Memory<byte>.Empty : rest[(end + 1)..];

                    // One more than the limit, for the carriage return that may end the line.
                    if (!tooLong && line.WrittenCount + part.Length > limit + 1)
                    {
                        tooLong = true;
                        line.Clear();
                        await Refuse(McpErrorCode.InvalidRequest, "Request too large").ConfigureAwait(false);
                    }

                    if (!tooLong)
                    {
                        line.Write(part.Span);
                    }

                    if (end < 0)
                    {
                        continue;
                    }

                    if (!tooLong)
                    {
                        await Take(line.WrittenMemory).ConfigureAwait(false);
                    }

                    tooLong = false;
                    line.Clear();
                }
            }
        }
        catch (OperationCanceledException) when (cancel.IsCancellationRequested)
        {
            // Told to stop.
        }
    }

    private async Task Take(ReadOnlyMemory<byte> line)
    {
        if (line.Span.StartsWith(Encoding.UTF8.Preamble))
        {
            line = line[Encoding.UTF8.Preamble.Length..];
        }

        if (line.Length > 0 && line.Span[^1] == '\r')
        {
            line = line[..^1];
        }

        if (line.Span.IndexOfAnyExcept(" \t\r"u8) < 0)
        {
            return;
        }

        if (line.Length > server.Setup.MaxRequestBytes)
        {
            await Refuse(McpErrorCode.InvalidRequest, "Request too large").ConfigureAwait(false);
            return;
        }

        if (Message.Read(line) is not { } parsed)
        {
            await Refuse(McpErrorCode.ParseError, "Parse error").ConfigureAwait(false);
            return;
        }

        if (parsed.Invalid)
        {
            await Refuse(McpErrorCode.InvalidRequest, "Invalid request").ConfigureAwait(false);
            return;
        }

        JsonRpcMessage? message;
        try
        {
            message = parsed.ForSdk.Deserialize<JsonRpcMessage>(McpJsonUtilities.DefaultOptions);
        }
        catch (Exception error) when (error is JsonException or InvalidOperationException)
        {
            message = null;
        }

        if (message is null)
        {
            await Refuse(McpErrorCode.InvalidRequest, "Invalid request").ConfigureAwait(false);
            return;
        }

        var call = parsed.Method switch
        {
            "tools/call" => parsed.Name,
            "resources/list" => endpoint.Resources?.List.Tool,
            "resources/read" => endpoint.Resources?.Read.Tool,
            _ => null,
        };
        var exchange = new Exchange(endpoint, new Caller(endpoint.AnonymousPermissions!), line.Length)
        {
            Name = parsed.Name,
            Uri = parsed.Uri,
            Cursor = parsed.Cursor,
            Arguments = parsed.Arguments,
        };

        switch (message)
        {
            case JsonRpcRequest request:
                if (named.ContainsKey(request.Id))
                {
                    if (call is not null)
                    {
                        await server.Pipeline.Record(exchange, call, "rejected", exchange.Started).ConfigureAwait(false);
                    }

                    await Refuse(McpErrorCode.InvalidRequest, "This id is already in use", request.Id)
                        .ConfigureAwait(false);
                    return;
                }

                var own = ++last;
                var cancelled = new CancellationTokenSource();
                exchange.Aborted = cancelled.Token;
                open[own] = new Open(request.Id, exchange, cancelled, call);
                named[request.Id] = own;
                request.Id = new RequestId(own);
                break;

            case JsonRpcNotification { Method: "notifications/cancelled" } notification:
                if (CancelledId(notification) is { } id && named.TryRemove(id, out var target))
                {
                    await Cancel(target).ConfigureAwait(false);
                }

                return;

            case JsonRpcNotification when call is not null:
                await server.Pipeline.Record(exchange, call, "rejected", exchange.Started).ConfigureAwait(false);
                return;
        }

        incoming.Writer.TryWrite(message);
    }

    private static RequestId? CancelledId(JsonRpcNotification notification)
    {
        try
        {
            return notification.Params?["requestId"]?.Deserialize<RequestId>(McpJsonUtilities.DefaultOptions);
        }
        catch (Exception error) when (error is JsonException or InvalidOperationException or ArgumentException)
        {
            return null;
        }
    }

    // A call no handler has taken is recorded here; one that has, by its handler. Neither is answered.
    private async Task Cancel(long own)
    {
        if (!open.TryGetValue(own, out var request))
        {
            return;
        }

        await request.Cancelled.CancelAsync().ConfigureAwait(false);
        if (request.Call is { } tool && request.Exchange.Claim())
        {
            await server.Pipeline.Record(request.Exchange, tool, "canceled", request.Exchange.Started)
                .ConfigureAwait(false);
        }
    }

    private async Task Disconnect()
    {
        foreach (var own in open.Keys)
        {
            await Cancel(own).ConfigureAwait(false);
        }

        incoming.Writer.TryComplete();
    }
}
