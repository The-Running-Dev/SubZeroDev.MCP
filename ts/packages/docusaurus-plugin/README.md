# Docusaurus content plugin

Writes a site's public content as a [content bundle](../../../contract/spec/content-bundle.md) to
`mcp-content/v1/` in the build output, one bundle for each locale.

```js
plugins: [['@subzerodevelopment/docusaurus-plugin-mcp-content', { sourceId: 'docs' }]],
```

| Option | Meaning |
|---|---|
| `sourceId` | Required. Lower-case letters, digits and hyphens |
| `include` | Standalone page routes to include, relative to the base URL. None by default |
| `sourceRevision` | The commit the site was built from |
| `sourceRevisionTime` | That commit's time, RFC 3339 |

## What it includes

Pages of the docs plugin's last version and of the blog plugin, and the listed standalone pages. It
leaves out drafts, unlisted pages, pages with a `noindex` robots tag, and tag, archive and list pages.

Text comes from the built HTML, so it holds what a reader without a browser is served. A page is
marked `partial` when its source file uses `BrowserOnly`, Mermaid or a live code block, or its content
has an `iframe`, a `canvas` or a `data-mcp-partial` attribute. A component that another file imports is
not looked into: put `data-mcp-partial` on what it renders.
