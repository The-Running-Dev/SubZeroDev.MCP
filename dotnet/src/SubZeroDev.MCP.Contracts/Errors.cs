namespace SubZeroDev.MCP.Contracts;

/// <summary>One of the contract's error codes.</summary>
public sealed class ErrorCode
{
    internal ErrorCode(string code, string category, bool retryable)
    {
        Code = code;
        Category = category;
        Retryable = retryable;
    }

    /// <summary>The code as it is sent.</summary>
    public string Code { get; }

    /// <summary>The category as it is sent.</summary>
    public string Category { get; }

    /// <summary>Whether the same call may succeed later.</summary>
    public bool Retryable { get; }

    /// <inheritdoc/>
    public override string ToString() => Code;
}

/// <summary>The error codes of contract/vectors/errors.json.</summary>
public static class ErrorCodes
{
    /// <summary><c>invalid_arguments</c></summary>
    public static ErrorCode InvalidArguments { get; } = new("invalid_arguments", "validation", false);

    /// <summary><c>cursor_invalid</c></summary>
    public static ErrorCode CursorInvalid { get; } = new("cursor_invalid", "validation", false);

    /// <summary><c>authentication_required</c></summary>
    public static ErrorCode AuthenticationRequired { get; } = new("authentication_required", "authorization", false);

    /// <summary><c>insufficient_scope</c></summary>
    public static ErrorCode InsufficientScope { get; } = new("insufficient_scope", "authorization", false);

    /// <summary><c>not_found</c></summary>
    public static ErrorCode NotFound { get; } = new("not_found", "not_found", false);

    /// <summary><c>revision_unavailable</c></summary>
    public static ErrorCode RevisionUnavailable { get; } = new("revision_unavailable", "precondition", false);

    /// <summary><c>cursor_expired</c></summary>
    public static ErrorCode CursorExpired { get; } = new("cursor_expired", "precondition", false);

    /// <summary><c>precondition_failed</c></summary>
    public static ErrorCode PreconditionFailed { get; } = new("precondition_failed", "precondition", false);

    /// <summary><c>conflict</c></summary>
    public static ErrorCode Conflict { get; } = new("conflict", "conflict", false);

    /// <summary><c>idempotency_mismatch</c></summary>
    public static ErrorCode IdempotencyMismatch { get; } = new("idempotency_mismatch", "conflict", false);

    /// <summary><c>rate_limited</c></summary>
    public static ErrorCode RateLimited { get; } = new("rate_limited", "limit", true);

    /// <summary><c>result_too_large</c></summary>
    public static ErrorCode ResultTooLarge { get; } = new("result_too_large", "limit", false);

    /// <summary><c>upstream_unavailable</c></summary>
    public static ErrorCode UpstreamUnavailable { get; } = new("upstream_unavailable", "upstream", true);

    /// <summary><c>timeout</c></summary>
    public static ErrorCode Timeout { get; } = new("timeout", "timeout", true);

    /// <summary><c>canceled</c></summary>
    public static ErrorCode Canceled { get; } = new("canceled", "timeout", false);

    /// <summary><c>source_unverified</c></summary>
    public static ErrorCode SourceUnverified { get; } = new("source_unverified", "infrastructure", true);

    /// <summary><c>internal</c></summary>
    public static ErrorCode Internal { get; } = new("internal", "infrastructure", false);

    /// <summary>Every code, in the order of the vectors.</summary>
    public static IReadOnlyList<ErrorCode> All { get; } = Array.AsReadOnly(
    [
        InvalidArguments,
        CursorInvalid,
        AuthenticationRequired,
        InsufficientScope,
        NotFound,
        RevisionUnavailable,
        CursorExpired,
        PreconditionFailed,
        Conflict,
        IdempotencyMismatch,
        RateLimited,
        ResultTooLarge,
        UpstreamUnavailable,
        Timeout,
        Canceled,
        SourceUnverified,
        Internal,
    ]);
}

/// <summary>What a handler throws to report one of the contract's codes. Its message is never sent.</summary>
public sealed class ToolException : Exception
{
    /// <summary>Reports a code.</summary>
    /// <param name="code">The code to report.</param>
    public ToolException(ErrorCode code)
        : base(code?.Code)
    {
        ArgumentNullException.ThrowIfNull(code);
        Code = code;
    }

    /// <summary>The code to report.</summary>
    public ErrorCode Code { get; }
}
