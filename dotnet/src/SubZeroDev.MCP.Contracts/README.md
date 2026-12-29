# SubZeroDev.MCP.Contracts

Types and rules of the SubZeroDev MCP contract: canonical JSON, the contract digest, the schema
profile, the error codes and the types of a provider of tools and resources. It depends on the .NET
base class library only. The
[contract](https://github.com/The-Running-Dev/SubZeroDev.MCP/tree/main/contract) holds the schemas,
spec and test vectors.

```csharp
ProviderDescriptor provider = JsonSerializer.Deserialize<ProviderDescriptor>(json, JsonSerializerOptions.Web)!;
IReadOnlyList<string> violations = SchemaProfile.Violations(provider.Tools[0].InputSchema);
string digest = ContractDigest.Compute(provider.Tools.Select(tool => tool.ToVisibleTool()));
```

Deserializing refuses a null member, an unknown `effect` and a limit that is not an integer. It does
not otherwise validate a descriptor against the contract's schema. A schema nested about 60 levels
deep needs a higher `MaxDepth` than the default in the serializer options.

The package is not published. Versions below 1.0.0 may change in breaking ways between minor
releases.
