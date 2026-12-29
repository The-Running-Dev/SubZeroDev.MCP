using System.Runtime.InteropServices;

namespace SubZeroDev.MCP.Content;

// The index of a bundle. Documents that share a file share its sections, so a file is indexed once: the
// cost of an index follows what a bundle downloads, not how often it names a file. Here a "section" is
// one of a file and a "place" is one of a document.
internal sealed class BundleIndex
{
    // The documents in the bundle's order.
    private readonly List<(string DocumentId, int First, int Sections, int Title, int File)> documents = [];

    // The files, each with its first section and the documents that use it.
    private readonly List<(int First, List<int> Users)> files = [];

    // For each section, its file and the number of its outermost heading.
    private readonly List<int> fileOf = [];
    private readonly List<int> outerOf = [];

    // For each place, its document.
    private int[] documentAt = [];

    // Of sections, save for Titles, of documents.
    public Dictionary<string, Posting> Text { get; } = new(StringComparer.Ordinal);

    public Dictionary<string, Posting> Outer { get; } = new(StringComparer.Ordinal);

    public Dictionary<string, Posting> Titles { get; } = new(StringComparer.Ordinal);

    // For each place, its number of tokens.
    public int[] Lengths { get; private set; } = [];

    public long Length { get; private set; }

    // A number and a count, and any more of the same. Most tokens of a text full of distinct words have
    // one pair with a count of 1, which needs no list.
    internal readonly record struct Posting(int At, List<int>? Pairs);

    public static BundleIndex Build(Bundle bundle)
    {
        var index = new BundleIndex();
        // Outermost headings and titles are numbered, so that comparing two costs nothing.
        var names = new Dictionary<string, int>(StringComparer.Ordinal);
        int NumberOf(string name)
        {
            if (!names.TryGetValue(name, out var number))
            {
                names.Add(name, number = names.Count);
            }

            return number;
        }

        var fileNumbers = new Dictionary<IReadOnlyList<Section>, int>(ReferenceEqualityComparer.Instance);
        // For each section, the tokens of its outermost heading and of the rest.
        var sizes = new List<(int Outermost, int Others)>();
        var places = new List<int>();
        var counts = new Dictionary<string, int>(StringComparer.Ordinal);

        foreach (var document in bundle.Documents)
        {
            if (!fileNumbers.TryGetValue(document.Sections, out var file))
            {
                fileNumbers.Add(document.Sections, file = index.files.Count);
                index.files.Add((sizes.Count, []));
                foreach (var section in document.Sections)
                {
                    var outermost = section.HeadingPath.Count > 0 ? section.HeadingPath[0] : "";
                    var heading = Words.Tokenize(outermost);
                    var rest = section.HeadingPath.Skip(1).Append(section.Text).SelectMany(Words.Tokenize).ToList();
                    Post(index.Outer, counts, sizes.Count, heading);
                    Post(index.Text, counts, sizes.Count, rest);
                    index.fileOf.Add(file);
                    index.outerOf.Add(NumberOf(outermost));
                    sizes.Add((heading.Count, rest.Count));
                }
            }

            // Every section holds the title. It is read once, however many sections there are.
            var title = Words.Tokenize(document.Title);
            Post(index.Titles, counts, index.documents.Count, title);
            var number = NumberOf(document.Title);
            var (first, users) = index.files[file];
            users.Add(index.documents.Count);
            index.documents.Add((document.DocumentId, places.Count, document.Sections.Count, number, file));
            for (var section = 0; section < document.Sections.Count; section++)
            {
                var (heading, others) = sizes[first + section];
                // The outermost heading is often the title again, and then it does not count twice.
                var tokens = title.Count + others + (index.outerOf[first + section] == number ? 0 : heading);
                places.Add(tokens);
                index.Length += tokens;
            }
        }

        index.documentAt = new int[places.Count];
        for (var at = 0; at < index.documents.Count; at++)
        {
            Array.Fill(index.documentAt, at, index.documents[at].First, index.documents[at].Sections);
        }

        index.Lengths = [.. places];
        return index;
    }

    private static void Post(Dictionary<string, Posting> into, Dictionary<string, int> counts, int at, List<string> tokens)
    {
        counts.Clear();
        foreach (var token in tokens)
        {
            CollectionsMarshal.GetValueRefOrAddDefault(counts, token, out _)++;
        }

        foreach (var (token, count) in counts)
        {
            ref var held = ref CollectionsMarshal.GetValueRefOrAddDefault(into, token, out var exists);
            if (!exists)
            {
                held = new Posting(at, count == 1 ? null : [at, count]);
            }
            else if (held.Pairs is null)
            {
                held = new Posting(held.At, [held.At, 1, at, count]);
            }
            else
            {
                held.Pairs.Add(at);
                held.Pairs.Add(count);
            }
        }
    }

    public (string DocumentId, int First) Document(int place)
    {
        var document = documents[documentAt[place]];
        return (document.DocumentId, document.First);
    }

    private static ReadOnlySpan<int> Pairs(Dictionary<string, Posting> postings, string token) =>
        !postings.TryGetValue(token, out var held) ? []
        : held.Pairs is null ? new[] { held.At, 1 }
        : CollectionsMarshal.AsSpan(held.Pairs);

    // Calls `add` for the places that hold a token, more than once for a place that holds it twice over.
    public void Holding(string token, Action<int, int> add)
    {
        var titled = Pairs(Titles, token);
        for (var at = 0; at < titled.Length; at += 2)
        {
            var document = documents[titled[at]];
            for (var place = document.First; place < document.First + document.Sections; place++)
            {
                add(place, titled[at + 1]);
            }
        }

        Add(Pairs(Text, token), false, add);
        Add(Pairs(Outer, token), true, add);
    }

    private void Add(ReadOnlySpan<int> postings, bool outermost, Action<int, int> add)
    {
        for (var at = 0; at < postings.Length; at += 2)
        {
            var section = postings[at];
            var (first, users) = files[fileOf[section]];
            foreach (var user in users)
            {
                var document = documents[user];
                if (!outermost || document.Title != outerOf[section])
                {
                    add(document.First + section - first, postings[at + 1]);
                }
            }
        }
    }
}
