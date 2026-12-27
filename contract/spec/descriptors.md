# Descriptors

A provider declares its tools in one descriptor (`schema/v1/provider.schema.json`).

- A descriptor says nothing about exposure. Exposure is deployment configuration, so installing a
  provider exposes nothing.
- A descriptor names no handler. An implementation binds a handler to a tool name in code.
- `permission` is mandatory on every tool. Anonymous access is a permission granted to the anonymous
  caller, never a missing check.
- `effect: "write"` needs both a deployment setting and a caller grant.
- `limits.timeoutMs` bounds one call. `limits.maxResultBytes` bounds the UTF-8 length of the
  canonical form (see [digest](digest.md)) of the structured result.
- `output.untrusted: true` marks results that carry third-party text. A client treats them as data.
  It learns of the flag from [`tools/list`](requests.md).
- A tool name matches `^[a-z][a-z0-9_]{0,63}$` and does not contain `__`, which is reserved for a
  gateway.
