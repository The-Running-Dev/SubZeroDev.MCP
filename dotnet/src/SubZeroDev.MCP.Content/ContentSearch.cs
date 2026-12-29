using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;

namespace SubZeroDev.MCP.Content;

/// <summary>A section that a search found.</summary>
/// <param name="SourceId">The source.</param>
/// <param name="DocumentId">The document.</param>
/// <param name="Section">The position of the section in its document.</param>
public sealed record SearchHit(string SourceId, string DocumentId, int Section);

/// <summary>Ranks the sections of the bundles given, and only those, best first.</summary>
/// <param name="bundles">The bundles to search.</param>
/// <param name="query">The words to look for.</param>
/// <returns>The hits.</returns>
public delegate IReadOnlyList<SearchHit> BundleSearch(IReadOnlyList<Bundle> bundles, string query);

/// <summary>BM25 over sections, as <c>contract/spec/search.md</c> writes it.</summary>
public static class ContentSearch
{
    private const double K1 = 1.2;
    private const double B = 0.75;

    // Each token of a query costs a pass over the sections that hold it.
    private const int MostQueryTokens = 64;

    private const int ExcerptLength = 240;
    private const int Lead = 80;

    // How far into a section its excerpt looks for a word, so that a page of hits stays quick.
    private const int Scanned = 65_536;

    private static readonly ConditionalWeakTable<Bundle, Lazy<BundleIndex>> Indexes = [];

    /// <summary>The tokens of a text.</summary>
    /// <param name="text">The text.</param>
    /// <returns>The tokens, in their order.</returns>
    public static IReadOnlyList<string> Tokenize(string text)
    {
        ArgumentNullException.ThrowIfNull(text);
        return Words.Tokenize(text);
    }

    /// <summary>Builds the index of a bundle, once. A host calls it when it loads a snapshot.</summary>
    /// <param name="bundle">The bundle.</param>
    public static void Index(Bundle bundle) => IndexOf(bundle);

    internal static BundleIndex IndexOf(Bundle bundle)
    {
        ArgumentNullException.ThrowIfNull(bundle);
        // The table may call its factory more than once, but only one of the values is kept and read.
        return Indexes.GetValue(bundle, static key => new Lazy<BundleIndex>(() => BundleIndex.Build(key))).Value;
    }

    // The tokens of a query that count: its first 64 distinct ones.
    private static IEnumerable<string> QueryTokens(string query) =>
        Words.Tokenize(query).Distinct(StringComparer.Ordinal).Take(MostQueryTokens);

    /// <summary>Searches with BM25. Equal scores are in the order of source, document and section.</summary>
    /// <param name="bundles">The bundles to search.</param>
    /// <param name="query">The words to look for.</param>
    /// <returns>The hits.</returns>
    public static IReadOnlyList<SearchHit> Bm25(IReadOnlyList<Bundle> bundles, string query)
    {
        ArgumentNullException.ThrowIfNull(bundles);
        ArgumentNullException.ThrowIfNull(query);

        // Places are numbered across the bundles by source, then document, then position.
        var total = 0;
        var searched = new List<(string SourceId, BundleIndex Index, int Offset)>();
        foreach (var bundle in bundles.OrderBy(bundle => bundle.SourceId, StringComparer.Ordinal))
        {
            var index = IndexOf(bundle);
            searched.Add((bundle.SourceId, index, total));
            total += index.Lengths.Length;
        }

        var average = searched.Sum(source => source.Index.Length) / (double)total;
        var lengths = new int[total];
        foreach (var (_, index, offset) in searched)
        {
            index.Lengths.CopyTo(lengths, offset);
        }

        var scores = new double[total];
        // The counts of one token, and the places that have one.
        var counts = new int[total];
        var touched = new int[total];

        foreach (var token in QueryTokens(query))
        {
            var found = 0;
            foreach (var (_, index, offset) in searched)
            {
                index.Holding(token, (place, count) =>
                {
                    var at = offset + place;
                    if (counts[at] == 0)
                    {
                        touched[found++] = at;
                    }

                    counts[at] += count;
                });
            }

            var idf = Math.Log(1 + ((total - found + 0.5) / (found + 0.5)));
            for (var next = 0; next < found; next++)
            {
                var at = touched[next];
                double count = counts[at];
                var norm = 1 - B + (B * lengths[at] / average);
                scores[at] += idf * count * (K1 + 1) / (count + (K1 * norm));
                counts[at] = 0;
            }
        }

        var hits = new List<int>();
        for (var at = 0; at < total; at++)
        {
            if (scores[at] != 0)
            {
                scores[at] = Math.Floor((scores[at] * 1e6) + 0.5);
                hits.Add(at);
            }
        }

        hits.Sort((left, right) => scores[right] != scores[left] ? scores[right].CompareTo(scores[left]) : left - right);
        return [.. hits.Select(at =>
        {
            var (sourceId, index, offset) = searched.FindLast(source => source.Offset <= at);
            var (documentId, first) = index.Document(at - offset);
            return new SearchHit(sourceId, documentId, at - offset - first);
        })];
    }

    // Makes excerpts for a query: at most 240 code points of a text, on one line, around the first word
    // of the query that starts in its first 65,536.
    internal static Func<string, (string Excerpt, bool Truncated)> Excerpter(string query)
    {
        var wanted = new HashSet<string>(QueryTokens(query), StringComparer.Ordinal);
        // A text repeats its words, and reading one as a token is most of the cost.
        var known = new Dictionary<string, bool>(StringComparer.Ordinal);
        bool Holds(string word)
        {
            ref var found = ref CollectionsMarshal.GetValueRefOrAddDefault(known, word, out var exists);
            if (!exists)
            {
                found = Words.Tokenize(word).Exists(wanted.Contains);
            }

            return found;
        }

        return text =>
        {
            var reach = Forward(text, 0, Scanned);
            var start = 0;
            // Past the reach by the longest word, so that the last one is not cut.
            foreach (var (index, word) in Words.Written(text, Forward(text, reach, Words.LongestToken)))
            {
                if (index >= reach)
                {
                    break;
                }

                if (Holds(word))
                {
                    start = index;
                    break;
                }
            }

            // Only the text around the word is walked: a section can be millions of characters.
            var end = Forward(text, Back(text, start, Lead), ExcerptLength);
            var from = Back(text, end, ExcerptLength);
            return (text[from..end].Replace('\n', ' '), from > 0 || end < text.Length);
        };
    }

    // The index `count` code points before `at`, or the start.
    private static int Back(string text, int at, int count)
    {
        for (; count > 0 && at > 0; count--)
        {
            at -= at > 1 && char.IsSurrogatePair(text, at - 2) ? 2 : 1;
        }

        return at;
    }

    // The index `count` code points after `at`, or the end.
    private static int Forward(string text, int at, int count)
    {
        for (; count > 0 && at < text.Length; count--)
        {
            at += char.IsSurrogatePair(text, at) ? 2 : 1;
        }

        return at;
    }
}
