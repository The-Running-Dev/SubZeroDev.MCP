using System.Text.Json;
using System.Text.Json.Serialization;

namespace SubZeroDev.MCP.Contracts;

// JsonStringEnumConverter would also take numbers and combined names, which the schema refuses.
internal sealed class EffectConverter : JsonConverter<Effect>
{
    public override Effect Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        if (reader.TokenType == JsonTokenType.String)
        {
            if (reader.ValueTextEquals("read"))
            {
                return Effect.Read;
            }

            if (reader.ValueTextEquals("write"))
            {
                return Effect.Write;
            }
        }

        throw new JsonException("An effect is \"read\" or \"write\".");
    }

    public override void Write(Utf8JsonWriter writer, Effect value, JsonSerializerOptions options) =>
        writer.WriteStringValue(ContractDigest.Name(value));
}

// JSON Schema reads 1000.0 and 1e3 as integers; long does not parse them.
internal sealed class IntegerConverter : JsonConverter<long>
{
    public override long Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        if (reader.TokenType == JsonTokenType.Number)
        {
            if (reader.TryGetInt64(out var whole))
            {
                return whole;
            }

            if (reader.TryGetDouble(out var number) && double.IsInteger(number) && Math.Abs(number) <= 9007199254740991)
            {
                return (long)number;
            }
        }

        throw new JsonException("An integer was expected.");
    }

    public override void Write(Utf8JsonWriter writer, long value, JsonSerializerOptions options) =>
        writer.WriteNumberValue(value);
}
