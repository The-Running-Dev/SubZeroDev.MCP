# Conformance

One set of cases, run over HTTP against a server implementation. `npm test` runs them against the
TypeScript host. `CONFORMANCE_HOST`, a JSON array holding a command and its arguments, names another.
[`../dotnet/conformance`](../dotnet/conformance) holds the .NET host, which CI runs the server cases against.
It serves no content sources, so the content cases do not run against it.
[`cases.test.ts`](cases.test.ts) holds the cases of the server, [`content/cases.test.ts`](content/cases.test.ts)
those of the content tools and resources, and [`driver.ts`](driver.ts) the types.

## What a host does

The driver adds the path of a scenario file to the command. The host reads it, builds a server from it
and listens on two ports of `127.0.0.1`. It then writes one line of JSON to stdout:

- `{"url": …, "control": …}`, the base URLs of the server and of the control listener, or
- `{"startupError": …}`, a code of [the configuration spec](../contract/spec/configuration.md), and
  it exits with a status other than 0.

It exits when its stdin ends.

`GET` on the control URL answers `{"calls": […], "audit": […]}`, both in order. A call is
`{"tool", "arguments", "aborted"}`, noted when a handler starts. `aborted` turns `true` when the
server cancels that call. An audit entry is the record the server gives, with at least `outcome` and `tool`.
Calls of content tools are audited and not listed in `calls`.

`POST` on the control URL takes a new `content` array, replaces the sources with it and answers 200
once the server serves them. The cases use it to make a snapshot inactive.

### The scenario

| Member | Meaning |
|---|---|
| `config` | The [endpoint configuration](../contract/schema/v1/endpoint-config.schema.json), or one that must not start |
| `providers` | Provider descriptors |
| `handlers` | The tool names that get a handler. Absent, every declared tool does |
| `tokens` | `{token, audience, expiresAt, permissions}` |
| `policy` | `show_all`: every tool is visible, and permitted to a caller who has its permission. `fail`: the policy throws |
| `content` | The sources of the `content` provider, which the host serves with its own implementation |

A `content` entry is `{sourceId, permission?, snapshot?}`. A source with a `permission` is known only
to a caller who has it. `snapshot` is `{manifest, documents, verifiedAt, stale}`, with `manifest` and
`documents` written as [`bundle.json`](../contract/vectors/bundle.json) writes them: the host reads it
as a [content bundle](../contract/spec/content-bundle.md). A source without a `snapshot` is
configured and has no verified one.

A host authenticates `Authorization: Bearer <token>` when the token is listed, its `audience` is the
endpoint's `id` and `expiresAt` is in the future. Anything else is no caller. These tokens stand in for
real token checks, which come later.

## The synthetic tools

[`synthetic/provider.json`](synthetic/provider.json) declares them. A handler name that it does not
declare, as some startup vectors use, answers `{}`.

| Tool | Handler |
|---|---|
| `synthetic_echo` | Returns `{"text"}` as given |
| `synthetic_admin` | Returns `{"text": "admin"}` |
| `synthetic_note` | Declared as a write. Returns `{"text"}` as given and keeps nothing |
| `synthetic_wait` | Returns `{"waitedMs": ms}` after `ms` milliseconds, and stops when cancelled |
| `synthetic_slow` | Never returns, and stops when cancelled |
| `synthetic_fail` | `throw`: fails with a message holding `private detail`. `not_found`: fails with that code. `bad_output`: returns `{"text": 1}`. `too_large`: returns a `text` of 2000 characters |

## The content fixture

[`content/site`](content/site) is a synthetic Docusaurus site with drafts, unlisted, `noindex`,
private, MDX and translated pages. [`content/plugin.test.ts`](content/plugin.test.ts) builds it twice
and checks that both builds give the same bundle, that the bundle passes the reader checks and that no
`FIXTURE-` marker or local path is in it. `npm run build` must run first.
