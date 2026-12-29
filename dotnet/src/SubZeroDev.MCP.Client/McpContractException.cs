using System.Net;
using System.Text.Json;
using ModelContextProtocol;
using SubZeroDev.MCP.Contracts;

namespace SubZeroDev.MCP.Client;

/// <summary>
/// The one shape of everything that can go wrong with a call, whichever layer it came from. The
/// message is the code, and never carries text from the server.
/// </summary>
public sealed class McpContractException : Exception
{
    internal McpContractException(Failure failure, bool outcomeUnknown = false)
        : base(failure.Code)
    {
        Code = failure.Code;
        Category = failure.Category;
        Retryable = failure.Retryable && !outcomeUnknown;
        CorrelationId = failure.CorrelationId;
        Paths = failure.Paths;
        OutcomeUnknown = outcomeUnknown;
    }

    /// <summary>
    /// One of the contract's codes, or one a newer server added: decide by <see cref="Category"/>
    /// and <see cref="Retryable"/>.
    /// </summary>
    public string Code { get; }

    /// <summary>The category, as contract/vectors/errors.json names them.</summary>
    public string Category { get; }

    /// <summary>Whether the same call may succeed later. Never true when the outcome is unknown.</summary>
    public bool Retryable { get; }

    /// <summary>The id that joins this failure to the server's logs, when the server answered.</summary>
    public string? CorrelationId { get; }

    /// <summary>Where the arguments fail the tool's input schema. Only on <c>invalid_arguments</c>.</summary>
    public IReadOnlyList<string>? Paths { get; }

    /// <summary>The tool may write, and nothing says whether it did.</summary>
    public bool OutcomeUnknown { get; }
}

internal sealed record Failure(
    string Code, string Category, bool Retryable, string? CorrelationId = null, IReadOnlyList<string>? Paths = null)
{
    private static readonly HashSet<string> Categories = [.. ErrorCodes.All.Select(code => code.Category)];

    public static Failure Of(ErrorCode code, string? correlationId = null) =>
        new(code.Code, code.Category, code.Retryable, correlationId);

    /// <summary>Whether a call that failed like this may still have run.</summary>
    public bool MayHaveRun =>
        Category is "timeout" or "upstream" or "infrastructure" || Code == ErrorCodes.ResultTooLarge.Code;

    /// <summary>Reads the error a server sent, or <c>null</c> when it is not the contract's.</summary>
    public static Failure? Sent(JsonElement error)
    {
        if (error.ValueKind != JsonValueKind.Object
            || Text(error, "code") is not { } code
            || !IsCode(code)
            || Text(error, "category") is not { } category
            || !Categories.Contains(category)
            || !error.TryGetProperty("retryable", out var retryable)
            || retryable.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
        {
            return null;
        }

        List<string>? paths = null;
        if (error.TryGetProperty("paths", out var listed)
            && listed.ValueKind == JsonValueKind.Array
            && listed.EnumerateArray().All(path => path.ValueKind == JsonValueKind.String))
        {
            paths = [.. listed.EnumerateArray().Select(path => path.GetString()!)];
        }

        return new(code, category, retryable.GetBoolean(), Text(error, "correlationId"), paths);
    }

    /// <summary>What the SDK threw, in the contract's terms.</summary>
    public static Failure Thrown(Exception error) => error switch
    {
        McpContractException own => new(own.Code, own.Category, own.Retryable, own.CorrelationId, own.Paths),
        McpProtocolException protocol => Protocol(protocol),
        HttpRequestException { StatusCode: { } status } => Of(Status(status)),
        // The SDK throws the second when the server asks for input nobody here gives.
        JsonException or InvalidOperationException => Of(ErrorCodes.Internal),
        // The caller's cancel and the time limit are told apart before this.
        TimeoutException => Of(ErrorCodes.Timeout),
        _ => Of(ErrorCodes.UpstreamUnavailable),
    };

    private static Failure Protocol(McpProtocolException error)
    {
        // The SDK leaves the members of the error's data here, as plain values or as JSON.
        var data = new Dictionary<string, object?>(StringComparer.Ordinal);
        foreach (System.Collections.DictionaryEntry entry in error.Data)
        {
            if (entry.Key is string name)
            {
                data[name] = entry.Value;
            }
        }

        var members = JsonSerializer.SerializeToElement(data);
        var correlationId = Text(members, "correlationId");
        if (Sent(members) is { } sent)
        {
            return sent;
        }

        // A tool that does not exist and one the caller may not see are answered alike.
        if (error.ErrorCode == McpErrorCode.InvalidParams && error.Message.EndsWith("Unknown tool", StringComparison.Ordinal))
        {
            return Of(ErrorCodes.NotFound, correlationId);
        }

        return Of(error.ErrorCode == McpErrorCode.InvalidParams ? ErrorCodes.InvalidArguments : ErrorCodes.Internal, correlationId);
    }

    private static ErrorCode Status(HttpStatusCode status) => status switch
    {
        HttpStatusCode.Unauthorized => ErrorCodes.AuthenticationRequired,
        HttpStatusCode.Forbidden => ErrorCodes.InsufficientScope,
        HttpStatusCode.NotFound => ErrorCodes.NotFound,
        HttpStatusCode.RequestEntityTooLarge => ErrorCodes.InvalidArguments,
        HttpStatusCode.TooManyRequests => ErrorCodes.RateLimited,
        >= HttpStatusCode.InternalServerError => ErrorCodes.UpstreamUnavailable,
        _ => ErrorCodes.Internal,
    };

    private static bool IsCode(string code) =>
        code.Length is > 0 and <= 64 && char.IsAsciiLetterLower(code[0])
        && code.All(c => char.IsAsciiLetterLower(c) || char.IsAsciiDigit(c) || c == '_');

    private static string? Text(JsonElement value, string name) =>
        value.TryGetProperty(name, out var member) && member.ValueKind == JsonValueKind.String
            ? member.GetString()
            : null;
}
