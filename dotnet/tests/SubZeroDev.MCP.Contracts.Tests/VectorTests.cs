using System.Text.Json;

namespace SubZeroDev.MCP.Contracts.Tests;

public class VectorTests
{
    [Fact]
    public void CanonicalizationVectors()
    {
        foreach (var vector in Vectors("canonicalization"))
        {
            using var input = JsonDocument.Parse(vector.GetProperty("input").GetString()!);
            Assert.Equal(vector.GetProperty("canonical").GetString(), CanonicalJson.Canonicalize(input.RootElement));
        }
    }

    [Fact]
    public void DigestVectors()
    {
        foreach (var vector in Vectors("digest"))
        {
            var tools = vector.GetProperty("tools").Deserialize<ToolDescriptor[]>(JsonSerializerOptions.Web)!
                .Select(tool => tool.ToVisibleTool())
                .ToArray();

            Assert.Equal(vector.GetProperty("canonical").GetString(), ContractDigest.CanonicalToolSet(tools));
            Assert.Equal(vector.GetProperty("digest").GetString(), ContractDigest.Compute(tools));
        }
    }

    [Fact]
    public void ProfileVectors()
    {
        foreach (var vector in Vectors("profile"))
        {
            var found = SchemaProfile.Violations(vector.GetProperty("schema"));

            Assert.True(
                vector.GetProperty("valid").GetBoolean() == (found.Count == 0),
                $"{vector.GetProperty("name").GetString()}: {string.Join(", ", found)}");
        }
    }

    [Fact]
    public void ErrorVectors()
    {
        var expected = Vectors("errors").Select(vector => (
            vector.GetProperty("code").GetString()!,
            vector.GetProperty("category").GetString()!,
            vector.GetProperty("retryable").GetBoolean()));

        Assert.Equal(expected, ErrorCodes.All.Select(code => (code.Code, code.Category, code.Retryable)));
    }

    private static JsonElement[] Vectors(string name)
    {
        var path = Path.Combine(AppContext.BaseDirectory, "vectors", name + ".json");
        using var document = JsonDocument.Parse(File.ReadAllText(path));
        JsonElement[] vectors = [.. document.RootElement.EnumerateArray().Select(vector => vector.Clone())];
        Assert.NotEmpty(vectors);
        return vectors;
    }
}
