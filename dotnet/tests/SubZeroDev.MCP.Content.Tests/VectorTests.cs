using System.Text;
using System.Text.Json;
using SubZeroDev.MCP.Contracts;

namespace SubZeroDev.MCP.Content.Tests;

public sealed class VectorTests
{
    private static JsonElement Load(string name) => JsonElement.Parse(Make.Vector(name));

    private static string Text(JsonElement value, string name) => value.GetProperty(name).GetString()!;

    [Fact]
    public async Task TheReaderAnswersEveryBundleVector()
    {
        foreach (var vector in Load("bundle.json").EnumerateArray())
        {
            var documents = vector.GetProperty("documents");
            ValueTask<byte[]?> Read(string path, CancellationToken cancel)
            {
                if (path == "manifest.json")
                {
                    return ValueTask.FromResult<byte[]?>(Encoding.UTF8.GetBytes(Text(vector, "manifest")));
                }

                var hex = path["docs/".Length..^".json".Length];
                return ValueTask.FromResult(!documents.TryGetProperty(hex, out var file) ? null
                    : file.ValueKind == JsonValueKind.String ? Encoding.UTF8.GetBytes(file.GetString()!)
                    : Convert.FromBase64String(Text(file, "base64")));
            }

            string? error = null;
            try
            {
                await BundleReader.ReadAsync(Read, TestContext.Current.CancellationToken);
            }
            catch (BundleException refused)
            {
                error = refused.Code;
            }

            Assert.Equal((Text(vector, "name"), vector.GetProperty("error").GetString()), (Text(vector, "name"), error));
        }
    }

    [Fact]
    public async Task AFileThatCannotBeReadIsNotCalledABadBundle()
    {
        var unreachable = new IOException("unreachable");
        var thrown = await Assert.ThrowsAsync<IOException>(
            () => BundleReader.ReadAsync((_, _) => throw unreachable, TestContext.Current.CancellationToken));
        Assert.Same(unreachable, thrown);
    }

    [Fact]
    public void TheSearchGivesTheTokensAndTheOrderOfTheVectors()
    {
        var vectors = Load("search.json");
        foreach (var vector in vectors.GetProperty("tokens").EnumerateArray())
        {
            var expected = vector.GetProperty("tokens").EnumerateArray().Select(token => token.GetString());
            Assert.Equal(
                $"{Text(vector, "name")}: {string.Join('|', expected)}",
                $"{Text(vector, "name")}: {string.Join('|', ContentSearch.Tokenize(Text(vector, "text")))}");
        }

        var ranking = vectors.GetProperty("ranking");
        List<Bundle> bundles = [.. ranking.GetProperty("sources").EnumerateArray().Select(source => new Bundle
        {
            SourceId = Text(source, "sourceId"),
            SiteUrl = "https://x.test",
            BaseUrl = "/",
            Locale = "en",
            SnapshotId = "",
            Documents = [.. source.GetProperty("documents").EnumerateArray().Select(document => new ContentDocument
            {
                DocumentId = Text(document, "id"),
                RevisionId = "",
                Collection = "",
                Title = Text(document, "title"),
                CanonicalUrl = "",
                Language = "en",
                Sections = [.. document.GetProperty("sections").EnumerateArray().Select(section => Make.Section(
                    null,
                    Text(section, "text"),
                    [.. section.GetProperty("headingPath").EnumerateArray().Select(heading => heading.GetString()!)]))],
            })],
        })];
        foreach (var query in ranking.GetProperty("queries").EnumerateArray())
        {
            var expected = query.GetProperty("hits").EnumerateArray().Select(hit => hit.GetString());
            var found = ContentSearch.Bm25(bundles, Text(query, "query"))
                .Select(hit => $"{hit.SourceId} {hit.DocumentId} {hit.Section}");
            Assert.Equal(
                $"{Text(query, "name")}: {string.Join(", ", expected)}",
                $"{Text(query, "name")}: {string.Join(", ", found)}");
        }
    }

    [Fact]
    public void TheDescriptorIsTheOneOfTheVectorsWithinTheSchemaProfile()
    {
        var descriptor = ContentProvider.Descriptor;
        Assert.Equal(CanonicalJson.Canonicalize(Load("content-tools.json")), CanonicalJson.Canonicalize(descriptor));
        foreach (var tool in descriptor.GetProperty("tools").EnumerateArray())
        {
            Assert.Empty(SchemaProfile.Violations(tool.GetProperty("inputSchema")));
            Assert.Empty(SchemaProfile.Violations(tool.GetProperty("outputSchema")));
        }
    }
}
