using System.Globalization;
using System.Text;
using System.Text.Json;

namespace SubZeroDev.MCP.Contracts;

/// <summary>RFC 8785, the JSON Canonicalization Scheme.</summary>
public static class CanonicalJson
{
    // Deeper recursion risks a stack overflow, which cannot be caught.
    internal const int MaxDepth = 1000;

    /// <summary>The canonical form of a JSON value.</summary>
    /// <param name="value">The value to write.</param>
    /// <returns>The canonical text.</returns>
    /// <exception cref="ArgumentException">
    /// The value has no RFC 8785 form: it holds a repeated member name, a lone surrogate or a number
    /// outside the range of a double, it is nested more than 1000 deep, or it is
    /// <c>default(JsonElement)</c>.
    /// </exception>
    public static string Canonicalize(JsonElement value)
    {
        var text = new StringBuilder();
        Write(text, value);
        return text.ToString();
    }

    internal static void Write(StringBuilder text, JsonElement value, int depth = 0)
    {
        if (depth > MaxDepth)
        {
            throw new ArgumentException("A value is nested too deeply.", nameof(value));
        }

        switch (value.ValueKind)
        {
            case JsonValueKind.Object:
                WriteObject(text, value, depth);
                break;
            case JsonValueKind.Array:
                text.Append('[');
                var comma = "";
                foreach (var item in value.EnumerateArray())
                {
                    text.Append(comma);
                    comma = ",";
                    Write(text, item, depth + 1);
                }

                text.Append(']');
                break;
            case JsonValueKind.String:
                WriteString(text, Read(() => value.GetString()!));
                break;
            case JsonValueKind.Number:
                if (!value.TryGetDouble(out var number) || !double.IsFinite(number))
                {
                    throw new ArgumentException("A number is outside the range of a double.", nameof(value));
                }

                text.Append(Number(number));
                break;
            case JsonValueKind.True:
                text.Append("true");
                break;
            case JsonValueKind.False:
                text.Append("false");
                break;
            case JsonValueKind.Null:
                text.Append("null");
                break;
            default:
                throw new ArgumentException("There is no JSON value.", nameof(value));
        }
    }

    internal static void WriteString(StringBuilder text, string value)
    {
        text.Append('"');
        for (var index = 0; index < value.Length; index++)
        {
            var unit = value[index];
            if (char.IsSurrogate(unit))
            {
                if (!char.IsSurrogatePair(value, index))
                {
                    throw new ArgumentException("A string holds a lone surrogate.", nameof(value));
                }

                text.Append(unit).Append(value[++index]);
                continue;
            }

            _ = unit switch
            {
                '"' => text.Append("\\\""),
                '\\' => text.Append(@"\\"),
                '\b' => text.Append(@"\b"),
                '\t' => text.Append(@"\t"),
                '\n' => text.Append(@"\n"),
                '\f' => text.Append(@"\f"),
                '\r' => text.Append(@"\r"),
                < ' ' => text.Append(CultureInfo.InvariantCulture, $"\\u{(int)unit:x4}"),
                _ => text.Append(unit),
            };
        }

        text.Append('"');
    }

    // System.Text.Json reports a lone surrogate only when the string is read.
    internal static string Read(Func<string> read)
    {
        try
        {
            return read();
        }
        catch (InvalidOperationException error) when (error is not ObjectDisposedException)
        {
            throw new ArgumentException("A string holds a lone surrogate.", error);
        }
    }

    private static void WriteObject(StringBuilder text, JsonElement value, int depth)
    {
        // Ordinal order compares UTF-16 code units, which is the order the RFC asks for.
        var members = value.EnumerateObject()
            .Select(member => (Name: Read(() => member.Name), member.Value))
            .OrderBy(member => member.Name, StringComparer.Ordinal);

        text.Append('{');
        string? previous = null;
        foreach (var (name, child) in members)
        {
            if (name == previous)
            {
                throw new ArgumentException("A member name is repeated.", nameof(value));
            }

            if (previous is not null)
            {
                text.Append(',');
            }

            previous = name;
            WriteString(text, name);
            text.Append(':');
            Write(text, child, depth + 1);
        }

        text.Append('}');
    }

    // ECMAScript Number::toString, laid out from the shortest round-trip digits that .NET gives.
    private static string Number(double value)
    {
        if (value == 0)
        {
            return "0";
        }

        var parts = Math.Abs(value).ToString("R", CultureInfo.InvariantCulture).Split('E');
        var point = parts[0].IndexOf('.', StringComparison.Ordinal);
        var whole = parts[0].Replace(".", "", StringComparison.Ordinal);
        var leadingZeros = whole.Length - whole.TrimStart('0').Length;
        var digits = whole.Trim('0');
        var exponent = parts.Length > 1 ? int.Parse(parts[1], CultureInfo.InvariantCulture) : 0;

        // The value is 0.<digits> times ten to the power of n.
        var n = (point < 0 ? whole.Length : point) - leadingZeros + exponent;
        var k = digits.Length;
        string form;
        if (k <= n && n <= 21)
        {
            form = digits + new string('0', n - k);
        }
        else if (0 < n && n <= 21)
        {
            form = digits[..n] + "." + digits[n..];
        }
        else if (-6 < n && n <= 0)
        {
            form = "0." + new string('0', -n) + digits;
        }
        else
        {
            var mantissa = k > 1 ? digits[..1] + "." + digits[1..] : digits;
            form = mantissa + "e" + (n - 1).ToString("+0;-0", CultureInfo.InvariantCulture);
        }

        return value < 0 ? "-" + form : form;
    }
}
