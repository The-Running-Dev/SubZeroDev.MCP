# Content tools

The provider `content`. Its descriptor is `vectors/content-tools.json`: five tools, all `read`, all
needing the permission `content:read`, all with `output.untrusted` `true`, a time limit of 5 seconds
and a result limit of 65536 bytes.

| Tool | Returns |
|---|---|
| `content_sources` | The sources the caller may see, whether each has an active snapshot, and its age |
| `content_list` | Document summaries, filtered by `source`, `collection` and `tag` |
| `content_search` | Hits: a section, its document and an excerpt, ranked as [search](search.md) says |
| `content_sections` | The outline of one document, with the length of each section in code points |
| `content_get` | The text and links of one document, or of the sections named by `anchors` |

Code blocks are part of a section's `text` and are not returned a second time.

## What every document result carries

`sourceId`, `documentId`, `revisionId`, `snapshotId`, `canonicalUrl`, `verifiedAt`, `stale` and
`truncated`. A section with no heading above it has no `anchor`. `content_versions` comes later.

## Sources

- A source the caller may not see is answered like one that does not exist, and its documents are not
  counted, listed or searched.
- `content_sources` gives `sourceId` and `available` for each source. For an available one it also
  gives `snapshotId`, `siteUrl`, `baseUrl`, `locale`, `documentCount`, `verifiedAt` and `stale`.
- A source with no active snapshot is listed by `content_sources` with `available` `false`. Naming it
  gives `source_unverified`. A request for all sources leaves it out, and gives `source_unverified`
  when the caller may see sources and none of them has a snapshot. A caller who may see no source
  gets an empty result.
- One call reads one set of snapshots.

## Documents

`source` and `document` name a document; a `documentId` is unique only within its source.

| Case | Answer |
|---|---|
| No such source or document, or the caller may not see it | `not_found` |
| `revision` is not the active revision of the document | `revision_unavailable` |
| An anchor in `anchors` that the document does not have | `not_found` |

Another revision is never returned in place of the one asked for.

## Resources

Every document the caller may see is a [resource](resources.md). `content_list` lists them, 50 at
most a page, and `content_get` reads one.

```text
content://<sourceId>/<documentId>
```

Each segment of `documentId` between `/` is percent-encoded as `encodeURIComponent` does, and only
that exact form names the resource. Its contents are the result of `content_get` as
`application/json`: a document too long for one result has `nextCursor`, and the rest is read with
the tool.

## Pages

`content_list` and `content_search` take `limit`, 10 by default and 50 at most, and return fewer items
when more would pass the result limit. `content_get` returns whole sections while they fit; a section
too large for one result is split between characters, its text first and then its links, and the parts
after the first have `continued` `true`. `nextCursor` is present while something is left.
`content_sections` has no cursor: an outline that does not fit is cut and has `truncated` `true`.
`content_get` has `truncated` `true` while something is left. Both give sections in the order of the
document, whatever the order of `anchors`.
The [limits of a bundle](content-bundle.md#limits) keep every single item small enough for a result.

A cursor belongs to the tool, the arguments other than `limit`, and the snapshots it was made from.

| Cursor | Answer |
|---|---|
| Not one this server wrote for these arguments | `cursor_invalid` |
| Made from snapshots that are no longer the active ones | `cursor_expired` |

A cursor grants nothing. Visibility is applied to every call, so a changed cursor can only move within
what the caller may already read.
