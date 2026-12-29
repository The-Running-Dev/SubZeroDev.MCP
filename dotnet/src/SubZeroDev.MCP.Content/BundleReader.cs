using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using SubZeroDev.MCP.Contracts;

namespace SubZeroDev.MCP.Content;

/// <summary>
/// Reads the bytes of <c>manifest.json</c> or <c>docs/&lt;hex&gt;.json</c>, or gives
/// <see langword="null"/> when there is no such file.
/// </summary>
/// <param name="path">The file.</param>
/// <param name="cancellationToken">Stops the read.</param>
/// <returns>The bytes.</returns>
public delegate ValueTask<byte[]?> ReadBundleFile(string path, CancellationToken cancellationToken);

/// <summary>A bundle that fails a check.</summary>
public sealed class BundleException : Exception
{
    /// <summary>Reports a check.</summary>
    /// <param name="code">The code of the check that failed.</param>
    public BundleException(string code)
        : base($"The content bundle was refused: {code}") => Code = code;

    /// <summary>The code of the check, as <c>contract/spec/content-bundle.md</c> names it.</summary>
    public string Code { get; }
}

/// <summary>The limits of the format, which keep the cost of a bundle and the size of a result bounded.</summary>
public static class BundleLimits
{
    /// <summary>The largest manifest.</summary>
    public const int ManifestBytes = 8 * 1024 * 1024;

    /// <summary>The largest file of sections.</summary>
    public const int DocumentBytes = 4 * 1024 * 1024;

    /// <summary>The most that the documents of a bundle may declare together.</summary>
    public const int BundleBytes = 64 * 1024 * 1024;

    /// <summary>The most documents.</summary>
    public const int Documents = 10_000;

    /// <summary>The most sections, counted once for each document that has them.</summary>
    public const int Sections = 100_000;
}

/// <summary>
/// Reads a content bundle and accepts it only whole: the checks of
/// <c>contract/spec/content-bundle.md</c>, in its order. The shapes are those of the two bundle schemas,
/// so this package needs no JSON Schema validator.
/// </summary>
public static partial class BundleReader
{
    private const int Tags = 32;
    private const int Tag = 128;
    private const int Language = 64;
    private const int Heading = 512;
    private const int LinkText = 512;
    private const int Url = 2048;
    private const int Path = 512;

    private static readonly UTF8Encoding Utf8 = new(false, throwOnInvalidBytes: true);

    /// <summary>Reads and verifies a bundle.</summary>
    /// <param name="read">Gives its files. Its own exceptions pass through, so that a caller can tell an unreachable bundle from a bad one.</param>
    /// <param name="cancellationToken">Stops the reading.</param>
    /// <returns>The bundle.</returns>
    /// <exception cref="BundleException">A check failed.</exception>
    public static async Task<Bundle> ReadAsync(ReadBundleFile read, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(read);
        var bytes = await read("manifest.json", cancellationToken).ConfigureAwait(false);
        var manifest = (bytes is { Length: <= BundleLimits.ManifestBytes } ? Parse(bytes, ReadManifest) : null)
            ?? throw new BundleException("manifest_invalid");
        var entries = manifest.Documents;

        // Before any file is read. A shared file counts for each document that names it.
        Refuse("bundle_too_large", entries.Sum(entry => (long)entry.SizeBytes) > BundleLimits.BundleBytes);
        Refuse("document_order", entries.Zip(entries.Skip(1)).Any(pair =>
            string.CompareOrdinal(pair.First.DocumentId, pair.Second.DocumentId) > 0));
        Refuse("duplicate_document", entries.Select(entry => entry.DocumentId).Distinct(StringComparer.Ordinal).Count() != entries.Count);
        Refuse("document_id_collection", entries.Any(entry =>
            !entry.DocumentId.StartsWith($"{entry.Collection}/", StringComparison.Ordinal)));
        var site = manifest.SiteUrl + manifest.BaseUrl;
        Refuse("url_outside_site", entries.Any(entry => !entry.CanonicalUrl.StartsWith(site, StringComparison.Ordinal)));
        Refuse("snapshot_mismatch", manifest.Hashed != manifest.SnapshotId);

        // A file that is not as long as it was declared is not kept, so that what is held stays within
        // the total checked above. The reading goes on, because an absent file is reported first.
        var revisions = entries.GroupBy(entry => entry.RevisionId, StringComparer.Ordinal).ToList();
        var files = new Dictionary<string, byte[]>(StringComparer.Ordinal);
        var misdeclared = false;
        foreach (var revision in revisions)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var file = await read($"docs/{revision.Key["sha256:".Length..]}.json", cancellationToken).ConfigureAwait(false)
                ?? throw new BundleException("document_missing");
            if (revision.All(entry => entry.SizeBytes == file.Length))
            {
                files.Add(revision.Key, file);
            }
            else
            {
                misdeclared = true;
            }
        }

        Refuse("document_mismatch", misdeclared);
        // Each file is hashed once, however many documents name it.
        Refuse("document_mismatch", files.Any(file => Digest(file.Value) != file.Key));
        var parsed = new Dictionary<string, IReadOnlyList<Section>>(StringComparer.Ordinal);
        foreach (var (revision, file) in files)
        {
            cancellationToken.ThrowIfCancellationRequested();
            parsed.Add(revision, Parse(file, ReadSections) ?? throw new BundleException("document_invalid"));
        }

        Refuse("anchor_invalid", parsed.Values.Any(sections =>
        {
            var named = sections.Where(section => section.Anchor is not null).Select(section => section.Anchor).ToList();
            return sections.Skip(1).Any(section => section.Anchor is null)
                || named.Distinct(StringComparer.Ordinal).Count() != named.Count;
        }));

        // A shared file counts for each document that names it.
        Refuse("too_many_sections", entries.Sum(entry => (long)parsed[entry.RevisionId].Count) > BundleLimits.Sections);

        return new Bundle
        {
            SourceId = manifest.SourceId,
            SiteUrl = manifest.SiteUrl,
            BaseUrl = manifest.BaseUrl,
            Locale = manifest.Locale,
            SnapshotId = manifest.SnapshotId,
            Documents = [.. entries.Select(entry => new ContentDocument
            {
                DocumentId = entry.DocumentId,
                RevisionId = entry.RevisionId,
                Collection = entry.Collection,
                Title = entry.Title,
                CanonicalUrl = entry.CanonicalUrl,
                Language = entry.Language,
                Tags = entry.Tags,
                Completeness = entry.Completeness,
                SizeBytes = entry.SizeBytes,
                Sections = parsed[entry.RevisionId],
            })],
        };
    }

    private static void Refuse(string code, bool failed)
    {
        if (failed)
        {
            throw new BundleException(code);
        }
    }

    private static string Digest(byte[] data) => "sha256:" + Convert.ToHexStringLower(SHA256.HashData(data));

    // The value of a file that is JSON in its RFC 8785 form and has the shape, or null.
    private static T? Parse<T>(byte[] bytes, Func<JsonElement, T> shape)
        where T : class
    {
        try
        {
            var text = Utf8.GetString(bytes);
            using var document = JsonDocument.Parse(text);
            return CanonicalJson.Canonicalize(document.RootElement) == text ? shape(document.RootElement) : null;
        }
        catch (Exception error) when (error is JsonException or ArgumentException or Misshapen)
        {
            return null;
        }
    }

    private static Manifest ReadManifest(JsonElement value)
    {
        Closed(value, ["formatVersion", "sourceId", "siteUrl", "baseUrl", "locale", "snapshotId", "documents", "build"]);
        Version(value);
        var build = value.GetProperty("build");
        Closed(build, ["generator"], "sourceRevision", "sourceRevisionTime");
        Text(build.GetProperty("generator"), 200, min: 1);
        if (build.TryGetProperty("sourceRevision", out var sourceRevision))
        {
            Text(sourceRevision, pattern: Revision());
        }

        if (build.TryGetProperty("sourceRevisionTime", out var sourceRevisionTime))
        {
            Text(sourceRevisionTime, pattern: Time());
        }

        var hashed = value.EnumerateObject()
            .Where(member => member.Name is not ("snapshotId" or "build"))
            .ToDictionary(member => member.Name, member => member.Value);
        return new Manifest(
            Text(value.GetProperty("sourceId"), pattern: Name()),
            Text(value.GetProperty("siteUrl"), Url, pattern: Site()),
            NoDotSegment(Text(value.GetProperty("baseUrl"), Path, pattern: Base())),
            Text(value.GetProperty("locale"), Language, pattern: LanguageTag()),
            Text(value.GetProperty("snapshotId"), pattern: Sha256()),
            List(value.GetProperty("documents"), ReadEntry, max: BundleLimits.Documents),
            Digest(Encoding.UTF8.GetBytes(CanonicalJson.Canonicalize(JsonSerializer.SerializeToElement(hashed)))));
    }

    private static Entry ReadEntry(JsonElement value)
    {
        Closed(value,
        [
            "documentId", "revisionId", "collection", "title", "canonicalUrl", "language", "tags", "state",
            "visibility", "completeness", "sizeBytes",
        ]);
        One(value.GetProperty("state"), "published");
        One(value.GetProperty("visibility"), "public");
        var tags = List(value.GetProperty("tags"), tag => Text(tag, Tag, min: 1), max: Tags);
        Require(tags.Distinct(StringComparer.Ordinal).Count() == tags.Count);
        return new Entry(
            Text(value.GetProperty("documentId"), 512, pattern: DocumentId()),
            Text(value.GetProperty("revisionId"), pattern: Sha256()),
            Text(value.GetProperty("collection"), pattern: Name()),
            Text(value.GetProperty("title"), Heading, min: 1),
            NoDotSegment(Text(value.GetProperty("canonicalUrl"), Url, pattern: Address())),
            Text(value.GetProperty("language"), Language, pattern: LanguageTag()),
            tags,
            One(value.GetProperty("completeness"), "complete", "partial"),
            Integer(value.GetProperty("sizeBytes"), 1, BundleLimits.DocumentBytes));
    }

    private static List<Section> ReadSections(JsonElement value)
    {
        Closed(value, ["formatVersion", "sections"]);
        Version(value);
        return List(value.GetProperty("sections"), ReadSection, min: 1);
    }

    private static Section ReadSection(JsonElement value)
    {
        Closed(value, ["anchor", "headingPath", "level", "text", "links", "codeBlocks"]);
        var anchor = value.GetProperty("anchor");
        return new Section
        {
            Anchor = anchor.ValueKind == JsonValueKind.Null ? null : Text(anchor, Heading, min: 1),
            HeadingPath = List(value.GetProperty("headingPath"), heading => Text(heading, Heading, min: 1), 1, 6),
            Level = Integer(value.GetProperty("level"), 1, 6),
            Text = NoCarriageReturn(value.GetProperty("text")),
            Links = List(value.GetProperty("links"), link =>
            {
                Closed(link, ["text", "url"]);
                return new ContentLink(
                    Text(link.GetProperty("text"), LinkText),
                    Text(link.GetProperty("url"), Url, pattern: LinkUrl()));
            }),
            CodeBlocks = List(value.GetProperty("codeBlocks"), block =>
            {
                Closed(block, ["language", "code"]);
                var language = block.GetProperty("language");
                return new CodeBlock(
                    language.ValueKind == JsonValueKind.Null ? null : Text(language, min: 1),
                    NoCarriageReturn(block.GetProperty("code")));
            }),
        };
    }

    private static void Require(bool holds)
    {
        if (!holds)
        {
            throw new Misshapen();
        }
    }

    // A closed object: no member it does not name, and every required one.
    private static void Closed(JsonElement value, string[] required, params string[] optional)
    {
        Require(value.ValueKind == JsonValueKind.Object);
        foreach (var member in value.EnumerateObject())
        {
            Require(required.Contains(member.Name, StringComparer.Ordinal) || optional.Contains(member.Name, StringComparer.Ordinal));
        }

        foreach (var name in required)
        {
            Require(value.TryGetProperty(name, out _));
        }
    }

    // Lengths are in code points.
    private static string Text(JsonElement value, int max = int.MaxValue, int min = 0, Regex? pattern = null)
    {
        Require(value.ValueKind == JsonValueKind.String);
        var text = value.GetString()!;
        Require(text.Length >= min);
        if (max != int.MaxValue)
        {
            Require(text.Length <= 2L * max && text.EnumerateRunes().Count() <= max);
        }

        Require(pattern is null || pattern.IsMatch(text));
        return text;
    }

    private static string NoCarriageReturn(JsonElement value)
    {
        var text = Text(value);
        Require(!text.Contains('\r', StringComparison.Ordinal));
        return text;
    }

    private static string NoDotSegment(string url)
    {
        Require(!DotSegment().IsMatch(url));
        return url;
    }

    private static string One(JsonElement value, params string[] values)
    {
        var text = Text(value);
        Require(values.Contains(text, StringComparer.Ordinal));
        return text;
    }

    private static void Version(JsonElement value) => One(value.GetProperty("formatVersion"), "1.0");

    private static int Integer(JsonElement value, int min, int max)
    {
        Require(value.ValueKind == JsonValueKind.Number && value.TryGetDouble(out var number)
            && number == Math.Floor(number) && number >= min && number <= max);
        return (int)value.GetDouble();
    }

    private static List<T> List<T>(JsonElement value, Func<JsonElement, T> item, int min = 0, int max = int.MaxValue)
    {
        Require(value.ValueKind == JsonValueKind.Array && value.GetArrayLength() >= min && value.GetArrayLength() <= max);
        return [.. value.EnumerateArray().Select(item)];
    }

    [GeneratedRegex(@"^sha256:[0-9a-f]{64}\z")]
    private static partial Regex Sha256();

    [GeneratedRegex(@"^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*\z")]
    private static partial Regex LanguageTag();

    [GeneratedRegex(@"^[a-z][a-z0-9-]{0,63}\z")]
    private static partial Regex Name();

    [GeneratedRegex(@"^https?://[^\x00-\x20\x7f/?#@\\]+\z")]
    private static partial Regex Site();

    [GeneratedRegex(@"^/([^\x00-\x20\x7f?#\\]*/)?\z")]
    private static partial Regex Base();

    [GeneratedRegex(@"^[^\x00-\x1f\x7f]+\z")]
    private static partial Regex DocumentId();

    [GeneratedRegex(@"^https?://[^\x00-\x20\x7f\\]+\z")]
    private static partial Regex Address();

    [GeneratedRegex(@"^(https?://[^\x00-\x20\x7f/?#\\]+([/?#][^\x00-\x20\x7f]*)?|mailto:[^\x00-\x20\x7f]+)\z")]
    private static partial Regex LinkUrl();

    [GeneratedRegex(@"/(\.|%2[Ee]){1,2}(?![^/?#])")]
    private static partial Regex DotSegment();

    [GeneratedRegex(@"^[0-9a-f]{7,64}\z")]
    private static partial Regex Revision();

    [GeneratedRegex(@"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})\z")]
    private static partial Regex Time();

    private sealed record Manifest(
        string SourceId, string SiteUrl, string BaseUrl, string Locale, string SnapshotId, List<Entry> Documents, string Hashed);

    private sealed record Entry(
        string DocumentId, string RevisionId, string Collection, string Title, string CanonicalUrl, string Language,
        List<string> Tags, string Completeness, int SizeBytes);

    private sealed class Misshapen : Exception;
}
