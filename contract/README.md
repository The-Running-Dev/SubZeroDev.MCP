# Contract

The language-neutral contract that every implementation in this repository conforms to. Version
`1.0` is not final until a second language implements it; until then it may change.

| Path | Holds |
|---|---|
| `schema/v1/` | JSON Schema 2020-12, the authored source of truth |
| `spec/` | Rules a schema cannot express |
| `vectors/` | Cases every implementation must reproduce |

- [Descriptors](spec/descriptors.md)
- [Schema profile](spec/schema-profile.md)
- [Contract digest](spec/digest.md)
- [Requests, results and errors](spec/requests.md)
- [Configuration and startup](spec/configuration.md)
- [Content bundle](spec/content-bundle.md)
- [Content search](spec/search.md)
- [Content tools](spec/content-tools.md)
- [Resources](spec/resources.md)

[Gaps before 1.0](gaps.md) lists what existing servers need that the contract does not give yet.

`npm test` checks the schemas and vectors against each other.
