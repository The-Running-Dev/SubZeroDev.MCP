# SubZeroDev.Mcp

Shared MCP tool contract, content bundle format and server packages for SubZeroDev products.

**Status:** the contract is drafted, the TypeScript contracts package checks the schema profile and
computes the contract digest, and the TypeScript server serves tools over HTTP. There is no client
or .NET package yet, and nothing is published.

## Layout

| Path | Holds |
|---|---|
| [`contract`](contract/README.md) | Schemas, spec and vectors |
| `ts/packages/contracts` | `@subzerodevelopment/mcp-contracts` |
| `ts/packages/server` | `@subzerodevelopment/mcp-server` |
| `conformance` | The synthetic read-only tool |
| `scripts` | Repository checks |

## Build and test

Needs Node 22.18 or later.

```sh
npm ci
npm run build
npm run check:deps
npm test
```

## Dependency rules

`npm run check:deps` refuses a dependency or import that a package's rule does not allow, a package
with no rule, and an MCP SDK dependency that is not pinned to one version. The rules are in
[`scripts/check-dependencies.ts`](scripts/check-dependencies.ts).

## Licence

[MIT](LICENSE).
