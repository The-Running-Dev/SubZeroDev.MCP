# SubZeroDev.MCP

Shared MCP tool contract, content bundle format and server packages for SubZeroDev products.

**Status:** the contract is drafted, the TypeScript contracts package checks the schema profile and
computes the contract digest, the TypeScript server serves tools over HTTP and stdio, and conformance
cases run against it over HTTP. The content bundle format is drafted, with vectors. A
Docusaurus plugin writes it, and the content package reads and searches it and serves five tools and the documents as read-only
resources. The
content host loads it from a site or a build folder and serves it over stdio or HTTP, and builds as
a container image. No image is published and nothing is deployed.
In .NET there are contracts, server and content packages, none published. The .NET server passes the
server conformance cases and, with the .NET content package, the content cases over HTTP. There is no
.NET content host yet. There are TypeScript and .NET clients for HTTP, none published, each tested
against both servers.
The contracts package and the Docusaurus plugin are on npm as 0.1.0; nothing else is published.

## Layout

| Path | Holds |
|---|---|
| [`contract`](contract/README.md) | Schemas, spec and vectors |
| `ts/packages/contracts` | `@subzerodevelopment/mcp-contracts` |
| `ts/packages/server` | `@subzerodevelopment/mcp-server` |
| `ts/packages/content` | `@subzerodevelopment/mcp-content`: [bundle reader](contract/spec/content-bundle.md), [search](contract/spec/search.md) and [tools and resources](contract/spec/content-tools.md) |
| [`ts/packages/docusaurus-plugin`](ts/packages/docusaurus-plugin/README.md) | `@subzerodevelopment/docusaurus-plugin-mcp-content` |
| [`ts/packages/client`](ts/packages/client/README.md) | `@subzerodevelopment/mcp-client` |
| [`hosts/content-host`](hosts/content-host/README.md) | `@subzerodevelopment/mcp-content-host` |
| [`conformance`](conformance/README.md) | Cases run over HTTP, their TypeScript host and synthetic tools |
| [`dotnet/src/SubZeroDev.MCP.Contracts`](dotnet/src/SubZeroDev.MCP.Contracts/README.md) | The .NET contracts package |
| [`dotnet/src/SubZeroDev.MCP.Server`](dotnet/src/SubZeroDev.MCP.Server/README.md) | The .NET server package, for ASP.NET Core and stdio |
| [`dotnet/src/SubZeroDev.MCP.Content`](dotnet/src/SubZeroDev.MCP.Content/README.md) | The .NET content package: bundle reader, search and tools |
| [`dotnet/src/SubZeroDev.MCP.Client`](dotnet/src/SubZeroDev.MCP.Client/README.md) | The .NET client package |
| `dotnet/conformance` | The .NET conformance host |
| `scripts` | Repository checks |

## Build and test

Needs Node 22.18 or later.

```sh
npm ci
npm run build
npm run check:deps
npm test
```

The .NET packages and tests need the .NET 10 SDK.

```sh
cd dotnet
dotnet test
```

## Dependency rules

`npm run check:deps` refuses a dependency or import that a package's rule does not allow, a package
with no rule, and an MCP SDK dependency that is not pinned to one version. It checks the references
of the .NET projects in `dotnet/src` the same way. The rules are in
[`scripts/check-dependencies.ts`](scripts/check-dependencies.ts).

## Licence

[MIT](LICENSE).

## Publishing

`@subzerodevelopment/mcp-contracts` and `@subzerodevelopment/docusaurus-plugin-mcp-content` can be
published to npm. The other packages are private. Publishing is done by hand, by an owner of the
`@subzerodevelopment` npm scope, from a clean checkout of `main`. Contracts goes first, because the
plugin depends on that exact version:

```sh
npm ci
npm run build
npm test
npm publish -w ts/packages/contracts
npm publish -w ts/packages/docusaurus-plugin
```

A published version cannot be replaced, so raise `version` in both packages, and in the packages
that depend on them, before publishing again.
