using System.Buffers.Text;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using SubZeroDev.MCP.Contracts;

namespace SubZeroDev.MCP.Content.Tests;

internal sealed record Page(
    string Id, Section[] Sections, string? Title = null, string? CanonicalUrl = null, string[]? Tags = null);

// Bundles built the way a writer builds one and read by the reader, and a provider over them.
internal static class Make
{
    public static Section Section(
        string? anchor, string text, string[]? headings = null, IReadOnlyList<ContentLink>? links = null) => new()
        {
            Anchor = anchor,
            HeadingPath = headings ?? [anchor ?? "Top"],
            Level = 2,
            Text = text,
            Links = links ?? [],
        };

    public static string Vector(string name) => File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "vectors", name));

    public static int Bytes(JsonNode node) => Encoding.UTF8.GetByteCount(Canonical(node));

    private static string Canonical(JsonNode node) => CanonicalJson.Canonicalize(JsonSerializer.SerializeToElement(node));

    private static string Sha(string data) =>
        "sha256:" + Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(data)));

    private static JsonObject SectionNode(Section section) => new()
    {
        ["anchor"] = section.Anchor,
        ["headingPath"] = new JsonArray([.. section.HeadingPath.Select(heading => (JsonNode)heading)]),
        ["level"] = section.Level,
        ["text"] = section.Text,
        ["links"] = new JsonArray([.. section.Links.Select(link =>
            (JsonNode)new JsonObject { ["text"] = link.Text, ["url"] = link.Url })]),
        ["codeBlocks"] = new JsonArray(),
    };

    public static async Task<Bundle> Bundle(string sourceId, params Page[] pages)
    {
        var files = new Dictionary<string, byte[]>(StringComparer.Ordinal);
        var documents = new JsonArray();
        foreach (var page in pages.OrderBy(page => page.Id, StringComparer.Ordinal))
        {
            var body = Canonical(new JsonObject
            {
                ["formatVersion"] = "1.0",
                ["sections"] = new JsonArray([.. page.Sections.Select(section => (JsonNode)SectionNode(section))]),
            });
            var revision = Sha(body);
            var bytes = Encoding.UTF8.GetBytes(body);
            files[$"docs/{revision[7..]}.json"] = bytes;
            documents.Add((JsonNode)new JsonObject
            {
                ["documentId"] = page.Id,
                ["revisionId"] = revision,
                ["collection"] = page.Id.Split('/')[0],
                ["title"] = page.Title ?? page.Id,
                ["canonicalUrl"] = page.CanonicalUrl ?? $"https://{sourceId}.test/{page.Id}",
                ["language"] = "en",
                ["tags"] = new JsonArray([.. (page.Tags ?? []).Select(tag => (JsonNode)tag)]),
                ["state"] = "published",
                ["visibility"] = "public",
                ["completeness"] = "complete",
                ["sizeBytes"] = bytes.Length,
            });
        }

        var manifest = new JsonObject
        {
            ["formatVersion"] = "1.0",
            ["sourceId"] = sourceId,
            ["siteUrl"] = $"https://{sourceId}.test",
            ["baseUrl"] = "/",
            ["locale"] = "en",
            ["documents"] = documents,
        };
        manifest["snapshotId"] = Sha(Canonical(manifest));
        manifest["build"] = new JsonObject { ["generator"] = "test" };
        files["manifest.json"] = Encoding.UTF8.GetBytes(Canonical(manifest));
        return await BundleReader.ReadAsync(
            (path, _) => ValueTask.FromResult(files.GetValueOrDefault(path)), TestContext.Current.CancellationToken);
    }

    public static SourceState State(Bundle bundle, bool stale = false) =>
        new(bundle.SourceId, new ActiveSnapshot(bundle, "2026-01-01T00:00:00Z", stale));

    public static string Base64(string text) => Base64Url.EncodeToString(Encoding.UTF8.GetBytes(text));
}

// A provider over sources a test can change.
internal sealed class Tools
{
    private readonly Provider provider;

    public Tools(IReadOnlyList<SourceState> sources, Func<string, bool>? visible = null)
    {
        Sources = sources;
        provider = ContentProvider.Create(new ContentOptions
        {
            Sources = () => Sources,
            Visible = visible is null ? null : (sourceId, _) => visible(sourceId),
        });
    }

    public IReadOnlyList<SourceState> Sources { get; set; }

    public ResourceSet Resources => provider.Resources!;

    public async Task<JsonObject> Run(string name, object? arguments = null)
    {
        var call = new ToolCall("test", "main", new Caller(["content:read"]), TestContext.Current.CancellationToken);
        var result = await provider.Handlers[name](JsonSerializer.SerializeToElement(arguments ?? new { }), call);
        return JsonObject.Create(result)!;
    }

    public async Task Fails(string code, string name, object? arguments = null)
    {
        var error = await Assert.ThrowsAsync<ToolException>(() => Run(name, arguments));
        Assert.Equal(code, error.Code.Code);
    }

    // Every item of a tool that pages, one request at a time.
    public async Task<List<JsonObject>> Every(string name, string items, Dictionary<string, object>? arguments = null)
    {
        var all = new List<JsonObject>();
        var asked = new Dictionary<string, object>(arguments ?? []);
        while (true)
        {
            var result = await Run(name, asked);
            Assert.True(Make.Bytes(result) <= 65536);
            all.AddRange(result[items]!.AsArray().Select(item => item!.AsObject()));
            if (result["nextCursor"] is not { } next)
            {
                return all;
            }

            asked["cursor"] = next.GetValue<string>();
        }
    }
}
