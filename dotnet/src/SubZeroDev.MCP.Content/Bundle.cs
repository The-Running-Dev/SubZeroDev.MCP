namespace SubZeroDev.MCP.Content;

/// <summary>A link of a section.</summary>
/// <param name="Text">The words of the link.</param>
/// <param name="Url">Where it goes.</param>
public sealed record ContentLink(string Text, string Url);

/// <summary>A block of code of a section.</summary>
/// <param name="Language">Its language, when one is named.</param>
/// <param name="Code">The code.</param>
public sealed record CodeBlock(string? Language, string Code);

/// <summary>A section of a document.</summary>
public sealed class Section
{
    /// <summary>Its anchor. Only the first section of a document may have none.</summary>
    public required string? Anchor { get; init; }

    /// <summary>The headings it is under, outermost first.</summary>
    public required IReadOnlyList<string> HeadingPath { get; init; }

    /// <summary>Its heading level, 1 to 6.</summary>
    public required int Level { get; init; }

    /// <summary>Its text.</summary>
    public required string Text { get; init; }

    /// <summary>Its links.</summary>
    public IReadOnlyList<ContentLink> Links { get; init; } = [];

    /// <summary>Its blocks of code.</summary>
    public IReadOnlyList<CodeBlock> CodeBlocks { get; init; } = [];
}

/// <summary>A published document of a bundle.</summary>
public sealed class ContentDocument
{
    /// <summary>Its id, which starts with its collection.</summary>
    public required string DocumentId { get; init; }

    /// <summary>The digest of its sections.</summary>
    public required string RevisionId { get; init; }

    /// <summary>Its collection.</summary>
    public required string Collection { get; init; }

    /// <summary>Its title.</summary>
    public required string Title { get; init; }

    /// <summary>Its public address.</summary>
    public required string CanonicalUrl { get; init; }

    /// <summary>Its language tag.</summary>
    public required string Language { get; init; }

    /// <summary>Its tags.</summary>
    public IReadOnlyList<string> Tags { get; init; } = [];

    /// <summary><c>complete</c> or <c>partial</c>.</summary>
    public string Completeness { get; init; } = "complete";

    /// <summary>The size of the file of its sections.</summary>
    public int SizeBytes { get; init; }

    /// <summary>Its sections. Documents that share a file share this list.</summary>
    public required IReadOnlyList<Section> Sections { get; init; }
}

/// <summary>A verified bundle. It must not be changed: its index is built once.</summary>
public sealed class Bundle
{
    private Dictionary<string, ContentDocument>? byId;

    /// <summary>The source it is a snapshot of.</summary>
    public required string SourceId { get; init; }

    /// <summary>The origin of the site.</summary>
    public required string SiteUrl { get; init; }

    /// <summary>The path of the site under its origin.</summary>
    public required string BaseUrl { get; init; }

    /// <summary>The language of the site.</summary>
    public required string Locale { get; init; }

    /// <summary>The digest of its manifest.</summary>
    public required string SnapshotId { get; init; }

    /// <summary>The documents, in the order of the manifest, which is by id.</summary>
    public required IReadOnlyList<ContentDocument> Documents { get; init; }

    /// <summary>The document with an id, or <see langword="null"/>.</summary>
    /// <param name="documentId">The id.</param>
    /// <returns>The document.</returns>
    public ContentDocument? Find(string documentId)
    {
        ArgumentNullException.ThrowIfNull(documentId);
        byId ??= Documents.ToDictionary(document => document.DocumentId, StringComparer.Ordinal);
        return byId.GetValueOrDefault(documentId);
    }
}
