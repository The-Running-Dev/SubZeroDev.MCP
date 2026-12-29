using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using SubZeroDev.MCP.Contracts;

namespace SubZeroDev.MCP.Server;

// One request: who sent it and what it sent.
internal sealed class Exchange(Endpoint endpoint, Caller caller, long requestBytes)
{
    public Endpoint Endpoint { get; } = endpoint;

    public Caller Caller { get; } = caller;

    public long RequestBytes { get; } = requestBytes;

    public string CorrelationId { get; } = Guid.NewGuid().ToString();

    // The arguments exactly as they were sent, so that what is checked is what arrived.
    public JsonElement Arguments { get; init; } = Pipeline.NoArguments;

    // The tool a call names, the document a read names and the cursor of a listing, as they were sent.
    public string Name { get; init; } = "";

    public string? Uri { get; init; } = "";

    public JsonElement? Cursor { get; init; }

    // When the message arrived.

    public long Started { get; } = Stopwatch.GetTimestamp();

    // Cancelled when the caller gives up.
    public CancellationToken Aborted { get; set; }

    private int claimed;

    // The first to ask records the call.
    public bool Claim() => Interlocked.Exchange(ref claimed, 1) == 0;
}

// Text is set for a result, Error for a failure, and neither for a tool the caller does not see.
internal sealed record Outcome(
    JsonElement Result = default,
    string? Text = null,
    ErrorCode? Error = null,
    bool Retryable = false,
    IReadOnlyList<string>? Paths = null)
{
    public bool Unknown => Text is null && Error is null;
}

// The steps of contract/spec/requests.md from visibility to audit. HTTP and stdio both run them.
internal sealed class Pipeline(ContractServerOptions options)
{
    private static readonly JsonSerializerOptions AuditJson = new(JsonSerializerOptions.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };

    public static JsonElement NoArguments { get; } = JsonDocument.Parse("{}").RootElement.Clone();

    public async Task<IReadOnlyList<ExposedTool>> VisibleTools(Exchange exchange, CancellationToken cancel)
    {
        var tools = exchange.Endpoint.Tools.Values
            .OrderBy(t => t.Descriptor.Name, StringComparer.Ordinal)
            .ToList();

        // All at once, so that a slow policy is waited for once and not once a tool.
        var judged = await Task.WhenAll(tools.Select(
            async tool => (await Judge(exchange, tool, cancel).ConfigureAwait(false)).Visible)).ConfigureAwait(false);
        return [.. tools.Where((_, index) => judged[index])];
    }

    // finish runs on a result before it is recorded; its failure is an internal error.
    public async Task<Outcome> Call(
        Exchange exchange,
        string name,
        JsonElement arguments,
        CancellationToken cancel,
        Action<JsonElement>? finish = null)
    {
        var started = Stopwatch.GetTimestamp();
        var outcome = await Run(exchange, name, arguments, cancel).ConfigureAwait(false);
        if (finish is not null && outcome.Text is not null)
        {
            try
            {
                finish(outcome.Result);
            }
            catch (Exception)
            {
                outcome = new Outcome(Error: ErrorCodes.Internal);
            }
        }

        var bytes = outcome.Text is null ? 0 : Encoding.UTF8.GetByteCount(outcome.Text);
        await Record(
            exchange, name, outcome.Unknown ? "unknown_tool" : outcome.Error?.Code ?? "ok", started, bytes)
            .ConfigureAwait(false);
        return outcome;
    }

    public async Task Record(Exchange exchange, string name, string outcome, long started, long resultBytes = 0)
    {
        var record = new AuditRecord(
            exchange.CorrelationId,
            exchange.Endpoint.Id,
            Shapes.IsToolName(name) ? name : null,
            outcome,
            Stopwatch.GetElapsedTime(started).TotalMilliseconds,
            exchange.RequestBytes,
            resultBytes);
        try
        {
            if (options.Audit is { } audit)
            {
                await audit(record).ConfigureAwait(false);
            }
            else
            {
                await Console.Error.WriteLineAsync(JsonSerializer.Serialize(record, AuditJson)).ConfigureAwait(false);
            }
        }
        catch (Exception)
        {
            await Console.Error.WriteLineAsync($"Audit failed for {exchange.CorrelationId}").ConfigureAwait(false);
        }
    }

    private async Task<Outcome> Run(Exchange exchange, string name, JsonElement arguments, CancellationToken cancel)
    {
        var tool = exchange.Endpoint.Tools.GetValueOrDefault(name);
        var verdict = tool is null
            ? new Visibility(false, false)
            : await Judge(exchange, tool, cancel).ConfigureAwait(false);
        if (cancel.IsCancellationRequested)
        {
            return new Outcome(Error: ErrorCodes.Canceled);
        }

        if (tool is null || !verdict.Visible)
        {
            return new Outcome();
        }

        if (!verdict.Permitted)
        {
            return new Outcome(Error: ErrorCodes.InsufficientScope);
        }

        var descriptor = tool.Descriptor;
        if (ValueCheck.Failures(descriptor.InputSchema, arguments) is { } paths)
        {
            return new Outcome(Error: ErrorCodes.InvalidArguments, Paths: paths.Count > 0 ? paths : null);
        }

        var (stopped, produced) = await Bounded(
            descriptor.Limits.TimeoutMs, token => Produce(exchange, tool, arguments, token), cancel)
            .ConfigureAwait(false);
        if (stopped is not null)
        {
            return Failed(tool, stopped);
        }

        if (produced.Text is null)
        {
            return Failed(tool, produced.Error ?? ErrorCodes.Internal);
        }

        return Encoding.UTF8.GetByteCount(produced.Text) > descriptor.Limits.MaxResultBytes
            ? Failed(tool, ErrorCodes.ResultTooLarge)
            : produced;
    }

    // On a write tool no error says the call may be repeated when its outcome is unknown.
    private static Outcome Failed(ExposedTool tool, ErrorCode code) => new(
        Error: code,
        Retryable: code.Retryable && (tool.Descriptor.Effect == Effect.Read || code == ErrorCodes.RateLimited));

    private async Task<Outcome> Produce(Exchange exchange, ExposedTool tool, JsonElement arguments, CancellationToken token)
    {
        var call = new ToolCall(exchange.CorrelationId, exchange.Endpoint.Id, exchange.Caller, token);
        JsonElement result;
        try
        {
            result = await tool.Handler(arguments, call).ConfigureAwait(false);
        }
        catch (ToolException error)
        {
            return new Outcome(Error: error.Code);
        }

        // What the handler gave is checked, then what redaction made of it.
        var text = Checked(tool, result);
        if (text is not null && options.Redact is { } redact)
        {
            try
            {
                text = Checked(tool, await redact(result, tool.Info, call).ConfigureAwait(false));
            }
            catch (ToolException)
            {
                return new Outcome(Error: ErrorCodes.Internal);
            }
        }

        if (text is null)
        {
            return new Outcome(Error: ErrorCodes.Internal);
        }

        using var sent = JsonDocument.Parse(text, new JsonDocumentOptions { MaxDepth = CanonicalMaxDepth });
        return new Outcome(sent.RootElement.Clone(), text);
    }

    private const int CanonicalMaxDepth = 1001;

    // The canonical text of a result that fits its schema.
    private static string? Checked(ExposedTool tool, JsonElement result)
    {
        try
        {
            var text = CanonicalJson.Canonicalize(result);
            return ValueCheck.Failures(tool.Descriptor.OutputSchema, result) is null ? text : null;
        }
        catch (ArgumentException)
        {
            return null;
        }
    }

    // A tool is permitted only when it is visible. A policy that fails or is late denies.
    private async Task<Visibility> Judge(Exchange exchange, ExposedTool tool, CancellationToken cancel)
    {
        if (options.Policy is not { } policy)
        {
            var held = exchange.Caller.Permissions.Contains(tool.Descriptor.Permission);
            return new Visibility(held, held);
        }

        try
        {
            var (stopped, answer) = await Bounded(
                tool.Descriptor.Limits.TimeoutMs,
                token => policy(exchange.Caller, tool.Info, exchange.Endpoint.Id, token).AsTask(),
                cancel)
                .ConfigureAwait(false);
            if (stopped is null && answer is { Visible: true })
            {
                return answer;
            }
        }
        catch (Exception)
        {
            // Denied below.
        }

        return new Visibility(false, false);
    }

    // The value of the work, or why it was stopped. Work that ignores its token is left behind.
    private static async Task<(ErrorCode? Stopped, T Value)> Bounded<T>(
        long timeoutMs, Func<CancellationToken, Task<T>> work, CancellationToken cancel)
    {
        var limit = TimeSpan.FromMilliseconds(Math.Min(timeoutMs, int.MaxValue));
        var started = Stopwatch.GetTimestamp();
        var stop = CancellationTokenSource.CreateLinkedTokenSource(cancel);
        var task = Task.Run(() => work(stop.Token), CancellationToken.None);
        ErrorCode? stopped = null;
        var value = default(T)!;
        try
        {
            value = await task.WaitAsync(limit, cancel).ConfigureAwait(false);
        }
        catch (Exception error)
        {
            if (cancel.IsCancellationRequested)
            {
                stopped = ErrorCodes.Canceled;
            }
            else if (error is TimeoutException && !task.IsCompleted)
            {
                stopped = ErrorCodes.Timeout;
            }
            else if (Stopwatch.GetElapsedTime(started) <= limit)
            {
                stopped = ErrorCodes.Internal;
            }
        }

        if (stopped is null && Stopwatch.GetElapsedTime(started) > limit)
        {
            stopped = ErrorCodes.Timeout;
        }

        if (!task.IsCompleted)
        {
            _ = task.ContinueWith(
                static t => _ = t.Exception, CancellationToken.None, TaskContinuationOptions.OnlyOnFaulted, TaskScheduler.Default);
        }

        if (stopped is not null)
        {
            try
            {
                await stop.CancelAsync().ConfigureAwait(false);
            }
            catch (Exception)
            {
                // A callback the handler registered failed. The call is already over.
            }
        }

        return (stopped, value);
    }
}
