# Gaps before 1.0

What two servers that predate the contract needed and the contract did not give them, and what was
decided for each. A deferred gap needs a decision before `1.0`: change the contract, or state that
the server changes.

## Compared

| Server | At | How |
|---|---|---|
| [GameEngine](https://github.com/The-Running-Dev/SubZeroDev.GameEngine) 0.21.0, stdio | `e04e9c8` | Run: discovery and `list_campaigns`, with a `legacy` and an `auto` client |
| [GitService](https://github.com/The-Running-Dev/SubZeroDev.GitService) | `5374a17` | Read: tool declarations and MCP routes. The schemas of its 25 declarations were also checked against the [schema profile](spec/schema-profile.md): all are inside it since gap 1 was closed |

Neither repository was changed. The conformance cases did not run against either: they need a host
that reads a scenario and serves the synthetic tools.

## Closed by a contract change

| # | Gap | Where it showed | What the contract says now |
|---|---|---|---|
| 1 | A schema could not say "text or null" | GitService: 17 of 25 tools had at least one schema outside the profile, all through `type` given as a list | `type` may be `[name, "null"]`, and no other list |
| 3 | An error did not say which argument failed | GameEngine returns `paths`; GitService returns a summary and findings | `invalid_arguments` from schema validation has [`paths`](spec/requests.md#errors). A handler's own refusal has none, and no error carries a message or findings |
| 4 | No code for a failed precondition or a conflict of the server's own | GitService has both kinds of refusal | `precondition_failed` and `conflict`. A client treats a code it does not know by its `category` and `retryable` |

## Deferred

| # | Gap | Where it shows | What the contract says now | Why it waits |
|---|---|---|---|---|
| 2 | A schema cannot describe a map with any member names | GameEngine: the `params` of `choose` and `preview_action` | `additionalProperties` is `false` only | Only GameEngine needs it, and it also needs a value of more than one type |
| 5 | A server over stdio can never serve a write tool | GameEngine is a local stdio server and most of its tools write | Stdio serves public endpoints only, and a public endpoint refuses write tools | No write tool is served yet, and a local access mode can be added without breaking a client |
| 6 | An audit record does not say who called | GitService records the actor | The record has no caller, subject or tenant | It waits for real identities. A client never sees a record |
| 7 | Endpoints are fixed at startup | GitService adds a repository, and its MCP path, while running | The configuration lists every endpoint | It is a matter for the server's API, which no client sees |
| 8 | A server cannot say that its tool list changed | GitService sends `notifications/tools/list_changed` | No notification; each request stands alone | It needs a long-lived stream, against stateless requests. GitService keeps its own runtime |

Gap 2 changes what a client sees. So that closing it breaks no client, a client accepts a server's
schema that is outside the profile and does not refuse it.

## Differences that are the server's to change

None of these needs a contract change.

| Difference | GameEngine | GitService |
|---|---|---|
| Protocol | Answers `2025-11-25` only | Answers `2025-06-18` only, with a session |
| `tools/list` | Name, description and input schema | The same; its `untrustedOutput` flag is not sent |
| Missing from each declaration | Title, output schema, effect, permission, untrusted flag, limits | Title, one permission; `timeoutSeconds` becomes `timeoutMs` |
| Success result | As the contract | Text only, no `structuredContent` |
| Error result | `code` and `paths`, with `structuredContent` | Its own envelope; a refusal the caller can correct has `isError: false` |

GitService's other declaration fields (capabilities, scheduling and file watching) stay its own. Its
two tools that need two capabilities can be handled by a server's policy.

Tool names on both servers already follow the contract's rule.

## Not covered by conformance

- [Content tools](spec/content-tools.md) gives no order for `content_sources` or `content_list`, so the
  cases check none.
- No case can run against a server that is not built for the driver.
- The server cases run over HTTP only. Each server tests stdio itself.
- A cursor that a client has altered may be refused by one server and read by the other: the
  TypeScript server decodes base64 leniently, and the .NET server does not.
- The search vectors hold no character from a recent Unicode version, where the two runtimes differ.
  The .NET package also counts combining marks by the runtime's version, which may be older than that
  of its ICU.
