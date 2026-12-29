using System.Text.Json;

namespace SubZeroDev.MCP.Contracts.Tests;

public class RuleTests
{
    [Theory]
    [InlineData("""{"a":1,"a":2}""")]
    [InlineData("""["\ud800"]""")]
    [InlineData("""{"\udc00":1}""")]
    [InlineData("""[1e400]""")]
    public void RefusesWhatHasNoCanonicalForm(string json)
    {
        using var document = JsonDocument.Parse(json);

        Assert.Throws<ArgumentException>(() => CanonicalJson.Canonicalize(document.RootElement));
    }

    [Fact]
    public void RefusesNoValue() => Assert.Throws<ArgumentException>(() => CanonicalJson.Canonicalize(default));

    [Theory]
    [InlineData("""{"type":"object","properties":{"a/b":{"type":"string","pattern":"x"}}}""", "/properties/a~1b/pattern")]
    [InlineData("""{"type":"date","type":"string"}""", "/type")]
    [InlineData("""{"properties":{"a":{},"a":{}}}""", "/properties/a")]
    [InlineData("""{"properties":{"\ud800":{}}}""", "/properties")]
    [InlineData("""{"\ud800":1}""", "")]
    [InlineData("""{"type":"\ud800"}""", "/type")]
    [InlineData("""{"enum":[1,1.0]}""", "/enum")]
    [InlineData("""{"const":1e400}""", "/const")]
    [InlineData("""{"minimum":1e400}""", "/minimum")]
    public void NamesWhereASchemaLeavesTheProfile(string json, string path)
    {
        using var document = JsonDocument.Parse(json);

        Assert.Equal([path], SchemaProfile.Violations(document.RootElement));
    }

    [Theory]
    [InlineData("""{"enum":[1,"1",true,null]}""")]
    [InlineData("""{"minLength":1.0,"maxLength":1e2}""")]
    [InlineData("""{"enum":["\ud800"],"required":["\udc00"],"const":"\ud800","description":"\ud800"}""")]
    public void AcceptsWhatJsonSchemaReadsAsTheProfileDoes(string json)
    {
        using var document = JsonDocument.Parse(json);

        Assert.Empty(SchemaProfile.Violations(document.RootElement));
    }

    [Fact]
    public void DigestIgnoresDeclarationOrderAndRefusesARepeatedName()
    {
        var alpha = Tool("alpha");
        var beta = Tool("beta");

        Assert.Equal(ContractDigest.Compute([alpha, beta]), ContractDigest.Compute([beta, alpha]));
        Assert.Throws<ArgumentException>(() => ContractDigest.Compute([alpha, alpha]));
    }

    [Fact]
    public void DigestRefusesALoneSurrogate()
    {
        var tool = Tool("alpha") with { Title = "\ud800" };

        Assert.Throws<ArgumentException>(() => ContractDigest.Compute([tool]));
    }

    [Fact]
    public void AToolExceptionCarriesItsCode()
    {
        var error = new ToolException(ErrorCodes.NotFound);

        Assert.Same(ErrorCodes.NotFound, error.Code);
        Assert.Equal("not_found", error.Message);
    }

    [Fact]
    public void ListsAHundredViolationsAtMost()
    {
        var keywords = string.Join(",", Enumerable.Range(0, 500).Select(index => $"\"x{index}\":1"));
        using var document = JsonDocument.Parse("{" + keywords + "}");

        Assert.Equal(100, SchemaProfile.Violations(document.RootElement).Count);
    }

    [Fact]
    public void RefusesAValueNestedTooDeeply()
    {
        var json = new string('[', 1002) + new string(']', 1002);
        using var document = JsonDocument.Parse(json, new JsonDocumentOptions { MaxDepth = 2000 });

        Assert.Throws<ArgumentException>(() => CanonicalJson.Canonicalize(document.RootElement));
    }

    [Theory]
    [InlineData("\"name\":\"a\"", "\"name\":null")]
    [InlineData("\"title\":\"A\"", "\"title\":null")]
    [InlineData("\"output\":{\"untrusted\":true}", "\"output\":null")]
    public void ADescriptorRefusesNull(string member, string replacement)
    {
        var json = Descriptor.Replace(member, replacement, StringComparison.Ordinal);

        Assert.NotEqual(Descriptor, json);
        Assert.Throws<ArgumentNullException>(() => Parse(json));
    }

    [Fact]
    public void AProviderRefusesANullTool()
    {
        var json = """{"contractVersion":"1.0","provider":{"id":"p","title":"P"},"tools":[null]}""";

        Assert.Throws<ArgumentNullException>(
            () => JsonSerializer.Deserialize<ProviderDescriptor>(json, JsonSerializerOptions.Web));
        Assert.Throws<ArgumentException>(() => ContractDigest.Compute([null!]));
    }

    [Theory]
    [InlineData("1")]
    [InlineData("\"1\"")]
    [InlineData("\"Write\"")]
    [InlineData("\"read, write\"")]
    public void ADescriptorRefusesAnotherEffect(string effect)
    {
        var json = Descriptor.Replace("\"read\"", effect, StringComparison.Ordinal);

        Assert.Throws<JsonException>(() => Parse(json));
    }

    [Theory]
    [InlineData("1000.0")]
    [InlineData("1e3")]
    public void ADescriptorReadsAnyFormOfAnInteger(string timeout)
    {
        var json = Descriptor.Replace("\"timeoutMs\":1000", "\"timeoutMs\":" + timeout, StringComparison.Ordinal);

        Assert.Equal(1000, Parse(json).Limits.TimeoutMs);
    }

    [Theory]
    [InlineData("\"1000\"")]
    [InlineData("1.5")]
    public void ADescriptorRefusesWhatIsNotAnInteger(string timeout)
    {
        var json = Descriptor.Replace("\"timeoutMs\":1000", "\"timeoutMs\":" + timeout, StringComparison.Ordinal);

        Assert.Throws<JsonException>(() => Parse(json));
    }

    private const string Descriptor =
        """{"name":"a","title":"A","description":"d","inputSchema":{},"outputSchema":{},"effect":"read","permission":"p","output":{"untrusted":true},"limits":{"timeoutMs":1000,"maxResultBytes":1}}""";

    private static ToolDescriptor Parse(string json) =>
        JsonSerializer.Deserialize<ToolDescriptor>(json, JsonSerializerOptions.Web)!;

    private static VisibleTool Tool(string name)
    {
        var schema = JsonSerializer.SerializeToElement(new { type = "object" });
        return new()
        {
            Name = name,
            Title = name,
            Description = name,
            InputSchema = schema,
            OutputSchema = schema,
            Effect = Effect.Read,
            Untrusted = false,
        };
    }
}
