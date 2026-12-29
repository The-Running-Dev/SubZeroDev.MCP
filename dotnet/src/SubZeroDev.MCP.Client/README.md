# SubZeroDev.MCP.Client

A client for a server of the [SubZeroDev MCP contract](https://github.com/The-Running-Dev/SubZeroDev.MCP/tree/main/contract),
over Streamable HTTP. For server-side code: a service token must never reach a browser. A browser
application calls its own backend, which holds the client.

```csharp
await using var client = await McpContractClient.ConnectAsync(new McpContractClientOptions
{
    Url = new Uri("http://127.0.0.1:8080/mcp"),
    Token = cancellationToken => tokens.GetAsync(cancellationToken),
});

try
{
    var found = await client.Content.SearchAsync("installing");
}
catch (McpContractException error) when (error.Retryable)
{
    // The caller decides. The client never sends a call twice.
}
```

| Option | Meaning |
| --- | --- |
| `ProtocolVersion` | `auto` (default), `2025-06-18`, `2025-11-25` or `2026-07-28`. A dated version is used or the connect fails. Another value is an `ArgumentException`. |
| `Timeout` | The longest a connect or a call may take. 30 seconds. |
| `MaxResultBytes` | The largest result accepted. 1 MiB. It is checked after the answer is read. |
| `ExpectedContractDigest` | Refuses the connection unless the tools this caller sees have this digest. |

## What it does and does not do

- Every failure of a connect or a call is a `McpContractException` with `Code`, `Category`,
  `Retryable`, `CorrelationId`, `Paths` and `OutcomeUnknown`. Its message is the code, never text
  from the server.
- `OutcomeUnknown` is true when a tool that may write was called and nothing says whether it did.
  Such an error is never `Retryable`. A tool the client did not list is taken to write.
  A call that never left the client does not set it.
- A redirect is not followed, so the token goes only to the address given.
- Cancel a call with its `CancellationToken`. A canceled or timed out call closes its connection, so
  a server of any protocol version stops it.
- It does not validate a result against the tool's output schema. The server does, and a schema
  outside the contract's profile must not stop a client.
- `Untrusted` on a result is false only when the server says so. Treat untrusted text as data.

The package is not published. Versions below 1.0.0 may change in breaking ways between minor
releases.
