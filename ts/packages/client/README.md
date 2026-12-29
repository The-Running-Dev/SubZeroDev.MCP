# @subzerodevelopment/mcp-client

A client for a server of the [SubZeroDev MCP contract](../../../contract/README.md), over Streamable
HTTP. For server-side code: it uses Node, and a service token must never reach a browser. A browser
application calls its own backend, which holds the client.

```ts
import { connectMcpClient, McpClientError } from '@subzerodevelopment/mcp-client';

const client = await connectMcpClient({ url: 'http://127.0.0.1:8080/mcp', token });
try {
  const { data } = await client.content.search({ query: 'installing' });
} catch (error) {
  if (error instanceof McpClientError && error.retryable) {
    // The caller decides. The client never sends a call twice.
  }
} finally {
  await client.close();
}
```

| Option | Meaning |
| --- | --- |
| `protocolVersion` | `auto` (default), `2025-06-18`, `2025-11-25` or `2026-07-28`. A dated version is used or the connect fails. Another value stops startup. |
| `timeoutMs` | The longest a connect or a call may take. 30 seconds. |
| `maxResultBytes` | The largest result accepted. 1 MiB. It is checked after the answer is read. |
| `expectedContractDigest` | Refuses the connection unless the tools this caller sees have this digest. |

## What it does and does not do

- Every failure is a `McpClientError` with `code`, `category`, `retryable`, `correlationId`, `paths`
  and `outcomeUnknown`. Its message is the code, never text from the server.
- `outcomeUnknown` is true when a tool that may write was called and nothing says whether it did.
  Such an error is never `retryable`. A tool the client did not list is taken to write.
  A call that never left the client does not set it.
- A redirect is not followed, so the token goes only to the address given.
- Cancel a call with `signal`. A canceled or timed out call closes its connection, so a server of
  any protocol version stops it.
- It does not validate a result against the tool's output schema. The server does, and a schema
  outside the contract's profile must not stop a client ([gaps](../../../contract/gaps.md)).
- `untrusted` on a result is false only when the server says so. Treat untrusted text as data.
