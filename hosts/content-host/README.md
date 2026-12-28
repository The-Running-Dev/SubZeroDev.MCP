# Content host

Verifies published [content bundles](../../contract/spec/content-bundle.md) and serves the five
[content tools](../../contract/spec/content-tools.md) over MCP, on stdio or HTTP, with each document
also a read-only [resource](../../contract/spec/resources.md). It runs on your machine or in a
container, and needs no hosted service.

## Run

From a checkout, after `npm ci` and `npm run build`:

```sh
node hosts/content-host/dist/main.js --config host.json
```

Without `--listen` it is started by an MCP client, which speaks to it over stdin and stdout. It
writes its log and audit records to stderr. They hold no content or arguments, and no address of a client or a site; with
`--listen`, one line names the address listened on. A startup error can name the configuration file
or a setting.

## HTTP

```sh
node hosts/content-host/dist/main.js --config host.json --listen 127.0.0.1:3000
```

| Path | Answers |
|---|---|
| `/mcp` | The content tools, over streamable HTTP |
| `/ready` | `200` while a source has a snapshot that is served, `503` otherwise; for `GET` and `HEAD` |

**Anyone who reaches the address can read the content, with no authentication.** The content is what
the sites already publish. The host does not serve TLS; put a proxy in front of it for that.

A request is refused when its `Host` is not an accepted name, when it has an `Origin` that is not
accepted, or when its body is too long. By default the accepted names are `localhost`, `127.0.0.1`
and `[::1]`, no `Origin` is accepted and a body has at most 65536 bytes. A request without an
`Origin` passes. `/ready` is answered for any `Host`, since a probe names the host by an address of
its own.

A request's headers have 10 seconds to arrive and the whole request 30 seconds. A connection with no
byte either way for 30 seconds is dropped, and so is one that sends a request before the last one is
answered. At most 256 connections are held; further ones are dropped, a probe of `/ready` among them,
so limit clients in the proxy. On `SIGTERM` or `SIGINT` the host stops accepting, gives requests
under way 5 seconds and exits. On Windows this happens for Ctrl+C; ending the process from outside
does not let it.

## Container

From the repository root:

```sh
docker build --file hosts/content-host/Dockerfile --tag subzerodev-content-host .
docker run --rm --publish 127.0.0.1:3000:3000 --volume ./config:/config:ro subzerodev-content-host
```

The image reads `/config/host.json`, listens on port 3000 and runs as the user 1000, `node`, which
must be able to read what is mounted. It writes no files. A client that reaches it by another name than the
defaults needs that name in `http.allowedHosts`.

No image is published. `node scripts/check-image.ts <image>` runs one over a small folder source and
checks that it becomes ready, answers, refuses a foreign `Host`, does not run as root and stops.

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
  "maxStaleSeconds": 86400,
  "http": { "allowedHosts": ["mcp.example.com"], "allowedOrigins": [], "maxRequestBytes": 65536 }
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
| `http.allowedHosts` | Names accepted in `Host`, without a port. It replaces the default | `localhost`, `127.0.0.1`, `[::1]` |
| `http.allowedOrigins` | Origins accepted in `Origin` | none |
| `http.maxRequestBytes` | The longest request body | 65536 |

The `http` settings are checked at every start. Without `--listen`, only `maxRequestBytes` has an
effect: it also limits a line of stdio.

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
64 MiB. `/ready` waits with the other requests.

`node scripts/bench-content.ts` with 500 documents of 8 sections (5.6 MB), on Node 26 and Windows,
measured 60 ms to read and verify, 211 ms to index, a 95th percentile of 1.1 ms for a three-word
search and 0.2 ms or less for a list or a get, and a 45 MB heap. These time the content package, not
HTTP.
