using System.Text.Json;
using Microsoft.AspNetCore.Http;
using SubZeroDev.MCP.Contracts;

namespace SubZeroDev.MCP.Server;

/// <summary>What a server is built from.</summary>
public sealed class ContractServerOptions
{
    /// <summary>The configuration of contract/schema/v1/endpoint-config.schema.json.</summary>
    public required JsonElement Config { get; init; }

    /// <summary>The installed providers.</summary>
    public required IReadOnlyList<Provider> Providers { get; init; }

    /// <summary>
    /// The caller of a request to an authenticated endpoint, given the endpoint's id, or <c>null</c>
    /// when the request carries no valid token. It checks the token's signature, expiry and audience.
    /// Without it, every request to an authenticated endpoint is refused.
    /// </summary>
    public Func<HttpRequest, string, ValueTask<Caller?>>? Authenticate { get; init; }

    /// <summary>The name the server gives itself.</summary>
    public string Name { get; init; } = "subzerodev-mcp";

    /// <summary>The version the server gives itself.</summary>
    public string Version { get; init; } = "0.0.0";

    /// <summary>Who sees and may call a tool. By default a caller sees what they hold the permission for.</summary>
    public ToolPolicy? Policy { get; init; }

    /// <summary>Changes a result before it is sent.</summary>
    public ResultRedactor? Redact { get; init; }

    /// <summary>Takes the record of each call. By default it is a line of JSON on stderr.</summary>
    public Func<AuditRecord, ValueTask>? Audit { get; init; }
}

/// <summary>What a policy is told about a tool.</summary>
/// <param name="Name">The tool's name.</param>
/// <param name="Permission">The permission it declares.</param>
/// <param name="Effect">Whether it only reads.</param>
public sealed record ToolInfo(string Name, string Permission, Effect Effect);

/// <summary>A policy's answer.</summary>
/// <param name="Visible">Whether the caller sees the tool.</param>
/// <param name="Permitted">Whether the caller may call it. It counts only when the tool is visible.</param>
public sealed record Visibility(bool Visible, bool Permitted);

/// <summary>Decides who sees and may call a tool. A policy that fails denies.</summary>
/// <param name="caller">Who is asking.</param>
/// <param name="tool">The tool asked about.</param>
/// <param name="endpoint">The endpoint's id.</param>
/// <param name="cancellationToken">Cancelled when the answer is no longer wanted.</param>
/// <returns>The decision.</returns>
public delegate ValueTask<Visibility> ToolPolicy(Caller caller, ToolInfo tool, string endpoint, CancellationToken cancellationToken);

/// <summary>Changes a result before it is sent. The changed result must still fit the output schema.</summary>
/// <param name="result">The handler's result.</param>
/// <param name="tool">The tool that gave it.</param>
/// <param name="call">The call it answers.</param>
/// <returns>The result to send.</returns>
public delegate ValueTask<JsonElement> ResultRedactor(JsonElement result, ToolInfo tool, ToolCall call);

/// <summary>What is recorded of a call. It never holds arguments, results or tokens.</summary>
/// <param name="CorrelationId">The call's correlation id.</param>
/// <param name="Endpoint">The endpoint's id.</param>
/// <param name="Tool">The tool's name, or <c>null</c> when what was asked for cannot be a tool name.</param>
/// <param name="Outcome"><c>ok</c>, <c>unknown_tool</c>, <c>rejected</c> or an error code.</param>
/// <param name="DurationMs">How long the call took.</param>
/// <param name="RequestBytes">The size of the request.</param>
/// <param name="ResultBytes">The size of the result, when there is one.</param>
public sealed record AuditRecord(
    string CorrelationId,
    string Endpoint,
    string? Tool,
    string Outcome,
    double DurationMs,
    long RequestBytes,
    long ResultBytes);

/// <summary>A configuration or provider the server does not start with.</summary>
public sealed class StartupException : Exception
{
    internal StartupException(string code, string detail)
        : base($"{code}: {detail}")
    {
        Code = code;
    }

    /// <summary>The code of contract/spec/configuration.md.</summary>
    public string Code { get; }
}
