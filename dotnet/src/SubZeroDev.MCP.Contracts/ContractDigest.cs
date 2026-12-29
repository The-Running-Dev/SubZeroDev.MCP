using System.Security.Cryptography;
using System.Text;

namespace SubZeroDev.MCP.Contracts;

/// <summary>The contract digest of contract/spec/digest.md.</summary>
public static class ContractDigest
{
    /// <summary>The text that is hashed: the seven visible fields of each tool, sorted by name.</summary>
    /// <param name="tools">The tools one caller sees on one endpoint.</param>
    /// <returns>The canonical text.</returns>
    /// <exception cref="ArgumentException">
    /// Two tools share a name, or a field has no RFC 8785 form.
    /// </exception>
    public static string CanonicalToolSet(IEnumerable<VisibleTool> tools)
    {
        ArgumentNullException.ThrowIfNull(tools);
        var sorted = tools
            .Select(tool => tool ?? throw new ArgumentException("A tool is null.", nameof(tools)))
            .OrderBy(tool => tool.Name, StringComparer.Ordinal);

        var text = new StringBuilder("[");
        string? previous = null;
        foreach (var tool in sorted)
        {
            if (tool.Name == previous)
            {
                throw new ArgumentException("Two tools share a name.", nameof(tools));
            }

            if (previous is not null)
            {
                text.Append(',');
            }

            previous = tool.Name;

            // The member names are written in canonical order.
            text.Append("{\"description\":");
            CanonicalJson.WriteString(text, tool.Description);
            text.Append(",\"effect\":");
            CanonicalJson.WriteString(text, Name(tool.Effect));
            text.Append(",\"inputSchema\":");
            CanonicalJson.Write(text, tool.InputSchema);
            text.Append(",\"name\":");
            CanonicalJson.WriteString(text, tool.Name);
            text.Append(",\"outputSchema\":");
            CanonicalJson.Write(text, tool.OutputSchema);
            text.Append(",\"title\":");
            CanonicalJson.WriteString(text, tool.Title);
            text.Append(",\"untrusted\":").Append(tool.Untrusted ? "true" : "false").Append('}');
        }

        return text.Append(']').ToString();
    }

    /// <summary>The digest of a set of tools.</summary>
    /// <param name="tools">The tools one caller sees on one endpoint.</param>
    /// <returns><c>sha256:</c> followed by 64 lowercase hex digits.</returns>
    /// <exception cref="ArgumentException">
    /// Two tools share a name, or a field has no RFC 8785 form.
    /// </exception>
    public static string Compute(IEnumerable<VisibleTool> tools)
    {
        var hash = SHA256.HashData(Encoding.UTF8.GetBytes(CanonicalToolSet(tools)));
        return "sha256:" + Convert.ToHexStringLower(hash);
    }

    internal static string Name(Effect effect) => effect switch
    {
        Effect.Read => "read",
        Effect.Write => "write",
        _ => throw new ArgumentException("Unknown effect.", nameof(effect)),
    };
}
