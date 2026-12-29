# SubZeroDev.MCP.Server

A server for the [SubZeroDev MCP contract](https://github.com/The-Running-Dev/SubZeroDev.MCP/tree/main/contract/spec) in ASP.NET, over the MCP C# SDK. It serves stateless HTTP and stdio.

```csharp
var server = ContractServer.Create(new ContractServerOptions { Config = config, Providers = [provider] });
var builder = WebApplication.CreateBuilder(args);
builder.Services.AddContractMcpServer(server);
var app = builder.Build();
app.UseContractMcpServer();
app.Run();
```

- `Create` runs the startup checks and throws `StartupException` with the contract's code.
- `UseContractMcpServer` answers every request that reaches it. Put other routes before it as middleware.
- The server owns the application's MCP registration.
- `server.RunStdioAsync(endpointId, input, output)` serves one public endpoint over stdio.

The package is not published. Versions below 1.0.0 may change in any release.

A message nested more than 1000 deep is a parse error.
