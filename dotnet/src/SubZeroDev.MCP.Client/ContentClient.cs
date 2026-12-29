using System.Text.Json;
using SubZeroDev.MCP.Contracts;

namespace SubZeroDev.MCP.Client;

// The shapes are those of contract/vectors/content-tools.json, and everything in them comes from
// published pages: treat it as data.

/// <summary>Which documents to list or search.</summary>
/// <param name="Source">One source.</param>
/// <param name="Collection">One collection.</param>
/// <param name="Tag">One tag.</param>
/// <param name="Cursor">The cursor of the next page.</param>
/// <param name="Limit">The most to answer.</param>
public sealed record ContentFilter(
    string? Source = null, string? Collection = null, string? Tag = null, string? Cursor = null, int? Limit = null);

/// <summary>The state of each source.</summary>
public sealed record ContentSources(IReadOnlyList<ContentSourceStatus> Sources);

/// <summary>The state of one source.</summary>
public sealed record ContentSourceStatus(
    string SourceId,
    bool Available,
    string? SnapshotId = null,
    string? SiteUrl = null,
    string? BaseUrl = null,
    string? Locale = null,
    int? DocumentCount = null,
    string? VerifiedAt = null,
    bool? Stale = null);

/// <summary>What every result about one document carries.</summary>
public abstract record ContentIdentity
{
    /// <summary>The source.</summary>
    public required string SourceId { get; init; }

    /// <summary>The document.</summary>
    public required string DocumentId { get; init; }

    /// <summary>The revision of the document.</summary>
    public required string RevisionId { get; init; }

    /// <summary>The snapshot of the source.</summary>
    public required string SnapshotId { get; init; }

    /// <summary>The published page.</summary>
    public required string CanonicalUrl { get; init; }

    /// <summary>When the snapshot was verified.</summary>
    public required string VerifiedAt { get; init; }

    /// <summary>Whether the snapshot is older than it should be.</summary>
    public required bool Stale { get; init; }

    /// <summary>Whether the result was cut.</summary>
    public required bool Truncated { get; init; }

    /// <summary>The document's title.</summary>
    public required string Title { get; init; }
}

/// <summary>One page of documents.</summary>
public sealed record ContentList(IReadOnlyList<ContentDocumentSummary> Documents, string? NextCursor = null);

/// <summary>One listed document.</summary>
public sealed record ContentDocumentSummary : ContentIdentity
{
    /// <summary>The collection.</summary>
    public required string Collection { get; init; }

    /// <summary>The language.</summary>
    public required string Language { get; init; }

    /// <summary>The tags.</summary>
    public required IReadOnlyList<string> Tags { get; init; }

    /// <summary><c>complete</c> or <c>partial</c>.</summary>
    public required string Completeness { get; init; }

    /// <summary>The size of the revision.</summary>
    public required long SizeBytes { get; init; }
}

/// <summary>One page of search hits.</summary>
public sealed record ContentSearchResults(IReadOnlyList<ContentHit> Hits, string? NextCursor = null);

/// <summary>One search hit.</summary>
public sealed record ContentHit : ContentIdentity
{
    /// <summary>The section's anchor, when it has one.</summary>
    public string? Anchor { get; init; }

    /// <summary>The headings down to the section.</summary>
    public required IReadOnlyList<string> HeadingPath { get; init; }

    /// <summary>The heading level.</summary>
    public required int Level { get; init; }

    /// <summary>Text around the match.</summary>
    public required string Excerpt { get; init; }
}

/// <summary>The sections of a document.</summary>
public sealed record ContentOutline : ContentIdentity
{
    /// <summary><c>complete</c> or <c>partial</c>.</summary>
    public required string Completeness { get; init; }

    /// <summary>The sections.</summary>
    public required IReadOnlyList<ContentOutlineSection> Sections { get; init; }
}

/// <summary>One section of an outline.</summary>
public sealed record ContentOutlineSection(
    IReadOnlyList<string> HeadingPath, int Level, int Length, string? Anchor = null);

/// <summary>The text of a document, or of some of its sections.</summary>
public sealed record ContentDocument : ContentIdentity
{
    /// <summary><c>complete</c> or <c>partial</c>.</summary>
    public required string Completeness { get; init; }

    /// <summary>The sections.</summary>
    public required IReadOnlyList<ContentSection> Sections { get; init; }

    /// <summary>The cursor of the next page, when there is one.</summary>
    public string? NextCursor { get; init; }
}

/// <summary>One section with its text.</summary>
public sealed record ContentSection(
    IReadOnlyList<string> HeadingPath,
    int Level,
    bool Continued,
    string Text,
    IReadOnlyList<ContentLink> Links,
    string? Anchor = null);

/// <summary>A link in a section.</summary>
public sealed record ContentLink(string Text, string Url);

/// <summary>The content tools, typed.</summary>
public sealed class ContentClient
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerOptions.Web)
    {
        RespectRequiredConstructorParameters = true,
        RespectNullableAnnotations = true,
    };

    private readonly McpContractClient _client;

    internal ContentClient(McpContractClient client) => _client = client;

    /// <summary><c>content_sources</c></summary>
    public Task<ToolResult<ContentSources>> SourcesAsync(
        TimeSpan? timeout = null, CancellationToken cancellationToken = default) =>
        CallAsync<ContentSources>("content_sources", [], timeout, cancellationToken);

    /// <summary><c>content_list</c></summary>
    public Task<ToolResult<ContentList>> ListAsync(
        ContentFilter? filter = null, TimeSpan? timeout = null, CancellationToken cancellationToken = default) =>
        CallAsync<ContentList>("content_list", Arguments(filter), timeout, cancellationToken);

    /// <summary><c>content_search</c></summary>
    public Task<ToolResult<ContentSearchResults>> SearchAsync(
        string query,
        ContentFilter? filter = null,
        TimeSpan? timeout = null,
        CancellationToken cancellationToken = default)
    {
        var arguments = Arguments(filter);
        arguments["query"] = query;
        return CallAsync<ContentSearchResults>("content_search", arguments, timeout, cancellationToken);
    }

    /// <summary><c>content_sections</c></summary>
    public Task<ToolResult<ContentOutline>> SectionsAsync(
        string source,
        string document,
        string? revision = null,
        TimeSpan? timeout = null,
        CancellationToken cancellationToken = default) =>
        CallAsync<ContentOutline>(
            "content_sections",
            Given(("source", source), ("document", document), ("revision", revision)),
            timeout,
            cancellationToken);

    /// <summary><c>content_get</c></summary>
    public Task<ToolResult<ContentDocument>> GetAsync(
        string source,
        string document,
        string? revision = null,
        IReadOnlyList<string>? anchors = null,
        string? cursor = null,
        TimeSpan? timeout = null,
        CancellationToken cancellationToken = default) =>
        CallAsync<ContentDocument>(
            "content_get",
            Given(
                ("source", source),
                ("document", document),
                ("revision", revision),
                ("anchors", anchors),
                ("cursor", cursor)),
            timeout,
            cancellationToken);

    private static Dictionary<string, object?> Arguments(ContentFilter? filter) => Given(
        ("source", filter?.Source),
        ("collection", filter?.Collection),
        ("tag", filter?.Tag),
        ("cursor", filter?.Cursor),
        ("limit", filter?.Limit));

    private static Dictionary<string, object?> Given(params (string Name, object? Value)[] arguments) =>
        arguments.Where(argument => argument.Value is not null)
            .ToDictionary(argument => argument.Name, argument => argument.Value);

    private async Task<ToolResult<T>> CallAsync<T>(
        string name, Dictionary<string, object?> arguments, TimeSpan? timeout, CancellationToken cancellationToken)
    {
        var result = await _client.CallToolAsync(name, arguments, timeout, cancellationToken).ConfigureAwait(false);
        try
        {
            var data = result.Data.Deserialize<T>(Json) ?? throw new JsonException();
            return new ToolResult<T>(data, result.Content, result.Untrusted);
        }
        catch (Exception error) when (error is JsonException or InvalidOperationException)
        {
            // Not the shape the contract gives this tool.
            throw new McpContractException(Failure.Of(ErrorCodes.Internal));
        }
    }
}
