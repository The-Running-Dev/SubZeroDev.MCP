// The content tools served by the TypeScript server, called by the official client in both
// protocol generations. The server checks every result against the tool's output schema and limit.

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { contentDescriptor, contentProvider, readBundle } from '@subzerodevelopment/mcp-content';
import { canonicalize } from '@subzerodevelopment/mcp-contracts';
import { createMcpServer, toNodeListener, type AuditRecord } from '@subzerodevelopment/mcp-server';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

const sha = (data: string) => `sha256:${createHash('sha256').update(data).digest('hex')}`;

async function bundle() {
  const body = canonicalize({
    formatVersion: '1.0',
    sections: [
      {
        anchor: null,
        headingPath: ['Guide'],
        level: 1,
        text: 'planted-secret-in-content '.repeat(5000),
        links: [{ text: 'here', url: 'https://example.test/x' }],
        codeBlocks: [],
      },
    ],
  });
  const revisionId = sha(body);
  const manifest = {
    formatVersion: '1.0',
    sourceId: 'docs',
    siteUrl: 'https://docs.test',
    baseUrl: '/',
    locale: 'en',
    documents: [
      {
        documentId: 'docs/guide',
        revisionId,
        collection: 'docs',
        title: 'Guide',
        canonicalUrl: 'https://docs.test/docs/guide',
        language: 'en',
        tags: ['start'],
        state: 'published',
        visibility: 'public',
        completeness: 'complete',
        sizeBytes: Buffer.byteLength(body),
      },
    ],
  };
  const whole = { ...manifest, snapshotId: sha(canonicalize(manifest)), build: { generator: 'test' } };
  const files = new Map([
    ['manifest.json', Buffer.from(canonicalize(whole))],
    [`docs/${revisionId.slice(7)}.json`, Buffer.from(body)],
  ]);
  return readBundle(async (path) => files.get(path));
}

const loaded = await bundle();
const names = contentDescriptor.tools.map((tool) => tool.name);

for (const mode of ['legacy', 'auto'] as const) {
  test(`content tools over HTTP, ${mode} protocol`, async (t) => {
    const audit: AuditRecord[] = [];
    const server = createMcpServer({
      config: {
        endpoints: [
          {
            id: 'public',
            path: '/mcp',
            access: { mode: 'public', anonymousPermissions: ['content:read'] },
            providers: ['content'],
            expose: names,
          },
        ],
      },
      providers: [
        contentProvider({
          sources: () => [
            {
              sourceId: 'docs',
              active: { bundle: loaded, verifiedAt: '2026-01-01T00:00:00Z', stale: false },
            },
          ],
        }),
      ],
      audit: (record) => void audit.push(record),
    });
    const http = createServer(toNodeListener(server)).listen(0, '127.0.0.1');
    await once(http, 'listening');
    const client = new Client(
      { name: 'content', version: '0.0.0' },
      { versionNegotiation: { mode } },
    );
    t.after(async () => {
      await client.close();
      http.closeAllConnections();
      http.close();
      await server.close();
    });
    const { port } = http.address() as AddressInfo;
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));

    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name).sort(), [...names].sort());
    assert.ok(tools.every((tool) => tool._meta?.['subzerodev/untrusted'] === true));

    const ok = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError ?? false, false, `${name}: ${JSON.stringify(result.content)}`);
      return result.structuredContent as any;
    };
    const named = { source: 'docs', document: 'docs/guide' };
    assert.equal((await ok('content_sources', {})).sources[0].available, true);
    assert.equal((await ok('content_list', { tag: 'start' })).documents.length, 1);
    assert.equal((await ok('content_search', { query: 'planted secret' })).hits.length, 1);
    assert.equal((await ok('content_sections', named)).sections.length, 1);

    let read = '';
    let cursor: string | undefined;
    do {
      const page = await ok('content_get', { ...named, ...(cursor ? { cursor } : {}) });
      read += page.sections.map((section: any) => section.text).join('');
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    assert.equal(read, loaded.documents.get('docs/guide')!.sections[0]!.text);

    for (const [name, args, expected] of [
      ['content_search', { query: 'x'.repeat(513) }, 'invalid_arguments'],
      ['content_search', { query: 'x', url: 'https://elsewhere.test' }, 'invalid_arguments'],
      ['content_list', { limit: 51 }, 'invalid_arguments'],
      ['content_get', { source: 'docs', document: 'docs/none' }, 'not_found'],
      ['content_get', { ...named, revision: sha('old') }, 'revision_unavailable'],
    ] as const) {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(result.isError, true, name);
      assert.equal(JSON.parse((result.content as any)[0].text).error.code, expected, name);
    }
    // Neither what was asked nor what was read is in the audit records.
    assert.ok(audit.length >= 10);
    assert.doesNotMatch(JSON.stringify(audit), /planted|docs\/guide/);
  });
}
