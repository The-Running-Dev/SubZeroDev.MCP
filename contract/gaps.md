# Gaps before 1.0

What two servers that predate the contract need and the contract does not give them yet. Each gap
needs a decision before `1.0`: change the contract, or state that the server changes. Nothing here
is decided.

## Compared

| Server | At | How |
|---|---|---|
| [GameEngine](https://github.com/The-Running-Dev/SubZeroDev.GameEngine) 0.21.0, stdio | `e04e9c8` | Run: discovery and `list_campaigns`, with a `legacy` and an `auto` client |
| [GitService](https://github.com/The-Running-Dev/SubZeroDev.GitService) | `5374a17` | Read: tool declarations and MCP routes. Its 25 declarations were also checked against the [schema profile](spec/schema-profile.md) |

Neither repository was changed. The conformance cases did not run against either: they need a host
that reads a scenario and serves the synthetic tools.

## Contract gaps

| # | Gap | Where it shows | What the contract says now |
|---|---|---|---|
| 1 | A schema cannot say "text or null" | GitService: 17 of 25 tools have at least one schema outside the profile, all through `type` given as a list | `type` is one name |
| 2 | A schema cannot describe a map with any member names | GameEngine: the `params` of `choose` and `preview_action` | `additionalProperties` is `false` only |
| 3 | An error does not say which argument or what failed | GameEngine returns `paths`; GitService returns a summary and findings | An error is `code`, `category`, `retryable` and `correlationId` |
| 4 | No code for a failed precondition or a conflict of the server's own | GitService has both kinds of refusal | The codes are a closed list; any other becomes `internal`. The only conflict code is `idempotency_mismatch` |
| 5 | A server over stdio can never serve a write tool | GameEngine is a local stdio server and most of its tools write | Stdio serves public endpoints only, and a public endpoint refuses write tools |
| 6 | An audit record does not say who called | GitService records the actor | The record has no caller, subject or tenant |
| 7 | Endpoints are fixed at startup | GitService adds a repository, and its MCP path, while running | The configuration lists every endpoint |
| 8 | A server cannot say that its tool list changed | GitService sends `notifications/tools/list_changed` | No notification; each request stands alone |

Gaps 1 to 3 touch what a client sees, so changing them after `1.0` breaks clients.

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

- The content tools and the [resources](spec/resources.md) have package tests and no conformance
  cases, so a second implementation has nothing to check them against.
- No case can run against a server that is not built for the driver.
