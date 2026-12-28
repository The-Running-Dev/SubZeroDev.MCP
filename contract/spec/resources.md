# Resources

A provider may offer its items as read-only MCP resources. A resource holds nothing that the
provider's tools do not return: each request is a call of one of its `read` tools.

| Request | Calls |
|---|---|
| `resources/list` | The list tool, with the client's cursor |
| `resources/read` | The read tool, with the arguments the URI names |

- An endpoint has resources when it exposes both tools. It then states the `resources` capability,
  with no subscriptions or change notices, and its template list is empty. Without both tools it
  states neither.
- One provider of an endpoint at most has resources.
- A request passes every step of [requests](requests.md) as a call of that tool, with the same
  visibility, permission, limits, redaction and audit record. The record names the tool.
- Each resource and each contents entry carries `_meta["subzerodev/untrusted"]`, the
  `output.untrusted` of its tool.

## Failures

| Case | Answer |
|---|---|
| `resources/list` when the list tool is not visible | An empty list |
| `resources/read` of a URI that is not a resource's, of a missing item, or of one the caller may not see | JSON-RPC error `-32602`, `Resource not found`, with `data.correlationId` |
| A cursor the tool refuses | `-32602`, with the code as the message |
| Anything else | `-32603`, with the code as the message |

An error carries `data` as [`error.schema.json`](../schema/v1/error.schema.json) names it: `code`,
`category`, `retryable` and `correlationId`. `Resource not found` carries only `correlationId`, so
that its causes cannot be told apart.
