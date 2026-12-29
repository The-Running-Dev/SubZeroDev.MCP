using System.Diagnostics;
using System.Net.Http.Headers;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using ModelContextProtocol.Client;
using ModelContextProtocol.Protocol;
using SubZeroDev.MCP.Contracts;
using SdkClientOptions = ModelContextProtocol.Client.McpClientOptions;

namespace SubZeroDev.MCP.Client;

/// <summary>
/// A thin wrapper over the SDK client. It settles the protocol version, gives every failure one
/// shape, limits how long a call takes and how much it returns, and never sends a call twice.
/// </summary>
public sealed class McpContractClient : IAsyncDisposable
{
    private static readonly string[] Versions = ["auto", "2025-06-18", "2025-11-25", "2026-07-28"];

    private readonly McpContractClientOptions _options;
    private readonly McpClient _client;
    private readonly HttpClient _http;
    private volatile IReadOnlyList<ListedTool> _tools = [];

    private McpContractClient(McpContractClientOptions options, McpClient client, HttpClient http)
    {
        _options = options;
        _client = client;
        _http = http;
        Content = new ContentClient(this);
    }

    /// <summary>The protocol version the connection settled on.</summary>
    public string ProtocolVersion => _client.NegotiatedProtocolVersion!;

    /// <summary>The content tools, typed.</summary>
    public ContentClient Content { get; }

    /// <summary>Connects, lists the tools and checks the expected digest.</summary>
    /// <param name="options">The server and the limits.</param>
    /// <param name="cancellationToken">Gives up.</param>
    /// <returns>The connected client.</returns>
    /// <exception cref="ArgumentException">The protocol version is not one the client knows.</exception>
    /// <exception cref="McpContractException">The connection was refused or failed.</exception>
    public static async Task<McpContractClient> ConnectAsync(
        McpContractClientOptions options, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(options);
        if (!Versions.Contains(options.ProtocolVersion))
        {
            throw new ArgumentException($"ProtocolVersion is not one of {string.Join(", ", Versions)}.", nameof(options));
        }

#pragma warning disable CA2000 // The client owns the handler and disposes of it.
        var http = new HttpClient(new Sender(options.Token)) { Timeout = System.Threading.Timeout.InfiniteTimeSpan };
#pragma warning restore CA2000
        McpClient? client = null;
        // Connecting and listing share one time limit.
        var started = Stopwatch.GetTimestamp();
        try
        {
            using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            deadline.CancelAfter(options.Timeout);
            try
            {
                var transport = new HttpClientTransport(
                    new HttpClientTransportOptions
                    {
                        Endpoint = options.Url,
                        TransportMode = HttpTransportMode.StreamableHttp,
                        EnableStandaloneGetStream = false,
                        MaxReconnectionAttempts = 0,
                    },
                    http);
                client = await McpClient.CreateAsync(
                    transport,
                    new SdkClientOptions
                    {
                        ClientInfo = new Implementation { Name = options.Name, Version = options.Version },
                        // Left unset, the SDK probes. Set, it refuses any other version.
                        ProtocolVersion = options.ProtocolVersion == "auto" ? null : options.ProtocolVersion,
                        InitializationTimeout = options.Timeout,
                    },
                    cancellationToken: deadline.Token).ConfigureAwait(false);
            }
            catch (Exception error)
            {
                throw new McpContractException(
                    cancellationToken.IsCancellationRequested ? Failure.Of(ErrorCodes.Canceled)
                    : deadline.IsCancellationRequested ? Failure.Of(ErrorCodes.Timeout)
                    : Failure.Thrown(error));
            }

            var connected = new McpContractClient(options, client, http);
            var left = options.Timeout - Stopwatch.GetElapsedTime(started);
            await connected.ListToolsAsync(left > TimeSpan.Zero ? left : TimeSpan.Zero, cancellationToken)
                .ConfigureAwait(false);
            if (options.ExpectedContractDigest is { } expected && connected.ContractDigest() != expected)
            {
                throw new McpContractException(Failure.Of(ErrorCodes.PreconditionFailed));
            }

            return connected;
        }
        catch
        {
            if (client is not null)
            {
                await client.DisposeAsync().ConfigureAwait(false);
            }

            http.Dispose();
            throw;
        }
    }

    /// <summary>Asks the server again for the tools this caller sees.</summary>
    /// <param name="timeout">The longest this may take, when not the client's.</param>
    /// <param name="cancellationToken">Gives up.</param>
    /// <returns>The tools.</returns>
    public async Task<IReadOnlyList<ListedTool>> ListToolsAsync(
        TimeSpan? timeout = null, CancellationToken cancellationToken = default)
    {
        var listed = await RequestAsync(
            write: false,
            timeout,
            token => _client.ListToolsAsync(cancellationToken: token),
            cancellationToken).ConfigureAwait(false);
        return _tools =
        [
            .. listed.Select(tool => tool.ProtocolTool).Select(tool => new ListedTool(
                tool.Name,
                tool.Title,
                tool.Description,
                tool.InputSchema,
                tool.OutputSchema,
                tool.Annotations?.ReadOnlyHint == true ? Effect.Read : Effect.Write,
                !(tool.Meta?["subzerodev/untrusted"] is { } flag && flag.GetValueKind() == JsonValueKind.False))),
        ];
    }

    /// <summary>The contract digest of the tools last listed.</summary>
    /// <returns><c>sha256:</c> followed by 64 lowercase hex digits.</returns>
    /// <exception cref="McpContractException">
    /// A tool is not a contract tool, so the set has no digest.
    /// </exception>
    public string ContractDigest()
    {
        var tools = _tools.Select(tool => tool is { Title: { } title, Description: { } description, OutputSchema: { } output }
            ? new VisibleTool
            {
                Name = tool.Name,
                Title = title,
                Description = description,
                InputSchema = tool.InputSchema,
                OutputSchema = output,
                Effect = tool.Effect,
                Untrusted = tool.Untrusted,
            }
            : throw new McpContractException(Failure.Of(ErrorCodes.PreconditionFailed)));
        return Contracts.ContractDigest.Compute(tools);
    }

    /// <summary>Sends the call once.</summary>
    /// <param name="name">The tool.</param>
    /// <param name="arguments">Its arguments.</param>
    /// <param name="timeout">The longest the call may take, when not the client's.</param>
    /// <param name="cancellationToken">Cancels the call, in the server too.</param>
    /// <returns>The result.</returns>
    /// <exception cref="McpContractException">The tool failed, or the way to it did.</exception>
    public async Task<ToolResult<JsonElement>> CallToolAsync(
        string name,
        IReadOnlyDictionary<string, object?>? arguments = null,
        TimeSpan? timeout = null,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(name);
        // A tool that was not listed is taken to write, and to return what cannot be trusted.
        var tool = _tools.FirstOrDefault(entry => entry.Name == name);
        var write = tool?.Effect != Effect.Read;
        var request = new CallToolRequestParams { Name = name, Arguments = Sendable(arguments) };
        var result = await RequestAsync(
            write, timeout, token => _client.CallToolAsync(request, token), cancellationToken).ConfigureAwait(false);

        var content = result.Content
            .Select(block => JsonSerializer.SerializeToElement(block, ModelContextProtocol.McpJsonUtilities.DefaultOptions))
            .ToList();
        var size = Size(result);
        if (size > _options.MaxResultBytes)
        {
            throw new McpContractException(Failure.Of(ErrorCodes.ResultTooLarge), write);
        }

        if (result.IsError == true)
        {
            var failure = SentError(result) ?? Failure.Of(ErrorCodes.Internal);
            throw new McpContractException(failure, write && failure.MayHaveRun);
        }

        if (result.StructuredContent is null && tool?.OutputSchema is not null)
        {
            throw new McpContractException(Failure.Of(ErrorCodes.Internal), write);
        }

        return new ToolResult<JsonElement>(
            result.StructuredContent ?? default, content, tool?.Untrusted != false);
    }

    /// <inheritdoc/>
    public async ValueTask DisposeAsync()
    {
        await _client.DisposeAsync().ConfigureAwait(false);
        _http.Dispose();
    }

    private static Dictionary<string, JsonElement>? Sendable(IReadOnlyDictionary<string, object?>? arguments)
    {
        try
        {
            return arguments?.ToDictionary(
                pair => pair.Key, pair => JsonSerializer.SerializeToElement(pair.Value, JsonSerializerOptions.Web));
        }
        catch (Exception error) when (error is ArgumentException or NotSupportedException or JsonException)
        {
            throw new McpContractException(Failure.Of(ErrorCodes.InvalidArguments));
        }
    }

    /// <summary>
    /// The UTF-8 bytes of the result's JSON, with text left as it is, as the TypeScript client counts.
    /// </summary>
    private static int Size(CallToolResult result)
    {
        var escaped = JsonSerializer.SerializeToElement(result, ModelContextProtocol.McpJsonUtilities.DefaultOptions);
        try
        {
            return Encoding.UTF8.GetByteCount(CanonicalJson.Canonicalize(escaped));
        }
        catch (Exception error) when (error is ArgumentException or FormatException or OverflowException or InvalidOperationException)
        {
            // Not JSON that has a canonical form. The escaped size is never the smaller one.
            return Encoding.UTF8.GetByteCount(escaped.GetRawText());
        }
    }

    private static Failure? SentError(CallToolResult result)
    {
        if (result.Content is not [TextContentBlock block, ..])
        {
            return null;
        }

        try
        {
            using var document = JsonDocument.Parse(block.Text);
            return document.RootElement.ValueKind == JsonValueKind.Object
                && document.RootElement.TryGetProperty("error", out var error)
                ? Failure.Sent(error)
                : null;
        }
        catch (JsonException)
        {
            return null;
        }
    }

    /// <summary>Runs one request under the caller's token and the time limit.</summary>
    private async Task<T> RequestAsync<T>(
        bool write, TimeSpan? timeout, Func<CancellationToken, ValueTask<T>> send, CancellationToken cancellationToken)
    {
        if (cancellationToken.IsCancellationRequested)
        {
            throw new McpContractException(Failure.Of(ErrorCodes.Canceled));
        }

        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        deadline.CancelAfter(timeout ?? _options.Timeout);
        var sent = new StrongBox<bool>();
        Sender.Call.Value = sent;
        try
        {
            return await send(deadline.Token).ConfigureAwait(false);
        }
        catch (Exception error)
        {
            var failure = cancellationToken.IsCancellationRequested ? Failure.Of(ErrorCodes.Canceled)
                : deadline.IsCancellationRequested ? Failure.Of(ErrorCodes.Timeout)
                : Failure.Thrown(error);
            throw new McpContractException(failure, write && sent.Value && failure.MayHaveRun);
        }
    }

    /// <summary>
    /// Adds the token, and sends each call once. The SDK sends a call again when the server answers
    /// that it wants more input, and a write sent twice may be done twice.
    /// </summary>
    private sealed class Sender(Func<CancellationToken, ValueTask<string>>? token)
        // A redirect would send the call again, to wherever the answer named.
        : DelegatingHandler(new SocketsHttpHandler { AllowAutoRedirect = false })
    {
        /// <summary>Set around a call: whether it has gone to the server.</summary>
        public static readonly AsyncLocal<StrongBox<bool>?> Call = new();

        protected override async Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var call = Call.Value is { } current && await IsCallAsync(request, cancellationToken).ConfigureAwait(false)
                ? current
                : null;
            if (call is { Value: true })
            {
                throw new McpContractException(Failure.Of(ErrorCodes.Internal), outcomeUnknown: true);
            }

            if (token is not null)
            {
                // A token source that ignores the cancellation must not outlast it.
                string value;
                try
                {
                    value = await token(cancellationToken).AsTask().WaitAsync(cancellationToken).ConfigureAwait(false);
                }
                catch (Exception error) when (error is not OperationCanceledException)
                {
                    throw new McpContractException(Failure.Of(ErrorCodes.UpstreamUnavailable));
                }

                request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", value);
            }

            if (call is not null)
            {
                cancellationToken.ThrowIfCancellationRequested();
                call.Value = true;
            }

            return await base.SendAsync(request, cancellationToken).ConfigureAwait(false);
        }

        private static async Task<bool> IsCallAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            if (request.Content is null)
            {
                return false;
            }

            using var message = JsonDocument.Parse(
                await request.Content.ReadAsByteArrayAsync(cancellationToken).ConfigureAwait(false));
            return message.RootElement.ValueKind == JsonValueKind.Object
                && message.RootElement.TryGetProperty("method", out var method)
                && method.ValueEquals("tools/call");
        }
    }
}
