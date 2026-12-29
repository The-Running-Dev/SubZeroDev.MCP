using System.Diagnostics;
using System.Text;

namespace SubZeroDev.MCP.Content.Tests;

public sealed class SearchTests
{
    private static (string Excerpt, bool Truncated) Excerpt(string text, string query) => ContentSearch.Excerpter(query)(text);

    private static string Repeat(string text, int count) => string.Concat(Enumerable.Repeat(text, count));

    private static int CodePoints(string text) => text.EnumerateRunes().Count();

    [Fact]
    public void AnExcerptIsAtMost240CodePointsAroundTheFirstWordFound()
    {
        Assert.Equal(("one two", false), Excerpt("one\ntwo", "two"));
        var (excerpt, truncated) = Excerpt($"{Repeat("🙂 ", 300)}needle {Repeat("z ", 300)}", "needle");
        Assert.Equal(240, CodePoints(excerpt));
        Assert.Equal(80, CodePoints(excerpt.Split("needle")[0]));
        Assert.True(truncated);
        Assert.EndsWith("needle", Excerpt(Repeat("a ", 300) + "needle", "needle").Excerpt, StringComparison.Ordinal);
    }

    [Fact]
    public void AnExcerptLooksForAWordInTheFirst65536CodePointsOnly()
    {
        static string At(int before) => Excerpt($"{Repeat("🙂", before)} needle", "needle").Excerpt;
        Assert.EndsWith("needle", At(65_534), StringComparison.Ordinal);
        Assert.DoesNotContain("needle", At(65_535), StringComparison.Ordinal);
    }

    [Fact]
    public void RunsOfMillionsOfCharactersOrOfMarksAreReadAndQuickly()
    {
        var started = Stopwatch.StartNew();
        Assert.Equal(16_384, ContentSearch.Tokenize(new string('x', 4 << 20)).Count);
        Assert.Equal(4096, ContentSearch.Tokenize(Repeat("𝒜", 1 << 20)).Count);
        Assert.Equal(240, Excerpt(new string('x', 4 << 20), "y").Excerpt.Length);
        // NFKC sorts marks of different classes against each other, which is quadratic without the cut.
        Assert.Single(ContentSearch.Tokenize("a" + Repeat("\u0301\u0323", 200_000)));
        Assert.Single(ContentSearch.Tokenize("a" + Repeat("\uFF9E\u0323", 200_000)));
        Assert.True(started.ElapsedMilliseconds < 5000, $"{started.ElapsedMilliseconds} ms");
    }

    [Fact]
    public void AnExcerptFindsAWordThatASymbolStandsFor()
    {
        Assert.Contains("㎞", Excerpt($"{Repeat("a ", 300)}5 ㎞ {Repeat("z ", 300)}", "km").Excerpt, StringComparison.Ordinal);
        Assert.EndsWith("\u20A8", Excerpt(Repeat("a ", 300) + "\u20A8", "rs").Excerpt, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData("か\u3099", "が")]
    [InlineData("ハ\u309A", "パ")]
    [InlineData("ﾄﾞ", "ド")]
    public void AnExcerptFindsAKanaWhoseMarkIsWrittenApart(string written, string query) =>
        Assert.EndsWith(written, Excerpt(Repeat("x ", 500) + written, query).Excerpt, StringComparison.Ordinal);

    // What the TypeScript tokenizer gives: ECMAScript lowers with the full mappings.
    [Theory]
    [InlineData("ΟΔΟΣ", "οδος|final")]
    [InlineData("İSTANBUL", "i\u0307stanbul")]
    public void TextIsLoweredAsTheTypeScriptServerLowersIt(string text, string expected) =>
        Assert.Equal(
            expected.Replace("οδος|final", "οδο\u03C2", StringComparison.Ordinal),
            string.Join('|', ContentSearch.Tokenize(text)));

    [Fact]
    public void ATextThatIsNotWellFormedIsTokenizedAndNotRefused() =>
        Assert.Equal(["a", "b", "c"], ContentSearch.Tokenize("a\uD800b\uFFFEc"));
}
