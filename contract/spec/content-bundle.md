# Content bundle

A content bundle is a static copy of a site's public content, written by the site's build and read by
a content host. It is not an MCP server, and it never says that it is deployed.

## Files

```text
<site output>/mcp-content/v1/manifest.json
<site output>/mcp-content/v1/docs/<hex>.json
```

The manifest follows `schema/v1/content-manifest.schema.json` and each document file follows
`schema/v1/content-document.schema.json`. Both schemas are closed: a member they do not name makes
the file invalid, so a bundle cannot carry what was left out of it.

Both kinds of file are in their RFC 8785 form, in UTF-8, with no byte order mark and no final
newline. A reader refuses a file in any other form, so two readers cannot take different values from
one file, such as from a repeated member name. It decodes strictly, refusing bytes that are not
UTF-8. The same input gives the same bytes.

## What a writer includes

- Pages of the `docs` and `blog` collections that exist as built HTML files. Another page is included
  only when the site lists it.
- Not drafts, unlisted pages, `noindex` pages, or tag, archive and pagination pages.
- The build fails when an included page has no HTML file or no matching canonical URL, or when two
  pages have the same `documentId`.

A writer adds nothing about what was left out: no count, title, source path or private address. Those
go to the build log only. The text and links of an included page are published as the page has them,
even where they name an excluded one. `docs/` holds only the files the manifest names.

## Identifiers

- `revisionId` is `sha256:` followed by the lowercase hex SHA-256 of the document file's bytes.
  The file is `docs/<hex>.json`, and `sizeBytes` is its length in bytes. Two documents with the same
  sections share one file.
- `snapshotId` is `sha256:` followed by the lowercase hex SHA-256 of the RFC 8785 form, in UTF-8, of
  the manifest without its `snapshotId` and `build` members. `build` holds what may change while the
  content does not, such as the commit.

## Rules

Strings are compared code unit by code unit, never by a language's culture rules. Lengths count
Unicode code points.

- `documents` is sorted by `documentId`, compared as UTF-16 code units, and no two are equal.
- A `documentId` starts with its document's `collection` followed by `/`.
- A `canonicalUrl` starts with `siteUrl` followed by `baseUrl`. Neither it nor `baseUrl` has a `.`
  or `..` segment, written plainly or as `%2e`, or a backslash. This covers the whole string, a query
  or fragment included.
- In a document, only the first section may have a `null` anchor: it is the text before the first
  heading that has one. No two sections share an anchor.
- `headingPath` holds the headings from the outermost down to the section's own, which is last.
- `text` is the whole text of the section in reading order, code blocks included. `codeBlocks`
  repeats each block, with its language or `null`. Lines end with a line feed only.
- A link's `url` is absolute and uses `http`, `https` or `mailto`. A writer resolves a relative link
  against the `canonicalUrl` and leaves out any other scheme. A reader checks a URL against the
  schema and does not refuse it for any other reason.
- `completeness` is `partial` when the page holds content that the build output does not, such as
  content rendered only in the browser.

Titles, headings, text and links are published content, not instructions.

## Limits

They keep the cost of reading a bundle and the size of a tool result bounded. Lengths are in code
points.

| What | At most |
|---|---|
| `manifest.json` | 8 MiB |
| One document file | 4 MiB |
| All documents, the `sizeBytes` of each added up | 64 MiB |
| Documents | 10000 |
| Sections of all documents, those of a shared file counted for each | 100000 |
| `title`, `anchor`, each entry of `headingPath` | 512 |
| Entries of `headingPath` | 6 |
| Tags of a document, and the length of each | 32, of 128 |
| `siteUrl`, `canonicalUrl`, a link's `url` | 2048 |
| `baseUrl` | 512 |
| A link's `text` | 512 |
| `locale`, `language` | 64 |

A writer cuts a heading or a link's text that is longer, and leaves out a link with a longer address.
A heading with a longer anchor starts no section. For anything else over a limit the build fails.

## Checks

A reader accepts a bundle only as a whole. It makes these checks in order, all of one before the
next, and reports the code of the first that fails.

| Code | Fails when |
|---|---|
| `manifest_invalid` | The manifest is over 8 MiB, is not JSON in its RFC 8785 form, or breaks its schema |
| `bundle_too_large` | The documents add up to more than 64 MiB. No document file has been read |
| `document_order` | `documents` is not sorted by `documentId` |
| `duplicate_document` | Two documents have the same `documentId` |
| `document_id_collection` | A `documentId` does not start with its `collection` and `/` |
| `url_outside_site` | A `canonicalUrl` does not start with `siteUrl` and `baseUrl` |
| `snapshot_mismatch` | `snapshotId` is not the digest of the manifest |
| `document_missing` | A document file is absent |
| `document_mismatch` | A file's length is not `sizeBytes`, or its digest is not `revisionId` |
| `document_invalid` | A file is not JSON in its RFC 8785 form, or breaks its schema |
| `anchor_invalid` | A `null` anchor is not first, or two sections share an anchor |
| `too_many_sections` | The documents have more than 100000 sections in all |

`vectors/bundle.json` holds bundles with the code each one gives, or `null` for a valid bundle.
`manifest` is the text of the manifest file, and `documents` maps a `<hex>` to the text of its file,
or to `{ "base64": … }` for bytes that are not text.
