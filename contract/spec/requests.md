# Requests, results and errors

## Order

Every call passes these steps in this order. A step that fails ends the call.

```text
Host/Origin → size limit → authenticate → resolve endpoint and tenant
→ visibility → permission → validate input → limits → handler
→ validate output → redact → audit → respond
```

A call that reaches no handler still gets an audit record. A record holds the tool, outcome,
duration, sizes and correlation ID, and never arguments, result content or tokens. A request that
the transport refuses (403, 413, 401, 404, or a body that is not one JSON-RPC message sent as JSON)
is not a call. A call that the protocol layer refuses is recorded with the outcome `rejected`.

`limits.timeoutMs` covers the handler and redaction. A policy that has not answered within it denies.

On protocol 2025-06-18 and 2025-11-25 a client cancels with `notifications/cancelled`, which a
stateless server cannot match to the call. It is ignored: closing the connection cancels the call,
and otherwise only `limits.timeoutMs` ends it.

## Failures

| Failure | Answer |
|---|---|
| `Host` or `Origin` refused | HTTP 403 |
| Request body over `http.maxRequestBytes` | HTTP 413 |
| Missing or invalid token on an authenticated endpoint | HTTP 401 |
| No endpoint at the path | HTTP 404 |
| Tool unknown or not visible | JSON-RPC error, below |
| Visible tool not permitted | `insufficient_scope` |
| Arguments fail `inputSchema` | `invalid_arguments` |
| A limit on call rate or concurrency | `rate_limited` |
| The handler reports a code from `vectors/errors.json` | that code |
| The handler fails in any other way | `internal` |
| The handler passes `limits.timeoutMs` | `timeout` |
| The caller cancels | `canceled` in the audit record; MCP sends no response |
| The result holds a lone surrogate or a non-finite number | `internal` |
| The result fails `outputSchema` | `internal` |
| The result passes `limits.maxResultBytes` | `result_too_large` |

A code in this table is a tool error. An error never carries the text of an exception.

## Visibility and permission

A tool is visible when the endpoint exposes it and the policy shows it to the caller. A tool is
permitted when the policy also lets the caller call it. Unless a policy says otherwise, a tool is
visible only to a caller permitted to call it. A policy that fails or cannot answer denies.

- `tools/list` returns the visible tools.
- A call to a tool that is not visible, and a call to a tool that does not exist, get the same
  JSON-RPC error: code `-32602`, message `Unknown tool`, and `data.correlationId`. Only the
  correlation ID differs.
- A visible tool that is not permitted gets `insufficient_scope`.

On an authenticated HTTP endpoint a request without a valid token is refused by the transport with
401. `authentication_required` is for transports that have no such step.

## Stdio

Over stdio one endpoint is chosen when the server starts, and each line is one JSON-RPC message.
A pipe has no `Host`, `Origin` or token, so **only a public endpoint is served**, and the caller
holds its anonymous permissions. The order starts at the size limit: a line, without its line ending,
is at most `http.maxRequestBytes` long, 65536 unless set. Every later step is the same. Blank lines
are ignored, and a last line without a line ending is not read.

A line that is too long, is not UTF-8 or JSON, or is not one JSON-RPC message is not a call. It is
answered with an error whose `id` is `null`: `-32700` when it cannot be read as JSON, otherwise
`-32600`. A request whose `id` is still unanswered is refused with `-32600`.

The connection has state, so `notifications/cancelled` cancels the call it names, and a cancelled
request is not answered. The end of the input cancels every running call.

## Input and results

Absent arguments are `{}`. Arguments that fail `inputSchema` never reach the handler.

A successful result carries `structuredContent`, valid against `outputSchema`, and one text block
holding the same value as JSON. A result that fails `outputSchema` becomes `internal`.

The result is checked against `outputSchema` first. `limits.maxResultBytes` is measured after
redaction, on what is sent.

`tools/list` sets `readOnlyHint` to `true` for `effect: "read"` and `false` for `effect: "write"`.
Annotations are hints. They are never authorization.

`tools/list` also sets `_meta["subzerodev/untrusted"]` on every tool to its `output.untrusted`, `true`
or `false`. A client treats the results of a tool as untrusted unless that member is `false`.

## Errors

A tool error sets `isError: true` and carries one text block: the JSON of
`schema/v1/error.schema.json`. It carries **no `structuredContent`**, because a client that checks
structured content against `outputSchema` would reject the error itself.

When arguments fail `inputSchema`, the `invalid_arguments` error also has `paths`: JSON Pointers to
where they fail, with `""` for the arguments themselves.

| Failure | Path |
|---|---|
| A required member is missing | The member |
| A member `additionalProperties` refuses | The object that holds it, so that no path holds a name the caller chose |
| Any other keyword, or the integer range | The value |

Every keyword applies wherever the value is of the kind it concerns, also where `type` or another
keyword has already failed: all of them are reported, each path once, in the order of its UTF-16 code
units. When more than 16 paths fail there are no `paths`, so an implementation can stop at the 17th.
There are none either when the arguments have no RFC 8785 form, on an `invalid_arguments` that a
handler reports, or on any other code.

`vectors/errors.json` lists the codes with their category and `retryable`. On a write tool
`retryable` is `false` for every error whose outcome is unknown, including `timeout` and
`upstream_unavailable`. `not_found` answers both a missing item and a hidden one.

A handler reports `precondition_failed` when the state it acts on does not allow the call, and
`conflict` when the call clashes with another change. A client treats a code it does not know by its
`category` and `retryable`, so a later version may add a code.
