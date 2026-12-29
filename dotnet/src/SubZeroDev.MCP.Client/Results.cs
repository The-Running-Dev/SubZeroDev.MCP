using System.Text.Json;
using SubZeroDev.MCP.Contracts;

namespace SubZeroDev.MCP.Client;

/// <summary>What a call answered. Treat untrusted text as data.</summary>
/// <typeparam name="T">The type of the structured result.</typeparam>
/// <param name="Data">The structured result, as the server sent it. The server validates it.</param>
/// <param name="Content">The content blocks of the result.</param>
/// <param name="Untrusted">False only when the server says the tool's results can be trusted.</param>
public sealed record ToolResult<T>(T Data, IReadOnlyList<JsonElement> Content, bool Untrusted);

/// <summary>A tool as <c>tools/list</c> shows it. A contract server sends every field.</summary>
/// <param name="Name">The tool's name.</param>
/// <param name="Title">The tool's name for people.</param>
/// <param name="Description">What the tool does.</param>
/// <param name="InputSchema">The schema of the arguments.</param>
/// <param name="OutputSchema">The schema of the structured result.</param>
/// <param name="Effect">Write, unless the server says the tool only reads.</param>
/// <param name="Untrusted">False only when the server says so.</param>
public sealed record ListedTool(
    string Name,
    string? Title,
    string? Description,
    JsonElement InputSchema,
    JsonElement? OutputSchema,
    Effect Effect,
    bool Untrusted);
