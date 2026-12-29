using System.Buffers.Text;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using SubZeroDev.MCP.Contracts;

namespace SubZeroDev.MCP.Content;

/// <summary>A verified snapshot of a source.</summary>
/// <param name="Bundle">The bundle.</param>
/// <param name="VerifiedAt">When it was verified, as an RFC 3339 time.</param>
/// <param name="Stale">Whether it is older than it should be.</param>
public sealed record ActiveSnapshot(Bundle Bundle, string VerifiedAt, bool Stale);

/// <summary>A configured source.</summary>
/// <param name="SourceId">Its id.</param>
/// <param name="Active">Its snapshot: none until one is verified, or once it is too old.</param>
public sealed record SourceState(string SourceId, ActiveSnapshot? Active = null);

/// <summary>What the content tools read.</summary>
public sealed class ContentOptions
{
    /// <summary>The sources. Read once for each call, so one call sees one set of snapshots.</summary>
    public required Func<IReadOnlyList<SourceState>> Sources { get; init; }

    /// <summary>Which sources a caller may know of. Absent, every source.</summary>
    public Func<string, ToolCall, bool>? Visible { get; init; }

    /// <summary>The search. Absent, <see cref="ContentSearch.Bm25"/>.</summary>
    public BundleSearch? Search { get; init; }
}

/// <summary>The five content tools of <c>contract/spec/content-tools.md</c>, as a provider a server can install.</summary>
public static partial class ContentProvider
{
    private const int MaxResultBytes = 65536;
    private const int DefaultPage = 10;

    private static readonly Lazy<JsonElement> Described = new(() =>
    {
        using var stream = typeof(ContentProvider).Assembly.GetManifestResourceStream("content-tools.json")!;
        using var bytes = new MemoryStream();
        stream.CopyTo(bytes);
        return JsonElement.Parse(bytes.ToArray());
    });

    /// <summary>The descriptor of the tools.</summary>
    public static JsonElement Descriptor => Described.Value;

    /// <summary>Makes the provider.</summary>
    /// <param name="options">What the tools read.</param>
    /// <returns>The provider, with its documents as resources.</returns>
    /// <exception cref="PlatformNotSupportedException">The process runs without globalization, so text cannot be normalized.</exception>
    public static Provider Create(ContentOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        if (!NormalizesWithIcu())
        {
            throw new PlatformNotSupportedException(
                "The content tools need ICU. Turn InvariantGlobalization and System.Globalization.UseNls off.");
        }

        var tools = new Tools(options);
        ToolHandler Handler(Func<JsonElement, ToolCall, JsonObject> run) =>
            (arguments, call) => ValueTask.FromResult(JsonSerializer.SerializeToElement(run(arguments, call)));

        return new Provider
        {
            Descriptor = Descriptor,
            Handlers = new Dictionary<string, ToolHandler>(StringComparer.Ordinal)
            {
                ["content_sources"] = Handler(tools.Sources),
                ["content_list"] = Handler(tools.List),
                ["content_search"] = Handler(tools.Search),
                ["content_sections"] = Handler(tools.Sections),
                ["content_get"] = Handler(tools.Get),
            },
            Resources = new ResourceSet
            {
                List = new ResourceList("content_list", ListArguments, Page),
                Read = new ResourceRead("content_get", ReadArguments),
            },
        };
    }

    // With InvariantGlobalization, normalizing changes nothing, and Windows NLS refuses noncharacters.
    // Either way search would differ from other servers.
    private static bool NormalizesWithIcu()
    {
        try
        {
            return "\uFFFF".Normalize(NormalizationForm.FormKC).Length == 1
                && "\uFB01".Normalize(NormalizationForm.FormKC) == "fi";
        }
        catch (ArgumentException)
        {
            return false;
        }
    }

    private static JsonElement ListArguments(string? cursor)
    {
        var arguments = new JsonObject { ["limit"] = 50 };
        if (cursor is not null)
        {
            arguments["cursor"] = cursor;
        }

        return JsonSerializer.SerializeToElement(arguments);
    }

    private static ResourcePage Page(JsonElement result) => new(
        [.. result.GetProperty("documents").EnumerateArray().Select(document =>
        {
            var documentId = document.GetProperty("documentId").GetString()!;
            return new ResourceEntry(
                ResourceUri(document.GetProperty("sourceId").GetString()!, documentId),
                documentId,
                document.GetProperty("title").GetString(),
                MimeType: "application/json");
        })],
        result.TryGetProperty("nextCursor", out var next) ? next.GetString() : null);

    // The arguments of content_get for a URI written exactly as ResourceUri writes it.
    private static JsonElement? ReadArguments(string uri)
    {
        var match = ResourcePattern().Match(uri);
        if (!match.Success)
        {
            return null;
        }

        var source = match.Groups[1].Value;
        var document = string.Join('/', match.Groups[2].Value.Split('/').Select(Uri.UnescapeDataString));
        // What does not decode stays as it was, and then it is not written as ResourceUri writes it.
        return ResourceUri(source, document) == uri
            ? JsonSerializer.SerializeToElement(new JsonObject { ["source"] = source, ["document"] = document })
            : null;
    }

    private static string ResourceUri(string sourceId, string documentId) =>
        $"content://{sourceId}/{string.Join('/', documentId.Split('/').Select(Encode))}";

    // As ECMAScript's encodeURIComponent does, which leaves five characters that .NET escapes. Every
    // percent sign in the escaped text starts an escape, so replacing them changes nothing else.
    private static string Encode(string segment) => Uri.EscapeDataString(segment)
        .Replace("%21", "!", StringComparison.Ordinal)
        .Replace("%27", "'", StringComparison.Ordinal)
        .Replace("%28", "(", StringComparison.Ordinal)
        .Replace("%29", ")", StringComparison.Ordinal)
        .Replace("%2A", "*", StringComparison.Ordinal);

    [GeneratedRegex(@"^content://([a-z][a-z0-9-]{0,63})/(.+)\z", RegexOptions.Singleline)]
    private static partial Regex ResourcePattern();

    private sealed record Active(string SourceId, Bundle Bundle, string VerifiedAt, bool Stale);

    private sealed record Cursor(long[] Position, string Query, string Snapshots)
    {
        public string Next(params long[] position)
        {
            var written = new JsonObject
            {
                ["p"] = new JsonArray([.. position.Select(value => (JsonNode)value)]),
                ["q"] = Query,
                ["s"] = Snapshots,
            };
            return Base64Url.EncodeToString(Encoding.UTF8.GetBytes(written.ToJsonString()));
        }
    }

    private sealed class Tools(ContentOptions options)
    {
        private const long LargestSafe = 9007199254740991;

        private readonly BundleSearch search = options.Search ?? ContentSearch.Bm25;

        // The sources this caller may know of, in a fixed order.
        private List<SourceState> Known(ToolCall call) =>
            [.. options.Sources()
                .Where(source => options.Visible?.Invoke(source.SourceId, call) ?? true)
                .OrderBy(source => source.SourceId, StringComparer.Ordinal)];

        // A bundle of another source is not this source's snapshot.
        private static Active? Verified(SourceState source) =>
            source.Active is { } active && active.Bundle.SourceId == source.SourceId
                ? new Active(source.SourceId, active.Bundle, active.VerifiedAt, active.Stale)
                : null;

        // The verified sources a request reads. A source the caller may not know of is answered like one
        // that does not exist.
        private (List<Active> Verified, List<Active> Chosen) Select(ToolCall call, string? requested)
        {
            var all = Known(call);
            var verified = all.Select(Verified).OfType<Active>().ToList();
            if (requested is null)
            {
                return all.Count > 0 && verified.Count == 0
                    ? throw new ToolException(ErrorCodes.SourceUnverified)
                    : (verified, verified);
            }

            if (!all.Exists(source => source.SourceId == requested))
            {
                throw new ToolException(ErrorCodes.NotFound);
            }

            var chosen = verified.Where(source => source.SourceId == requested).ToList();
            return chosen.Count > 0 ? (verified, chosen) : throw new ToolException(ErrorCodes.SourceUnverified);
        }

        public JsonObject Sources(JsonElement arguments, ToolCall call) => new()
        {
            ["sources"] = new JsonArray([.. Known(call).Select(source =>
            {
                if (Verified(source) is not { } found)
                {
                    return (JsonNode)new JsonObject { ["sourceId"] = source.SourceId, ["available"] = false };
                }

                return new JsonObject
                {
                    ["sourceId"] = found.SourceId,
                    ["available"] = true,
                    ["snapshotId"] = found.Bundle.SnapshotId,
                    ["siteUrl"] = found.Bundle.SiteUrl,
                    ["baseUrl"] = found.Bundle.BaseUrl,
                    ["locale"] = found.Bundle.Locale,
                    ["documentCount"] = found.Bundle.Documents.Count,
                    ["verifiedAt"] = found.VerifiedAt,
                    ["stale"] = found.Stale,
                };
            })]),
        };

        public JsonObject List(JsonElement arguments, ToolCall call)
        {
            var (_, chosen) = Select(call, String(arguments, "source"));
            var at = At("content_list", arguments, chosen, 1);
            var found = chosen
                .SelectMany(source => source.Bundle.Documents
                    .Where(document => Matches(document, arguments))
                    .Select(document => (Source: source, Document: document)))
                .ToList();
            var from = Clamp(at.Position[0]);
            var documents = Fill(from, found.Count, Limit(arguments), index =>
            {
                var (source, document) = found[index];
                var item = Provenance(source, document, false);
                item["title"] = document.Title;
                item["collection"] = document.Collection;
                item["language"] = document.Language;
                item["tags"] = Strings(document.Tags);
                item["completeness"] = document.Completeness;
                item["sizeBytes"] = document.SizeBytes;
                return item;
            });
            return Paged("documents", documents, at, from, found.Count);
        }

        public JsonObject Search(JsonElement arguments, ToolCall call)
        {
            var query = String(arguments, "query")!;
            var (verified, chosen) = Select(call, String(arguments, "source"));
            var at = At("content_search", arguments, verified, 1);
            // Scores count every visible source, so a filter removes hits and never reorders them.
            var found = new List<(Active Source, ContentDocument Document, Section Section)>();
            foreach (var hit in search([.. verified.Select(source => source.Bundle)], query))
            {
                var source = chosen.Find(item => item.SourceId == hit.SourceId);
                var document = source?.Bundle.Find(hit.DocumentId);
                if (source is not null && document is not null && Matches(document, arguments))
                {
                    found.Add((source, document, document.Sections[hit.Section]));
                }
            }

            var from = Clamp(at.Position[0]);
            // Documents that share a file share its sections, and an excerpt of one is that of all.
            var excerptOf = ContentSearch.Excerpter(query);
            var excerpts = new Dictionary<Section, (string Excerpt, bool Truncated)>(ReferenceEqualityComparer.Instance);
            var hits = Fill(from, found.Count, Limit(arguments), index =>
            {
                var (source, document, section) = found[index];
                if (!excerpts.TryGetValue(section, out var part))
                {
                    excerpts.Add(section, part = excerptOf(section.Text));
                }

                var item = Provenance(source, document, part.Truncated);
                item["title"] = document.Title;
                AddHeading(item, section);
                item["excerpt"] = part.Excerpt;
                return item;
            });
            return Paged("hits", hits, at, from, found.Count);
        }

        public JsonObject Sections(JsonElement arguments, ToolCall call)
        {
            var (source, document, _) = One("content_sections", arguments, call, 0);
            var sections = document.Sections;
            var result = About(source, document);
            var outline = Fill(
                0,
                sections.Count,
                sections.Count,
                index =>
                {
                    var item = new JsonObject();
                    AddHeading(item, sections[index]);
                    item["length"] = sections[index].Text.EnumerateRunes().Count();
                    return item;
                },
                MaxResultBytes - Bytes(result) - 1024);
            result["truncated"] = outline.Count < sections.Count;
            result["sections"] = outline;
            return result;
        }

        public JsonObject Get(JsonElement arguments, ToolCall call)
        {
            // The position is a section, a place in its text and a place in its links.
            var (source, document, at) = One("content_get", arguments, call, 3);
            var selected = document.Sections;
            if (arguments.TryGetProperty("anchors", out var asked))
            {
                var anchors = asked.EnumerateArray().Select(anchor => anchor.GetString()!).ToHashSet(StringComparer.Ordinal);
                var held = document.Sections.Select(section => section.Anchor).OfType<string>().ToHashSet(StringComparer.Ordinal);
                if (!anchors.IsSubsetOf(held))
                {
                    throw new ToolException(ErrorCodes.NotFound);
                }

                selected = [.. document.Sections.Where(section => section.Anchor is not null && anchors.Contains(section.Anchor))];
            }

            var result = About(source, document);
            var index = Clamp(at.Position[0]);
            var offset = Clamp(at.Position[1]);
            var link = Clamp(at.Position[2]);
            var room = MaxResultBytes - Bytes(result) - 1024;
            var sections = new JsonArray();
            while (index < selected.Count)
            {
                var section = selected[index];
                // Only a cursor this server did not write can point into the middle of a character.
                if (offset < section.Text.Length && char.IsLowSurrogate(section.Text[offset]))
                {
                    throw new ToolException(ErrorCodes.CursorInvalid);
                }

                var rest = section.Text[Math.Min(offset, section.Text.Length)..];
                var links = section.Links.Skip(link).ToList();
                var continued = offset > 0 || link > 0;
                JsonObject Part(string text, int count)
                {
                    var part = new JsonObject();
                    AddHeading(part, section);
                    part["continued"] = continued;
                    part["text"] = text;
                    part["links"] = new JsonArray([.. links.Take(count).Select(item => (JsonNode)Link(item))]);
                    return part;
                }

                var whole = Part(rest, links.Count);
                var size = Bytes(whole) + 1;
                if (size <= room)
                {
                    sections.Add(whole);
                    room -= size;
                    index++;
                    offset = 0;
                    link = 0;
                    continue;
                }

                if (sections.Count > 0)
                {
                    break;
                }

                // The section alone does not fit: as much of its text as does, then as many links.
                var text = Longest(rest, start => Bytes(Part(start, 0)) <= room);
                var taken = 0;
                if (text == rest)
                {
                    var left = room - Bytes(Part(text, 0));
                    while (taken < links.Count && (left -= Bytes(Link(links[taken])) + 1) >= 0)
                    {
                        taken++;
                    }
                }

                // A page always moves on. One that cannot fit is refused as too large.
                if (text.Length == 0 && taken == 0)
                {
                    if (rest.Length > 0)
                    {
                        text = rest[..(char.IsSurrogatePair(rest, 0) ? 2 : 1)];
                    }
                    else
                    {
                        taken = 1;
                    }
                }

                sections.Add(Part(text, taken));
                offset += text.Length;
                link += taken;
                if (offset >= section.Text.Length && link >= section.Links.Count)
                {
                    index++;
                    offset = 0;
                    link = 0;
                }

                break;
            }

            var more = index < selected.Count;
            result["truncated"] = more;
            result["sections"] = sections;
            if (more)
            {
                result["nextCursor"] = at.Next(index, offset, link);
            }

            return result;
        }

        // The one document a request names, at the revision it asks for.
        private (Active Source, ContentDocument Document, Cursor At) One(string name, JsonElement arguments, ToolCall call, int positions)
        {
            var source = Select(call, String(arguments, "source")).Chosen[0];
            var at = At(name, arguments, [source], positions);
            var document = source.Bundle.Find(String(arguments, "document")!) ?? throw new ToolException(ErrorCodes.NotFound);
            return String(arguments, "revision") is { } revision && revision != document.RevisionId
                ? throw new ToolException(ErrorCodes.RevisionUnavailable)
                : (source, document, at);
        }

        // A cursor holds a position, the request it belongs to and the snapshots it was made from. It
        // grants nothing: every call applies visibility again, so a changed cursor only moves within the
        // result.
        private static Cursor At(string name, JsonElement arguments, List<Active> sources, int size)
        {
            var request = new JsonObject();
            foreach (var member in arguments.EnumerateObject())
            {
                if (member.Name is not ("cursor" or "limit"))
                {
                    request[member.Name] = JsonNode.Parse(member.Value.GetRawText());
                }
            }

            var query = Hash(new JsonArray(name, request));
            var snapshots = Hash(new JsonArray([.. sources.Select(source =>
                (JsonNode)new JsonArray(source.SourceId, source.Bundle.SnapshotId))]));
            var cursor = new Cursor(new long[size], query, snapshots);
            return String(arguments, "cursor") is { } given ? cursor with { Position = Read(given, cursor, size) } : cursor;
        }

        private static long[] Read(string given, Cursor cursor, int size)
        {
            JsonDocument document;
            try
            {
                document = JsonDocument.Parse(Encoding.UTF8.GetString(Base64Url.DecodeFromChars(given)));
            }
            catch (Exception error) when (error is FormatException or JsonException)
            {
                throw new ToolException(ErrorCodes.CursorInvalid);
            }

            using (document)
            {
                try
                {
                    return Positions(document.RootElement, cursor, size);
                }
                // Reading a name or a string that holds a lone surrogate throws.
                catch (InvalidOperationException)
                {
                    throw new ToolException(ErrorCodes.CursorInvalid);
                }
            }
        }

        private static long[] Positions(JsonElement read, Cursor cursor, int size)
        {
            if (read.ValueKind != JsonValueKind.Object
                || !read.TryGetProperty("q", out var q) || q.ValueKind != JsonValueKind.String || !q.ValueEquals(cursor.Query)
                || !read.TryGetProperty("s", out var s) || s.ValueKind != JsonValueKind.String
                || !read.TryGetProperty("p", out var p) || p.ValueKind != JsonValueKind.Array || p.GetArrayLength() != size
                || !p.EnumerateArray().All(value => value.ValueKind == JsonValueKind.Number && value.TryGetDouble(out var number)
                    && number == Math.Floor(number) && number >= 0 && number <= LargestSafe))
            {
                throw new ToolException(ErrorCodes.CursorInvalid);
            }

            return s.ValueEquals(cursor.Snapshots)
                ? [.. p.EnumerateArray().Select(value => (long)value.GetDouble())]
                : throw new ToolException(ErrorCodes.CursorExpired);
        }

        private static string? String(JsonElement arguments, string name) =>
            arguments.TryGetProperty(name, out var value) ? value.GetString() : null;

        private static int Limit(JsonElement arguments) =>
            arguments.TryGetProperty("limit", out var limit) ? (int)limit.GetDouble() : DefaultPage;

        private static int Clamp(long position) => (int)Math.Min(position, int.MaxValue);

        private static bool Matches(ContentDocument document, JsonElement arguments) =>
            (String(arguments, "collection") is not { } collection || document.Collection == collection)
            && (String(arguments, "tag") is not { } tag || document.Tags.Contains(tag, StringComparer.Ordinal));

        private static JsonObject Provenance(Active source, ContentDocument document, bool truncated) => new()
        {
            ["sourceId"] = source.SourceId,
            ["documentId"] = document.DocumentId,
            ["revisionId"] = document.RevisionId,
            ["snapshotId"] = source.Bundle.SnapshotId,
            ["canonicalUrl"] = document.CanonicalUrl,
            ["verifiedAt"] = source.VerifiedAt,
            ["stale"] = source.Stale,
            ["truncated"] = truncated,
        };

        private static JsonObject About(Active source, ContentDocument document)
        {
            var about = Provenance(source, document, false);
            about["title"] = document.Title;
            about["completeness"] = document.Completeness;
            return about;
        }

        private static void AddHeading(JsonObject into, Section section)
        {
            if (section.Anchor is not null)
            {
                into["anchor"] = section.Anchor;
            }

            into["headingPath"] = Strings(section.HeadingPath);
            into["level"] = section.Level;
        }

        private static JsonArray Strings(IEnumerable<string> values) => new([.. values.Select(value => (JsonNode)value)]);

        private static JsonObject Link(ContentLink link) => new() { ["text"] = link.Text, ["url"] = link.Url };

        private static int Bytes(JsonNode value) =>
            Encoding.UTF8.GetByteCount(CanonicalJson.Canonicalize(JsonSerializer.SerializeToElement(value)));

        private static string Hash(JsonNode value) => Base64Url.EncodeToString(SHA256.HashData(
            Encoding.UTF8.GetBytes(CanonicalJson.Canonicalize(JsonSerializer.SerializeToElement(value)))))[..22];

        // The items from `from` that fit in a page: at most `limit`, and at least one when any is left.
        // The default room leaves space for the cursor and the object around the items.
        private static JsonArray Fill(int from, int to, int limit, Func<int, JsonObject> item, int room = MaxResultBytes - 1024)
        {
            var items = new JsonArray();
            for (var at = from; at < to && items.Count < limit; at++)
            {
                var next = item(at);
                room -= Bytes(next) + 1;
                if (room < 0 && items.Count > 0)
                {
                    break;
                }

                items.Add((JsonNode)next);
            }

            return items;
        }

        private static JsonObject Paged(string name, JsonArray items, Cursor at, int from, int found)
        {
            var end = (long)from + items.Count;
            var result = new JsonObject { [name] = items };
            if (end < found)
            {
                result["nextCursor"] = at.Next(end);
            }

            return result;
        }

        // The longest start of `value` that fits, never ending inside a surrogate pair.
        private static string Longest(string value, Func<string, bool> fits)
        {
            string Cut(int length) => value[..(length > 0 && char.IsHighSurrogate(value[length - 1]) ? length - 1 : length)];
            var low = 0;
            // No character takes less than a byte.
            var high = Math.Min(value.Length, MaxResultBytes);
            while (low < high)
            {
                var middle = (low + high + 1) / 2;
                if (fits(Cut(middle)))
                {
                    low = middle;
                }
                else
                {
                    high = middle - 1;
                }
            }

            return Cut(low);
        }
    }
}
