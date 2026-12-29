using System.Text.Json;

namespace SubZeroDev.MCP.Contracts;

// What a provider is made of. It is here, and not with the server, so that a provider needs no
// server, SDK or web host.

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
