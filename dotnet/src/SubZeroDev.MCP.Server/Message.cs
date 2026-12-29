using System.Buffers;
using System.Buffers.Text;
using System.Text.Json;
using System.Text.Unicode;

namespace SubZeroDev.MCP.Server;

// A message as it was received, and the copy of it that the SDK is given. What a call names and its
// arguments are read here and never from what the SDK bound, so that names are matched with their case
// and validation sees what the caller sent. The copy holds only what the SDK can bind: no arguments, one
// member of each name, no lone surrogate and nothing deeply nested. A uri that cannot be read is null,
// and a cursor is kept as it was sent: neither is acted on as the text that replaced it.
internal sealed record Message(
    JsonElement ForSdk,
    string Method,
    string Name,
    string? Uri,
    JsonElement? Cursor,
    JsonElement Arguments,
    bool Invalid)
{
    private const int ReadDepth = 1000;

    private const int CopiedDepth = 32;

    // One JSON value of strict UTF-8, or null.
    public static Message? Read(ReadOnlyMemory<byte> bytes)
    {
        if (!Utf8.IsValid(bytes.Span))
        {
            return null;
        }

        JsonElement raw;
        JsonElement paired;
        try
        {
            raw = Parse(bytes);
            paired = Parse(Paired(bytes.Span));
        }
        catch (JsonException)
        {
            return null;
        }

        if (raw.ValueKind != JsonValueKind.Object)
        {
            return new Message(paired, "", "", "", null, Pipeline.NoArguments, false);
        }

        var method = Text(paired, "method");
        var name = "";
        string? uri = "";
        JsonElement? cursor = null;
        var arguments = Pipeline.NoArguments;
        var asks = paired.TryGetProperty("method", out _);

        // A request is told apart by its id, so one that cannot be read is not taken.
        var invalid = asks && Find(paired, raw, "id") is { } id && Unreadable(id.Raw);
        if (Find(paired, raw, "params") is { } found)
        {
            if (found.Paired.ValueKind != JsonValueKind.Object)
            {
                invalid |= asks;
            }
            else
            {
                invalid |= asks
                    && found.Paired.TryGetProperty("_meta", out var meta)
                    && meta.ValueKind != JsonValueKind.Object;
                name = Text(found.Paired, "name");
                if (Find(found.Paired, found.Raw, "uri") is { } document)
                {
                    uri = Unreadable(document.Raw) ? null : Text(found.Paired, "uri");
                }

                cursor = Find(found.Paired, found.Raw, "cursor")?.Raw;
                arguments = Find(found.Paired, found.Raw, "arguments")?.Raw ?? Pipeline.NoArguments;
            }
        }

        var held = new ArrayBufferWriter<byte>();
        using (var writer = new Utf8JsonWriter(held))
        {
            Envelope(writer, paired, method, name, uri);
        }

        return new Message(Parse(held.WrittenMemory), method, name, uri, cursor, arguments, invalid);
    }

    // Whether a value is a string with a surrogate that has no partner.
    public static bool Unreadable(JsonElement value)
    {
        if (value.ValueKind != JsonValueKind.String)
        {
            return false;
        }

        try
        {
            _ = value.GetString();
            return false;
        }
        catch (InvalidOperationException)
        {
            return true;
        }
    }

    private static JsonElement Parse(ReadOnlyMemory<byte> bytes)
    {
        using var document = JsonDocument.Parse(bytes, new JsonDocumentOptions { MaxDepth = ReadDepth });
        return document.RootElement.Clone();
    }

    private static string Text(JsonElement holder, string name) =>
        holder.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString()! : "";

    // The last member of a name, in the copy and as received. Both hold their members in the same order,
    // and a name as received may not be readable.
    private static (JsonElement Paired, JsonElement Raw)? Find(JsonElement paired, JsonElement raw, string name)
    {
        var at = -1;
        var index = 0;
        JsonElement value = default;
        foreach (var member in paired.EnumerateObject())
        {
            if (member.NameEquals(name))
            {
                at = index;
                value = member.Value;
            }

            index++;
        }

        return at < 0 ? null : (value, raw.EnumerateObject().ElementAt(at).Value);
    }

    // Every surrogate escape that has no partner becomes U+FFFD. The bytes are valid JSON.
    private static byte[] Paired(ReadOnlySpan<byte> json)
    {
        var copy = json.ToArray();
        for (var i = 0; i < copy.Length - 1; i++)
        {
            if (copy[i] != '\\')
            {
                continue;
            }

            if (copy[i + 1] != 'u')
            {
                i++;
                continue;
            }

            var unit = Unit(copy, i);
            if (unit is >= 0xD800 and <= 0xDBFF
                && i + 11 < copy.Length && copy[i + 6] == '\\' && copy[i + 7] == 'u'
                && Unit(copy, i + 6) is >= 0xDC00 and <= 0xDFFF)
            {
                i += 11;
                continue;
            }

            if (unit is >= 0xD800 and <= 0xDFFF)
            {
                "FFFD"u8.CopyTo(copy.AsSpan(i + 2));
            }

            i += 5;
        }

        return copy;
    }

    private static uint Unit(byte[] json, int escape) =>
        Utf8Parser.TryParse(json.AsSpan(escape + 2, 4), out uint unit, out _, 'x') ? unit : 0;

    private static Dictionary<string, JsonElement> Members(JsonElement holder)
    {
        var members = new Dictionary<string, JsonElement>(StringComparer.Ordinal);
        foreach (var member in holder.EnumerateObject())
        {
            members[member.Name] = member.Value;
        }

        return members;
    }

    private static void Envelope(Utf8JsonWriter writer, JsonElement message, string method, string name, string? uri)
    {
        writer.WriteStartObject();
        foreach (var (key, value) in Members(message))
        {
            if (key is not ("jsonrpc" or "id" or "method" or "params" or "result" or "error"))
            {
                continue;
            }

            writer.WritePropertyName(key);
            if (key == "params"
                && value.ValueKind == JsonValueKind.Object
                && method is "tools/call" or "tools/list" or "resources/read" or "resources/list"
                    or "resources/templates/list")
            {
                writer.WriteStartObject();
                if (method == "tools/call")
                {
                    writer.WriteString("name", name);
                }
                else if (method == "resources/read")
                {
                    writer.WriteString("uri", uri ?? "");
                }

                if (value.TryGetProperty("_meta", out var meta))
                {
                    writer.WritePropertyName("_meta");
                    Copy(writer, meta, 0);
                }

                writer.WriteEndObject();
            }
            else
            {
                Copy(writer, value, 0);
            }
        }

        writer.WriteEndObject();
    }

    private static void Copy(Utf8JsonWriter writer, JsonElement value, int depth)
    {
        if (depth > CopiedDepth)
        {
            writer.WriteNullValue();
        }
        else if (value.ValueKind == JsonValueKind.Object)
        {
            writer.WriteStartObject();
            foreach (var (key, member) in Members(value))
            {
                writer.WritePropertyName(key);
                Copy(writer, member, depth + 1);
            }

            writer.WriteEndObject();
        }
        else if (value.ValueKind == JsonValueKind.Array)
        {
            writer.WriteStartArray();
            foreach (var item in value.EnumerateArray())
            {
                Copy(writer, item, depth + 1);
            }

            writer.WriteEndArray();
        }
        else
        {
            value.WriteTo(writer);
        }
    }
}
