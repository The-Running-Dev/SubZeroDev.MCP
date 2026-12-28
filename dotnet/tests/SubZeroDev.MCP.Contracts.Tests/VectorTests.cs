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
            Assert.Equal(vector.GetProperty("canonical").GetString(), CanonicalJson.Write(input.RootElement));
        }
    }

    [Fact]
    public void DigestVectors()
    {
        foreach (var vector in Vectors("digest"))
        {
            Assert.Equal(vector.GetProperty("digest").GetString(), CanonicalJson.Digest(vector.GetProperty("tools")));
        }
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
