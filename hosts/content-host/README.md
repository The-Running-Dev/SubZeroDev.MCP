# Content host

Verifies published [content bundles](../../contract/spec/content-bundle.md) and serves the five
[content tools](../../contract/spec/content-tools.md) over MCP stdio. It runs on your machine and
needs no hosted service. It has no HTTP or container mode yet.

## Run

From a checkout, after `npm ci` and `npm run build`:

```sh
node hosts/content-host/dist/main.js --config host.json
```

It is started by an MCP client, which speaks to it over stdin and stdout. It writes its log and audit
records to stderr. They hold no content, arguments or addresses. A startup error can name the
configuration file or a setting.

## Configuration

```json
{
  "sources": [
    { "sourceId": "product", "siteUrl": "https://docs.example.com", "baseUrl": "/" },
    { "sourceId": "local", "siteUrl": "https://local.example.com", "folder": "../site/build" }
  ],
  "refreshSeconds": 300,
  "confirmSeconds": 30,
  "loadSeconds": 600,
  "maxStaleSeconds": 86400
}
```

| Member | Meaning | Default |
|---|---|---|
| `sources[].sourceId` | The `sourceId` the bundle must carry | required |
| `sources[].siteUrl` | The origin the site is published at: `https`, or `http` on loopback | required |
| `sources[].baseUrl` | The site's base path | `/` |
| `sources[].folder` | A build output to read instead of the site, from the configuration file's folder | none |
| `refreshSeconds` | How long after one read the next one starts | 300 |
| `confirmSeconds` | How long a site's new manifest must stay the same. A folder waits 1 second | 30 |
| `loadSeconds` | How long the documents of one snapshot may take to read. A read under way when it passes is finished first | 600 |
| `maxStaleSeconds` | How long after it was last verified a snapshot is no longer served. At least twice `refreshSeconds` plus `confirmSeconds`; the time a load takes comes on top | 86400 |

An unknown member is refused. Nothing else gives the host an address: no tool takes one.

## What is served

A new snapshot is served only when the manifest, every document and the snapshot ID have been
verified, the manifest names the configured source, origin and base path, and a second read gives the
same manifest. It then replaces the old one in one step. A rollback of the site is followed like any
other change.

| What happens | Effect |
|---|---|
| A new manifest names a file that is missing or does not match | The old snapshot is served, marked stale |
| A new snapshot takes longer than `loadSeconds` to read | The old snapshot is served, marked stale |
| The two reads of the manifest differ | The old snapshot is served, marked stale |
| The site cannot be reached | The old snapshot is served, marked stale |
| `maxStaleSeconds` pass without verification | The source is not served |
| Nothing has been verified yet | Its tools answer `source_unverified` |

While the manifest is unchanged the verified copy stays fresh, and the site's documents are not read
again. A redirect is followed only within the configured origin. A folder source is read before the first
request is answered; a site is read while requests are answered.

## Limits

Indexing a snapshot blocks the process, so requests wait while a new one is indexed, and the old and
new indexes are in memory together. Memory and time follow the size of the bundle, which is at most
64 MiB.
