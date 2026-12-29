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

/// <summary>A provider's descriptor together with the code behind its tools.</summary>
public sealed class Provider
{
    /// <summary>The descriptor of contract/schema/v1/provider.schema.json.</summary>
    public required JsonElement Descriptor { get; init; }

    /// <summary>The handler of each tool, by name.</summary>
    public IReadOnlyDictionary<string, ToolHandler> Handlers { get; init; } = new Dictionary<string, ToolHandler>();

    /// <summary>The provider's read-only resources, when it has them.</summary>
    public ResourceSet? Resources { get; init; }
}

/// <summary>Runs one tool.</summary>
/// <param name="arguments">The arguments, already checked against the input schema.</param>
/// <param name="call">What is known about the call.</param>
/// <returns>The structured result.</returns>
public delegate ValueTask<JsonElement> ToolHandler(JsonElement arguments, ToolCall call);

/// <summary>Who is calling.</summary>
/// <param name="Permissions">The permissions the caller holds.</param>
/// <param name="Subject">The caller's identity, when the request was authenticated.</param>
/// <param name="Tenant">The tenant the request belongs to.</param>
public sealed record Caller(IReadOnlyCollection<string> Permissions, string? Subject = null, string? Tenant = null);

/// <summary>What is known about one call.</summary>
/// <param name="CorrelationId">The id that joins the answer, the audit record and the logs.</param>
/// <param name="Endpoint">The endpoint's id.</param>
/// <param name="Caller">Who is calling.</param>
/// <param name="CancellationToken">Cancelled when the caller gives up or the call runs out of time.</param>
public sealed record ToolCall(string CorrelationId, string Endpoint, Caller Caller, CancellationToken CancellationToken);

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

/// <summary>The two read tools behind a provider's resources.</summary>
public sealed class ResourceSet
{
    /// <summary>The tool behind <c>resources/list</c>.</summary>
    public required ResourceList List { get; init; }

    /// <summary>The tool behind <c>resources/read</c>.</summary>
    public required ResourceRead Read { get; init; }
}

/// <summary>How a list of resources is made from a tool.</summary>
/// <param name="Tool">The tool's name.</param>
/// <param name="Arguments">The tool's arguments for a cursor.</param>
/// <param name="Page">The resources in a result of the tool.</param>
public sealed record ResourceList(string Tool, Func<string?, JsonElement> Arguments, Func<JsonElement, ResourcePage> Page);

/// <summary>How a resource is read through a tool.</summary>
/// <param name="Tool">The tool's name.</param>
/// <param name="Arguments">The tool's arguments for a URI, or <c>null</c> when the URI names no resource.</param>
public sealed record ResourceRead(string Tool, Func<string, JsonElement?> Arguments);

/// <summary>One page of resources.</summary>
/// <param name="Resources">The resources.</param>
/// <param name="NextCursor">The cursor of the next page, when there is one.</param>
public sealed record ResourcePage(IReadOnlyList<ResourceEntry> Resources, string? NextCursor = null);

/// <summary>One listed resource.</summary>
/// <param name="Uri">The resource's URI.</param>
/// <param name="Name">Its name.</param>
/// <param name="Title">Its name for people.</param>
/// <param name="Description">What it is.</param>
/// <param name="MimeType">Its media type.</param>
public sealed record ResourceEntry(
    string Uri, string Name, string? Title = null, string? Description = null, string? MimeType = null);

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
