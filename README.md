# SubZeroDev.Mcp

Shared MCP tool contract, content bundle format and server packages for SubZeroDev products.

**Status:** the contract is drafted, the TypeScript contracts package checks the schema profile and
computes the contract digest, the TypeScript server serves tools over HTTP and stdio, and conformance
cases run against it over HTTP. The content bundle format is drafted, with vectors. A
Docusaurus plugin writes it, and the content package reads and searches it and serves five tools. The
content host loads it from a site or a build folder and serves it over stdio. It has no HTTP or
container mode yet.
In .NET there is only a test that computes the digest vectors. There is no client or .NET package yet,
and nothing is published.

## Layout

| Path | Holds |
|---|---|
| [`contract`](contract/README.md) | Schemas, spec and vectors |
| `ts/packages/contracts` | `@subzerodevelopment/mcp-contracts` |
| `ts/packages/server` | `@subzerodevelopment/mcp-server` |
| `ts/packages/content` | `@subzerodevelopment/mcp-content`: [bundle reader](contract/spec/content-bundle.md), [search](contract/spec/search.md) and [tools](contract/spec/content-tools.md) |
| [`ts/packages/docusaurus-plugin`](ts/packages/docusaurus-plugin/README.md) | `@subzerodevelopment/docusaurus-plugin-mcp-content` |
| [`hosts/content-host`](hosts/content-host/README.md) | `@subzerodevelopment/mcp-content-host` |
| [`conformance`](conformance/README.md) | Cases run over HTTP, their TypeScript host and synthetic tools |
| `dotnet` | The .NET digest-vector test |
| `scripts` | Repository checks |

## Build and test

Needs Node 22.18 or later.

```sh
npm ci
npm run build
npm run check:deps
npm test
```

The .NET test needs the .NET 10 SDK.

```sh
cd dotnet
dotnet test
```

## Dependency rules

`npm run check:deps` refuses a dependency or import that a package's rule does not allow, a package
with no rule, and an MCP SDK dependency that is not pinned to one version. The rules are in
[`scripts/check-dependencies.ts`](scripts/check-dependencies.ts).

## Licence

[MIT](LICENSE).
