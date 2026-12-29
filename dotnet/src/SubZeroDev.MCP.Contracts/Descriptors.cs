using System.Text.Json;
using System.Text.Json.Serialization;

namespace SubZeroDev.MCP.Contracts;

/// <summary>Whether a tool only reads.</summary>
[JsonConverter(typeof(EffectConverter))]
public enum Effect
{
    /// <summary>The tool changes nothing.</summary>
    Read,

    /// <summary>The tool changes something.</summary>
    Write,
}

/// <summary>A provider's declaration of its tools. None of its members can be null.</summary>
public sealed record ProviderDescriptor
{
    /// <summary>The contract version, <c>1.0</c>.</summary>
    public required string ContractVersion { get; init => field = value ?? throw new ArgumentNullException(nameof(ContractVersion)); }

    /// <summary>Who provides the tools.</summary>
    public required ProviderInfo Provider { get; init => field = value ?? throw new ArgumentNullException(nameof(Provider)); }

    /// <summary>The tools.</summary>
    public required IReadOnlyList<ToolDescriptor> Tools
    {
        get;
        init => field = value is not null && value.All(tool => tool is not null)
            ? value
            : throw new ArgumentNullException(nameof(Tools));
    }
}

/// <summary>Who provides a set of tools.</summary>
public sealed record ProviderInfo
{
    /// <summary>The provider's identifier.</summary>
    public required string Id { get; init => field = value ?? throw new ArgumentNullException(nameof(Id)); }

    /// <summary>The provider's name for people.</summary>
    public required string Title { get; init => field = value ?? throw new ArgumentNullException(nameof(Title)); }
}

/// <summary>One declared tool.</summary>
public sealed record ToolDescriptor
{
    /// <summary>The tool's name.</summary>
    public required string Name { get; init => field = value ?? throw new ArgumentNullException(nameof(Name)); }

    /// <summary>The tool's name for people.</summary>
    public required string Title { get; init => field = value ?? throw new ArgumentNullException(nameof(Title)); }

    /// <summary>What the tool does.</summary>
    public required string Description { get; init => field = value ?? throw new ArgumentNullException(nameof(Description)); }

    /// <summary>The schema of the arguments. <see cref="SchemaProfile"/> checks it.</summary>
    public required JsonElement InputSchema { get; init; }

    /// <summary>The schema of the structured result.</summary>
    public required JsonElement OutputSchema { get; init; }

    /// <summary>Whether the tool only reads.</summary>
    public required Effect Effect { get; init; }

    /// <summary>The permission a caller needs.</summary>
    public required string Permission { get; init => field = value ?? throw new ArgumentNullException(nameof(Permission)); }

    /// <summary>What is known about the results.</summary>
    public required ToolOutput Output { get; init => field = value ?? throw new ArgumentNullException(nameof(Output)); }

    /// <summary>The bounds of one call.</summary>
    public required ToolLimits Limits { get; init => field = value ?? throw new ArgumentNullException(nameof(Limits)); }

    /// <summary>The fields a client can see, which are those that enter the contract digest.</summary>
    /// <returns>The visible fields.</returns>
    public VisibleTool ToVisibleTool() => new()
    {
        Name = Name,
        Title = Title,
        Description = Description,
        InputSchema = InputSchema,
        OutputSchema = OutputSchema,
        Effect = Effect,
        Untrusted = Output.Untrusted,
    };
}

/// <summary>What is known about a tool's results.</summary>
public sealed record ToolOutput
{
    /// <summary>Whether results carry third-party text.</summary>
    public required bool Untrusted { get; init; }
}

/// <summary>The bounds of one call.</summary>
public sealed record ToolLimits
{
    /// <summary>How long a call may take, in milliseconds.</summary>
    [JsonConverter(typeof(IntegerConverter))]
    public required long TimeoutMs { get; init; }

    /// <summary>The most UTF-8 bytes the canonical form of a structured result may have.</summary>
    [JsonConverter(typeof(IntegerConverter))]
    public required long MaxResultBytes { get; init; }
}

/// <summary>What a client can see of a tool.</summary>
public sealed record VisibleTool
{
    /// <summary>The tool's name.</summary>
    public required string Name { get; init => field = value ?? throw new ArgumentNullException(nameof(Name)); }

    /// <summary>The tool's name for people.</summary>
    public required string Title { get; init => field = value ?? throw new ArgumentNullException(nameof(Title)); }

    /// <summary>What the tool does.</summary>
    public required string Description { get; init => field = value ?? throw new ArgumentNullException(nameof(Description)); }

    /// <summary>The schema of the arguments.</summary>
    public required JsonElement InputSchema { get; init; }

    /// <summary>The schema of the structured result.</summary>
    public required JsonElement OutputSchema { get; init; }

    /// <summary>Whether the tool only reads.</summary>
    public required Effect Effect { get; init; }

    /// <summary>Whether results carry third-party text.</summary>
    public required bool Untrusted { get; init; }
}
