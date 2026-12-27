# Configuration and startup

A server is configured by `schema/v1/endpoint-config.schema.json`.

- There is no default access mode.
- A public endpoint states what its anonymous caller is granted in `access.anonymousPermissions`.
- A write tool is exposed only when `allowWrites` also names it.
- `http.maxRequestBytes` defaults to 65536.
- A path is lowercase, with no trailing slash and no empty or dot segment. It is matched exactly.

## Host and Origin

- The host name of the `Host` header, without its port and ignoring ASCII case, must be in
  `http.allowedHosts`. Absent, the list is `localhost`, `127.0.0.1` and `[::1]`.
- A request with no `Origin` header passes this check. One with an `Origin` header passes only if the
  whole value, scheme, host and port, equals an entry of `http.allowedOrigins`, ignoring ASCII case.
  Entries are written as a browser sends them: no default port and no trailing slash. Absent or
  empty, every `Origin` is refused.

`vectors/http.json` has the cases.

## Startup errors

A server that finds any of these does not start. The checks run in this order. Each one covers every
endpoint and every installed provider, whether or not an endpoint names it, before the next one
starts. The first failure gives the code.

| Code | Failure |
|---|---|
| `access_mode_missing` | An endpoint object has no `access` member, or its `access` object has no `mode` member |
| `config_invalid` | The configuration does not match its schema |
| `duplicate_endpoint` | Two endpoints share an `id` or a `path` |
| `permission_missing` | A tool object has no `permission` member |
| `schema_outside_profile` | A tool has a schema member that leaves the [profile](schema-profile.md) or whose root is not `type: "object"` |
| `descriptor_invalid` | A descriptor does not match its schema in any other way, or holds a lone surrogate or a non-finite number |
| `duplicate_provider` | Two installed providers share an `id` |
| `unknown_provider` | An endpoint names a provider that is not installed |
| `duplicate_tool_name` | The providers of one endpoint declare a tool name twice |
| `unknown_tool` | `expose` or `allowWrites` names a tool that no provider of the endpoint has |
| `write_tool_on_public_endpoint` | A public endpoint exposes a write tool |
| `write_not_enabled` | An exposed write tool is not in `allowWrites` |
| `handler_missing` | An exposed tool has no handler |

`vectors/startup.json` has a case for each.
