using System.Globalization;
using System.Text;

namespace SubZeroDev.MCP.Content;

// Tokens, as contract/spec/search.md writes them. This walks code points by hand: .NET regular
// expressions work on UTF-16 units and know no Script_Extensions.
internal static class Words
{
    // A longer run is split.
    public const int LongestToken = 256;

    // NFKC sorts a run of combining marks in quadratic time. No language writes this many together.
    private const int MostMarks = 30;

    // Scripts written without spaces between words: each character is its own token.
    private static bool IsSpaceless(Rune rune) => UnicodeTables.Holds(UnicodeTables.Spaceless, rune.Value) && !IsCombining(rune);

    private static bool IsCombining(Rune rune) => Rune.GetUnicodeCategory(rune) is
        UnicodeCategory.NonSpacingMark or UnicodeCategory.SpacingCombiningMark or UnicodeCategory.EnclosingMark;

    private static bool IsWord(Rune rune) => Rune.IsLetter(rune) || Rune.IsNumber(rune) || IsCombining(rune);

    // The marks that NFKC reorders, among them the two halfwidth kana marks.
    private static bool IsMark(Rune rune) => IsCombining(rune) || rune.Value is 0xFF9E or 0xFF9F;

    // As written, a symbol can stand for letters: NFKC makes a unit sign into them.
    private static bool IsWritten(Rune rune) =>
        IsWord(rune) || Rune.GetUnicodeCategory(rune) == UnicodeCategory.OtherSymbol || rune.Value is 0x20A8 or 0xFDFC;

    /// <summary>The rune at an index, and the number of units it takes. A lone surrogate reads as U+FFFD.</summary>
    private static Rune At(string text, int index, out int units)
    {
        Rune.DecodeFromUtf16(text.AsSpan(index), out var rune, out units);
        return rune;
    }

    public static List<string> Tokenize(string text)
    {
        var normal = Normalize(text);
        var tokens = new List<string>();
        var start = -1;
        var count = 0;
        for (var index = 0; index < normal.Length;)
        {
            var rune = At(normal, index, out var units);
            var word = IsWord(rune);
            var alone = word && IsSpaceless(rune);
            if (word && !alone)
            {
                start = start < 0 ? index : start;
                index += units;
                if (++count == LongestToken)
                {
                    tokens.Add(normal[start..index]);
                    (start, count) = (-1, 0);
                }

                continue;
            }

            if (start >= 0)
            {
                tokens.Add(normal[start..index]);
                (start, count) = (-1, 0);
            }

            if (alone)
            {
                tokens.Add(normal.Substring(index, units));
            }

            index += units;
        }

        if (start >= 0)
        {
            tokens.Add(normal[start..]);
        }

        return tokens;
    }

    // The words of the text as written, each with its place, up to `end`.
    public static IEnumerable<(int Index, string Word)> Written(string text, int end)
    {
        for (var index = 0; index < end;)
        {
            var start = index;
            var rune = At(text, index, out var units);
            index += units;
            if (IsSpaceless(rune))
            {
                // A kana keeps the marks written after it, which NFKC composes with it.
                for (var marks = 0; marks < MostMarks && index < end; marks++)
                {
                    var next = At(text, index, out var size);
                    if (!IsMark(next))
                    {
                        break;
                    }

                    index += size;
                }
            }
            else if (IsWritten(rune))
            {
                for (var count = 1; count < LongestToken && index < end; count++)
                {
                    var next = At(text, index, out var size);
                    if (!IsWritten(next) || IsSpaceless(next))
                    {
                        break;
                    }

                    index += size;
                }
            }
            else
            {
                continue;
            }

            yield return (start, text[start..index]);
        }
    }

    private static string CutMarks(string text)
    {
        var kept = new StringBuilder(text.Length);
        var count = 0;
        for (var index = 0; index < text.Length;)
        {
            var rune = At(text, index, out var units);
            count = IsMark(rune) ? count + 1 : 0;
            if (count <= MostMarks)
            {
                // .NET will not normalize the noncharacter U+FFFE or an unpaired surrogate. Each ends a
                // word, and a space does too.
                if (rune.Value == 0xFFFE || (units == 1 && char.IsSurrogate(text[index])))
                {
                    kept.Append(' ');
                }
                else
                {
                    kept.Append(text, index, units);
                }
            }

            index += units;
        }

        return kept.ToString();
    }

    private static string Normalize(string text) => Lower(CutMarks(text).Normalize(NormalizationForm.FormKC));

    // ECMAScript lowers with the full mappings, which .NET does not: a capital I with a dot keeps the
    // dot as a mark, and a capital sigma that ends a word takes its final form.
    private static string Lower(string text)
    {
        if (text.AsSpan().IndexOfAny('\u0130', '\u03A3') < 0)
        {
            return text.ToLowerInvariant();
        }

        var mapped = new StringBuilder(text.Length);
        for (var index = 0; index < text.Length; index++)
        {
            _ = text[index] switch
            {
                '\u0130' => mapped.Append("i\u0307"),
                '\u03A3' => mapped.Append(EndsWord(text, index) ? '\u03C2' : '\u03C3'),
                var unit => mapped.Append(unit),
            };
        }

        return mapped.ToString().ToLowerInvariant();
    }

    // Unicode's Final_Sigma: a cased letter before, and none after, looking past what case ignores.
    private static bool EndsWord(string text, int sigma) => Cased(text, sigma, -1) && !Cased(text, sigma, 1);

    private static bool Cased(string text, int from, int step)
    {
        for (var index = from + step; index >= 0 && index < text.Length; index += step)
        {
            if (char.IsSurrogate(text[index]))
            {
                var high = step < 0 ? index - 1 : index;
                if (high < 0 || high + 1 >= text.Length || !char.IsSurrogatePair(text, high))
                {
                    return false;
                }

                var pair = char.ConvertToUtf32(text, high);
                index = step < 0 ? high : high + 1;
                if (!UnicodeTables.Holds(UnicodeTables.CaseIgnorable, pair))
                {
                    return UnicodeTables.Holds(UnicodeTables.Cased, pair);
                }
            }
            else if (!UnicodeTables.Holds(UnicodeTables.CaseIgnorable, text[index]))
            {
                return UnicodeTables.Holds(UnicodeTables.Cased, text[index]);
            }
        }

        return false;
    }
}
