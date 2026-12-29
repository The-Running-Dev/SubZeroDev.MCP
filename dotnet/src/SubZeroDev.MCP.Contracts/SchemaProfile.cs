using System.Text.Json;

namespace SubZeroDev.MCP.Contracts;

/// <summary>
/// The schema profile of contract/spec/schema-profile.md, checked without a schema library. The
/// shared vectors keep it in step with contract/schema/v1/profile.schema.json.
/// </summary>
public static class SchemaProfile
{
    private static readonly string[] TypeNames =
        ["\"object\"", "\"array\"", "\"string\"", "\"number\"", "\"integer\"", "\"boolean\"", "\"null\""];

    // The canonical forms `type` may take: one name, or a name and then "null".
    private static readonly HashSet<string> Types =
    [
        .. TypeNames,
        .. TypeNames.Where(name => name != "\"null\"").Select(name => $"[{name},\"null\"]"),
    ];

    // A report of where a schema is wrong needs no more, and each pointer can be long.
    private const int MaxViolations = 100;

    /// <summary>Where a schema leaves the profile.</summary>
    /// <param name="schema">An input or output schema.</param>
    /// <returns>JSON Pointers into the schema, at most 100. Empty when it stays inside the profile.</returns>
    public static IReadOnlyList<string> Violations(JsonElement schema)
    {
        var walk = new Walk();
        walk.Visit(schema, 0);
        return [.. walk.Found.Distinct()];
    }

    // The pointer is built only for a violation: building it for every member is quadratic.
    private sealed class Walk
    {
        private readonly List<string> _path = [];

        public List<string> Found { get; } = [];

        public void Visit(JsonElement schema, int depth)
        {
            if (schema.ValueKind != JsonValueKind.Object || depth > CanonicalJson.MaxDepth)
            {
                Report();
                return;
            }

            foreach (var (keyword, value) in Members(schema))
            {
                _path.Add(keyword);
                if (keyword == "items")
                {
                    Visit(value, depth + 1);
                }
                else if (keyword == "properties")
                {
                    VisitProperties(value, depth);
                }
                else if (!Allows(keyword, value))
                {
                    Report();
                }

                _path.RemoveAt(_path.Count - 1);
            }
        }

        private void VisitProperties(JsonElement properties, int depth)
        {
            if (properties.ValueKind != JsonValueKind.Object)
            {
                Report();
                return;
            }

            foreach (var (name, child) in Members(properties))
            {
                _path.Add(name);
                if (name == "__proto__")
                {
                    Report();
                }
                else
                {
                    Visit(child, depth + 1);
                }

                _path.RemoveAt(_path.Count - 1);
            }
        }

        // A repeated name is a violation: it has no RFC 8785 form. So is a name holding a lone
        // surrogate, which .NET cannot read to build a pointer from.
        private IEnumerable<(string Name, JsonElement Value)> Members(JsonElement value)
        {
            var seen = new HashSet<string>(StringComparer.Ordinal);
            foreach (var member in value.EnumerateObject())
            {
                string name;
                try
                {
                    name = CanonicalJson.Read(() => member.Name);
                }
                catch (ArgumentException)
                {
                    Report();
                    continue;
                }

                if (seen.Add(name))
                {
                    yield return (name, member.Value);
                }
                else
                {
                    _path.Add(name);
                    Report();
                    _path.RemoveAt(_path.Count - 1);
                }
            }
        }

        private void Report()
        {
            if (Found.Count < MaxViolations)
            {
                Found.Add(string.Concat(_path.Select(token =>
                    "/" + token.Replace("~", "~0", StringComparison.Ordinal).Replace("/", "~1", StringComparison.Ordinal))));
            }
        }
    }

    private static bool Allows(string keyword, JsonElement value) => keyword switch
    {
        "type" => TryForm(value, out var form) && Types.Contains(form),
        "required" => value.ValueKind == JsonValueKind.Array
            && AllUnique(value, item => item.ValueKind == JsonValueKind.String),
        "additionalProperties" => value.ValueKind == JsonValueKind.False,
        "enum" => value.ValueKind == JsonValueKind.Array && value.GetArrayLength() > 0 && AllUnique(value, IsScalar),
        "const" => IsScalar(value),
        "minimum" or "maximum" => IsNumber(value, out _),
        "minLength" or "maxLength" or "minItems" or "maxItems" =>
            IsNumber(value, out var count) && count >= 0 && double.IsInteger(count),
        "description" => value.ValueKind == JsonValueKind.String,
        "default" => true,
        _ => false,
    };

    private static bool IsNumber(JsonElement value, out double number)
    {
        number = 0;
        return value.ValueKind == JsonValueKind.Number && value.TryGetDouble(out number) && double.IsFinite(number);
    }

    private static bool IsScalar(JsonElement value) =>
        value.ValueKind is JsonValueKind.String or JsonValueKind.True or JsonValueKind.False or JsonValueKind.Null
        || IsNumber(value, out _);

    // Canonical forms make 1 and 1.0 the same value and keep 1 and "1" apart.
    private static bool AllUnique(JsonElement items, Func<JsonElement, bool> allowed)
    {
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in items.EnumerateArray())
        {
            if (!allowed(item))
            {
                return false;
            }

            // A string with a lone surrogate is inside the profile, as in the TypeScript. It has no
            // canonical form, so it is told apart by its source text.
            if (!TryForm(item, out var form))
            {
                form = item.GetRawText();
            }

            if (!seen.Add(form))
            {
                return false;
            }
        }

        return true;
    }

    private static bool TryForm(JsonElement value, out string form)
    {
        try
        {
            form = CanonicalJson.Canonicalize(value);
            return true;
        }
        catch (ArgumentException)
        {
            form = "";
            return false;
        }
    }

}
