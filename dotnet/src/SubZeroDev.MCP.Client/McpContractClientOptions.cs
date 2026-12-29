namespace SubZeroDev.MCP.Client;

/// <summary>How to reach one server, and the limits of every call to it.</summary>
public sealed class McpContractClientOptions
{
    /// <summary>The Streamable HTTP endpoint.</summary>
    public required Uri Url { get; init; }

    /// <summary>Answers the bearer token before each request. Server side only.</summary>
    public Func<CancellationToken, ValueTask<string>>? Token { get; init; }

    /// <summary>The name the client gives the server.</summary>
    public string Name { get; init; } = "mcp-client";

    /// <summary>The version the client gives the server.</summary>
    public string Version { get; init; } = "0.0.0";

    /// <summary>
    /// <c>auto</c>, the default, probes for the newest. A dated version is used or the connect fails.
    /// </summary>
    public string ProtocolVersion { get; init; } = "auto";

    /// <summary>The longest a connect or a call may take.</summary>
    public TimeSpan Timeout { get; init; } = TimeSpan.FromSeconds(30);

    /// <summary>The largest result accepted, in UTF-8 bytes of its JSON.</summary>
    public long MaxResultBytes { get; init; } = 1_048_576;

    /// <summary>Refuses the connection unless the tools this caller sees have this digest.</summary>
    public string? ExpectedContractDigest { get; init; }
}
