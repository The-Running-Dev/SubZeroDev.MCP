using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace SubZeroDev.MCP.Contracts.Tests;

// RFC 8785 and the contract digest, written apart from the TypeScript so that the vectors are read
// twice. It moves to the Contracts library when that exists.
internal static class CanonicalJson
{
    public static string Write(JsonElement value)
    {
        var text = new StringBuilder();
        Write(text, value);
        return text.ToString();
    }

    public static string Digest(JsonElement tools)
    {
        var sorted = tools.EnumerateArray()
            .OrderBy(tool => tool.GetProperty("name").GetString(), StringComparer.Ordinal)
            .Select(tool => new
            {
                name = tool.GetProperty("name"),
                title = tool.GetProperty("title"),
                description = tool.GetProperty("description"),
                inputSchema = tool.GetProperty("inputSchema"),
                outputSchema = tool.GetProperty("outputSchema"),
                effect = tool.GetProperty("effect"),
                untrusted = tool.GetProperty("output").GetProperty("untrusted"),
            });
        var canonical = Write(JsonSerializer.SerializeToElement(sorted));
        var hash = SHA256.HashData(Encoding.UTF8.GetBytes(canonical));
        return "sha256:" + Convert.ToHexStringLower(hash);
    }

    private static void Write(StringBuilder text, JsonElement value)
    {
        switch (value.ValueKind)
        {
            case JsonValueKind.Object:
                text.Append('{');
                var separator = "";
                string? previous = null;
                foreach (var member in value.EnumerateObject().OrderBy(m => m.Name, StringComparer.Ordinal))
                {
                    if (member.Name == previous)
                    {
                        throw new ArgumentException("RFC 8785 has no form for a repeated name.", nameof(value));
                    }

                    previous = member.Name;
                    text.Append(separator);
                    separator = ",";
                    WriteString(text, member.Name);
                    text.Append(':');
                    Write(text, member.Value);
                }

                text.Append('}');
                break;
            case JsonValueKind.Array:
                text.Append('[');
                var comma = "";
                foreach (var item in value.EnumerateArray())
                {
                    text.Append(comma);
                    comma = ",";
                    Write(text, item);
                }

                text.Append(']');
                break;
            case JsonValueKind.String:
                WriteString(text, value.GetString()!);
                break;
            case JsonValueKind.Number:
                text.Append(Number(value.GetDouble()));
                break;
            default:
                text.Append(value.GetRawText());
                break;
        }
    }

    private static void WriteString(StringBuilder text, string value)
    {
        text.Append('"');
        foreach (var unit in value)
        {
            text.Append(unit switch
            {
                '"' => "\\\"",
                '\\' => @"\\",
                '\b' => @"\b",
                '\t' => @"\t",
                '\n' => @"\n",
                '\f' => @"\f",
                '\r' => @"\r",
                < ' ' => $"\\u{(int)unit:x4}",
                _ => unit.ToString(),
            });
        }

        text.Append('"');
    }

    // ECMAScript Number::toString, laid out from the shortest round-trip digits that .NET gives.
    private static string Number(double value)
    {
        if (!double.IsFinite(value))
        {
            throw new ArgumentOutOfRangeException(nameof(value), "RFC 8785 has no form for it.");
        }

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
