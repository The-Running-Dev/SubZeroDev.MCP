// The cases of the content tools and resources, run against whichever host `CONFORMANCE_HOST` names.
// contract/spec/content-tools.md, resources.md and search.md say what each one checks.

import { contractDigest, visibleTool, type ToolDescriptor } from '@subzerodevelopment/mcp-contracts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import {
  connect,
  post,
  refused,
  startHost,
  until,
  type ContentSource,
  type Era,
  type Host,
} from '../driver.ts';
import { bundle, section } from './bundle.ts';

const load = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const descriptor = load('../../contract/vectors/content-tools.json');
const searchVectors = load('../../contract/vectors/search.json');
const names: string[] = descriptor.tools.map((tool: ToolDescriptor) => tool.name);
const eras: Era[] = ['legacy', 'auto'];

const token = (name: string, permissions: string[]) => ({
  token: name,
  audience: 'main',
  expiresAt: '2999-01-01T00:00:00Z',
  permissions,
});
const tokens = [
  token('reader', ['content:read']),
  token('staff', ['content:read', 'content:staff']),
  token('outsider', ['other:read']),
];

const start = (t: TestContext, content: ContentSource[], expose = names) =>
  startHost(t, {
    config: {
      endpoints: [
        { id: 'main', path: '/mcp', access: { mode: 'authenticated' }, providers: ['content'], expose },
      ],
    },
    providers: [],
    tokens,
    content,
  });

type Client = Awaited<ReturnType<typeof connect>>;

const reader = (t: TestContext, host: Host, era: Era = 'auto', as = 'reader') =>
  connect(t, host, era, '/mcp', as);

async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const result = await client.callTool({ name, arguments: args });
  assert.notEqual(result.isError, true, `${name} ${JSON.stringify(result.content)}`);
  assert.ok(Buffer.byteLength(JSON.stringify(result.structuredContent)) <= 65536, name);
  return result.structuredContent;
}

/** Every page of a paged tool, followed to the end. */
async function pages(client: Client, name: string, args: Record<string, unknown> = {}) {
  const found: any[] = [];
  let cursor: string | undefined;
  do {
    const page = await call(client, name, { ...args, ...(cursor === undefined ? {} : { cursor }) });
    found.push(page);
    cursor = page.nextCursor;
    assert.ok(found.length < 100, `${name} never ends`);
  } while (cursor !== undefined);
  return found;
}

/** A resource request exactly as written, so the whole error is seen. */
async function resource(host: Host, method: string, params: object = {}, as = 'reader') {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
  const { message } = await post(host, body, { headers: { authorization: `Bearer ${as}` } });
  return message;
}

/** The error of a refused resource request, without the correlation ID. */
async function resourceError(host: Host, method: string, params: object, as?: string) {
  const { error } = await resource(host, method, params, as);
  const { correlationId, ...data } = error.data;
  assert.ok(correlationId);
  return { code: error.code, message: error.message, data };
}

const notFound = { code: -32602, message: 'Resource not found', data: {} };

const ids = (documents: { documentId: string }[]) => documents.map((document) => document.documentId);

// The contract gives lists no order, so they are compared by name.
const by = <T>(items: T[], name: keyof T) =>
  [...items].sort((left, right) => (String(left[name]) < String(right[name]) ? -1 : 1));

const guide = bundle('alpha', [
  {
    id: 'docs/guide',
    title: 'Guide',
    tags: ['start'],
    sections: [
      section('Opening words.', { headingPath: ['Guide'] }),
      section('Planted words 😀 here.', {
        anchor: 'install',
        headingPath: ['Guide', 'Install'],
        level: 2,
        links: [{ text: 'site', url: 'https://example.test/giraffe' }],
        // Code is already in the text, so it is not returned a second time.
        codeBlocks: [{ language: 'sh', code: 'Planted words' }],
      }),
      section('Last words.', { anchor: 'run', headingPath: ['Guide', 'Run'], level: 2 }),
    ],
  },
  { id: 'blog/first', title: 'First', tags: ['news'], language: 'fr', completeness: 'partial' },
]);
const old = bundle('beta', [{ id: 'docs/other', title: 'Other' }], '2025-06-01T00:00:00Z', true);
const hidden = bundle('staff', [{ id: 'docs/private', title: 'Private' }]);
const unverified: ContentSource = { sourceId: 'draft' };
const staffOnly = { ...hidden.source, permission: 'content:staff' };
const secret: ContentSource = { sourceId: 'secret', permission: 'content:staff' };
const sources = [old.source, unverified, guide.source, staffOnly, secret];

test('the five tools are those of the contract', async (t) => {
  const host = await start(t, sources);
  for (const era of eras) {
    const { tools } = await (await reader(t, host, era)).listTools();
    const seen = tools.map((tool) => ({
      name: tool.name,
      title: tool.title!,
      description: tool.description!,
      inputSchema: tool.inputSchema,
      outputSchema: tool.outputSchema!,
      effect: tool.annotations?.readOnlyHint === true ? ('read' as const) : ('write' as const),
      untrusted: tool._meta?.['subzerodev/untrusted'] !== false,
    }));
    assert.equal(contractDigest(seen), contractDigest(descriptor.tools.map(visibleTool)), era);
  }
});

test('every result says where it came from, in both protocols', async (t) => {
  const host = await start(t, sources);
  for (const era of eras) {
    const client = await reader(t, host, era);
    const listed = await call(client, 'content_sources');
    assert.deepEqual(
      by<any>(listed.sources, 'sourceId'),
      [
        {
          sourceId: 'alpha',
          available: true,
          snapshotId: guide.snapshotId,
          siteUrl: 'https://alpha.test',
          baseUrl: '/',
          locale: 'en',
          documentCount: 2,
          verifiedAt: '2026-01-01T00:00:00Z',
          stale: false,
        },
        {
          sourceId: 'beta',
          available: true,
          snapshotId: old.snapshotId,
          siteUrl: 'https://beta.test',
          baseUrl: '/',
          locale: 'en',
          documentCount: 1,
          verifiedAt: '2025-06-01T00:00:00Z',
          stale: true,
        },
        { sourceId: 'draft', available: false },
      ],
    );

    const list = await call(client, 'content_list');
    assert.equal(list.nextCursor, undefined);
    assert.deepEqual(by<any>(list.documents, 'documentId'), [
      guide.listed('blog/first'),
      guide.listed('docs/guide'),
      old.listed('docs/other'),
    ]);

    const { hits } = await call(client, 'content_search', { query: 'planted' });
    assert.deepEqual(hits, [
      {
        ...guide.about('docs/guide'),
        title: 'Guide',
        anchor: 'install',
        headingPath: ['Guide', 'Install'],
        level: 2,
        excerpt: 'Planted words 😀 here.',
      },
    ]);

    const outline = await call(client, 'content_sections', { source: 'alpha', document: 'docs/guide' });
    assert.deepEqual(outline, {
      ...guide.about('docs/guide'),
      title: 'Guide',
      completeness: 'complete',
      sections: [
        // A section with no heading has no anchor.
        { headingPath: ['Guide'], level: 1, length: 14 },
        { anchor: 'install', headingPath: ['Guide', 'Install'], level: 2, length: 21 },
        { anchor: 'run', headingPath: ['Guide', 'Run'], level: 2, length: 11 },
      ],
    });

    assert.deepEqual(
      await call(client, 'content_sections', {
        source: 'alpha',
        document: 'docs/guide',
        revision: guide.about('docs/guide').revisionId,
      }),
      outline,
    );

    // Only the sections asked for, in the document's order.
    const some = await call(client, 'content_get', {
      source: 'alpha',
      document: 'docs/guide',
      revision: guide.about('docs/guide').revisionId,
      anchors: ['run', 'install'],
    });
    assert.deepEqual(some, {
      ...guide.about('docs/guide'),
      title: 'Guide',
      completeness: 'complete',
      sections: [
        {
          anchor: 'install',
          headingPath: ['Guide', 'Install'],
          level: 2,
          continued: false,
          text: 'Planted words 😀 here.',
          links: [{ text: 'site', url: 'https://example.test/giraffe' }],
        },
        {
          anchor: 'run',
          headingPath: ['Guide', 'Run'],
          level: 2,
          continued: false,
          text: 'Last words.',
          links: [],
        },
      ],
    });

    const stale = await call(client, 'content_get', { source: 'beta', document: 'docs/other' });
    assert.equal(stale.stale, true);
    assert.equal(stale.verifiedAt, '2025-06-01T00:00:00Z');
  }
});

test('a hidden source is answered like one that does not exist', async (t) => {
  const host = await start(t, sources);
  const client = await reader(t, host);
  for (const source of ['staff', 'secret', 'nowhere']) {
    const one = { source, document: 'docs/private' };
    assert.equal(await refused(client, 'content_list', { source }), 'not_found', source);
    assert.equal(await refused(client, 'content_search', { query: 'words', source }), 'not_found', source);
    assert.equal(await refused(client, 'content_sections', one), 'not_found', source);
    assert.equal(await refused(client, 'content_get', one), 'not_found', source);
  }
  const { hits } = await call(client, 'content_search', { query: 'words', limit: 50 });
  assert.ok(hits.length);
  assert.ok(hits.every((hit: any) => hit.sourceId !== 'staff'));

  const staff = await reader(t, host, 'auto', 'staff');
  assert.equal((await call(staff, 'content_sources')).sources.length, 5);
  const { documents } = await call(staff, 'content_list', { source: 'staff' });
  assert.deepEqual(documents, [hidden.listed('docs/private')]);
});

test('a source with no verified snapshot is never read', async (t) => {
  const host = await start(t, sources);
  const client = await reader(t, host);
  const one = { source: 'draft', document: 'docs/guide' };
  assert.equal(await refused(client, 'content_list', { source: 'draft' }), 'source_unverified');
  assert.equal(await refused(client, 'content_search', { query: 'a', source: 'draft' }), 'source_unverified');
  assert.equal(await refused(client, 'content_sections', one), 'source_unverified');
  assert.equal(await refused(client, 'content_get', one), 'source_unverified');

  const none = await start(t, [unverified, staffOnly]);
  const alone = await reader(t, none);
  assert.deepEqual(await call(alone, 'content_sources'), {
    sources: [{ sourceId: 'draft', available: false }],
  });
  assert.equal(await refused(alone, 'content_list'), 'source_unverified');
  assert.equal(await refused(alone, 'content_search', { query: 'a' }), 'source_unverified');

  // A caller who may see no source at all has nothing unverified to be told of.
  const nothing = await reader(t, await start(t, [staffOnly, secret]));
  assert.deepEqual(await call(nothing, 'content_sources'), { sources: [] });
  assert.deepEqual(await call(nothing, 'content_list'), { documents: [] });
  assert.deepEqual(await call(nothing, 'content_search', { query: 'a' }), { hits: [] });
});

test('a caller without the permission sees and calls no tool', async (t) => {
  const host = await start(t, [guide.source]);
  const { result } = await resource(host, 'tools/list', {}, 'outsider');
  assert.deepEqual(result.tools, []);
  for (const name of names) {
    const { error } = await resource(host, 'tools/call', { name, arguments: {} }, 'outsider');
    assert.deepEqual([error?.code, error?.message], [-32602, 'Unknown tool'], name);
  }
});

test('what is not there, and what is not a request, have their codes', async (t) => {
  const host = await start(t, sources);
  const client = await reader(t, host);
  const one = { source: 'alpha', document: 'docs/guide' };
  for (const name of ['content_sections', 'content_get']) {
    assert.equal(await refused(client, name, { ...one, document: 'docs/none' }), 'not_found', name);
    const revision = `sha256:${'0'.repeat(64)}`;
    assert.equal(await refused(client, name, { ...one, revision }), 'revision_unavailable', name);
  }
  assert.equal(await refused(client, 'content_get', { ...one, anchors: ['run', 'none'] }), 'not_found');
  // A document of one source is not a document of another.
  for (const name of ['content_sections', 'content_get']) {
    assert.equal(await refused(client, name, { ...one, source: 'beta' }), 'not_found', name);
  }
  for (const [name, args] of [
    ['content_list', { limit: 0 }],
    ['content_list', { limit: 51 }],
    ['content_search', {}],
    ['content_search', { query: 'a'.repeat(513) }],
    ['content_sections', { source: 'alpha' }],
    ['content_get', { ...one, anchors: [] }],
    ['content_get', { ...one, path: '/etc' }],
  ] as const) {
    assert.equal(await refused(client, name, args), 'invalid_arguments', `${name} ${JSON.stringify(args)}`);
  }
});

test('search ranks as the vectors say', async (t) => {
  const written = searchVectors.ranking.sources.map(
    (source: any) =>
      bundle(
        source.sourceId,
        source.documents.map((document: any) => ({
          id: document.id,
          title: document.title,
          sections: document.sections.map((part: any, at: number) =>
            section(part.text, {
              anchor: at ? `s${at}` : null,
              headingPath: part.headingPath,
              level: part.headingPath.length,
            }),
          ),
        })),
      ).source,
  );
  const host = await start(t, written);
  const client = await reader(t, host);
  const found = async (args: Record<string, unknown>) =>
    (await pages(client, 'content_search', args))
      .flatMap((page) => page.hits)
      .map((hit) => `${hit.sourceId} ${hit.documentId} ${hit.anchor?.slice(1) ?? 0}`);
  for (const { name, query, hits } of searchVectors.ranking.queries) {
    assert.deepEqual(await found({ query }), hits, name);
    // A filter removes hits and leaves the order, and paging does not change it either.
    const beta = hits.filter((hit: string) => hit.startsWith('beta '));
    assert.deepEqual(await found({ query, source: 'beta' }), beta, name);
    assert.deepEqual(await found({ query, limit: 1 }), hits, name);
  }
  for (const { sourceId } of written) {
    const read = await call(client, 'content_get', { source: sourceId, document: 'docs/install' });
    assert.equal(read.sourceId, sourceId);
    assert.equal(read.canonicalUrl, `https://${sourceId}.test/docs/install`);
  }
});

test('search splits words as the vectors say', async (t) => {
  const vectors = searchVectors.tokens as { name: string; text: string; tokens: string[] }[];
  const written = bundle(
    'words',
    vectors.map(({ text }, at) => ({ id: `docs/${at + 10}`, sections: [section(text)] })),
  );
  const host = await start(t, [written.source]);
  const client = await reader(t, host);
  for (const [at, { name, tokens }] of vectors.entries()) {
    for (const query of tokens) {
      const { hits } = await call(client, 'content_search', { query, limit: 50 });
      assert.ok(ids(hits).includes(`docs/${at + 10}`), `${name}: ${query}`);
    }
  }
});

test('search weighs a repeated word less each time, and reads no link', async (t) => {
  // With `k1` of 1.2 one of each word beats five of one; with a much larger `k1` it does not.
  const written = bundle('alpha', [
    { id: 'docs/a', sections: [section('pear pear pear pear pear')] },
    { id: 'docs/b', sections: [section('pear plum fig fig fig')] },
    {
      id: 'docs/c',
      sections: [
        section('plum fig fig fig fig', {
          links: [{ text: 'zebra', url: 'https://example.test/giraffe' }],
        }),
      ],
    },
  ]);
  const client = await reader(t, await start(t, [written.source]));
  const { hits } = await call(client, 'content_search', { query: 'pear plum' });
  assert.deepEqual(ids(hits), ['docs/b', 'docs/a', 'docs/c']);
  for (const query of ['giraffe', 'zebra']) {
    assert.deepEqual(await call(client, 'content_search', { query }), { hits: [] }, query);
  }
});

test('equal scores are ordered by UTF-16 code units', async (t) => {
  // By code point the last two would change places, and by a locale the first two.
  const order = ['docs/Z', 'docs/a', 'docs/\u{1d4b3}', 'docs/\uff5e'];
  const written = bundle(
    'alpha',
    order.map((id) => ({ id })),
  );
  const client = await reader(t, await start(t, [written.source]));
  const { hits } = await call(client, 'content_search', { query: 'words' });
  assert.deepEqual(ids(hits), order);
});

// `pear` is in one document of `open` and `plum` in three, so by itself the pear document comes first.
// Counting a source where `pear` is everywhere puts it last.
const fruit = bundle('open', [
  { id: 'docs/pear', sections: [section('pear x')] },
  { id: 'docs/plum-a', sections: [section('plum a')] },
  { id: 'blog/plum-b', tags: ['kept'], sections: [section('plum b')] },
  { id: 'docs/plum-c', tags: ['kept'], sections: [section('plum c')] },
]);
const pears = bundle(
  'pears',
  Array.from({ length: 20 }, (_, at) => ({ id: `docs/${at}`, sections: [section(`pear ${at}`)] })),
);

test('a filter removes hits and changes no score', async (t) => {
  const client = await reader(t, await start(t, [fruit.source, pears.source]));
  const found = async (filter: Record<string, string>) =>
    ids((await call(client, 'content_search', { query: 'pear plum', source: 'open', ...filter })).hits);
  assert.deepEqual(await found({}), ['blog/plum-b', 'docs/plum-a', 'docs/plum-c', 'docs/pear']);
  assert.deepEqual(await found({ collection: 'blog' }), ['blog/plum-b']);
  assert.deepEqual(await found({ tag: 'kept' }), ['blog/plum-b', 'docs/plum-c']);
});

test('a source the caller may not know of does not change the scores', async (t) => {
  const host = await start(t, [fruit.source, { ...pears.source, permission: 'content:staff' }]);
  const { hits } = await call(await reader(t, host), 'content_search', { query: 'pear plum' });
  assert.deepEqual(ids(hits), ['docs/pear', 'blog/plum-b', 'docs/plum-a', 'docs/plum-c']);
});

test('an excerpt is a bounded window around the first word of the query', async (t) => {
  const text = `${'a\n'.repeat(100)}needle ${'b '.repeat(200)}`;
  const long = bundle('alpha', [{ id: 'docs/long', sections: [section(text)] }]);
  const host = await start(t, [long.source]);
  const { hits } = await call(await reader(t, host), 'content_search', { query: 'needle' });
  assert.equal(hits[0].truncated, true);
  assert.equal(hits[0].excerpt, text.slice(120, 360).replaceAll('\n', ' '));
});

test('an excerpt counts code points, and takes the start when no word is near it', async (t) => {
  const texts = {
    'docs/astral': `${'😀 '.repeat(100)}needle ${'b '.repeat(200)}`,
    'docs/end': `${'b '.repeat(200)}needle`,
    'docs/far': `${'b '.repeat(32_768)}needle`,
    'docs/titled': 'c '.repeat(200),
  };
  const written = bundle(
    'alpha',
    Object.entries(texts).map(([id, text]) => ({
      id,
      title: id === 'docs/titled' ? 'needle' : 'Page',
      sections: [section(text)],
    })),
  );
  const client = await reader(t, await start(t, [written.source]));
  const { hits } = await call(client, 'content_search', { query: 'needle' });
  const excerpts = Object.fromEntries(hits.map((hit: any) => [hit.documentId, hit.excerpt]));
  const points = (text: string, from: number, to?: number) => [...text].slice(from, to).join('');
  assert.deepEqual(excerpts, {
    'docs/astral': points(texts['docs/astral'], 120, 360),
    'docs/end': points(texts['docs/end'], -240),
    'docs/far': points(texts['docs/far'], 0, 240),
    'docs/titled': points(texts['docs/titled'], 0, 240),
  });
});

// Enough documents for more than one page of every size.
const many = bundle(
  'many',
  Array.from({ length: 60 }, (_, at) => ({
    id: `${at < 45 ? 'docs' : 'blog'}/${String(at).padStart(2, '0')}`,
    tags: at % 3 ? [] : ['third'],
  })),
);

test('lists are paged, and a filter narrows them', async (t) => {
  const host = await start(t, [many.source]);
  const client = await reader(t, host);
  const first = await call(client, 'content_list');
  assert.equal(first.documents.length, 10);
  assert.ok(first.nextCursor);

  const all = await pages(client, 'content_list', { limit: 25 });
  assert.deepEqual(
    all.map((page) => page.documents.length),
    [25, 25, 10],
  );
  assert.equal(new Set(ids(all.flatMap((page) => page.documents))).size, 60);

  const narrowed = async (args: Record<string, unknown>) =>
    (await pages(client, 'content_list', args)).flatMap((page) => page.documents).length;
  assert.equal(await narrowed({ collection: 'blog' }), 15);
  assert.equal(await narrowed({ tag: 'third' }), 20);
  assert.equal(await narrowed({ collection: 'blog', tag: 'third' }), 5);
  assert.equal(await narrowed({ collection: 'none' }), 0);
});

test('a page holds fewer items than asked when more would not fit', async (t) => {
  const tags = Array.from({ length: 32 }, (_, at) => `${at}`.padEnd(128, 't'));
  const wide = bundle(
    'wide',
    Array.from({ length: 40 }, (_, at) => ({ id: `docs/${at + 10}`, title: 'T'.repeat(512), tags })),
  );
  const host = await start(t, [wide.source]);
  const client = await reader(t, host);
  const all = await pages(client, 'content_list', { limit: 50 });
  assert.ok(all.length > 1);
  assert.equal(new Set(ids(all.flatMap((page) => page.documents))).size, 40);

  const tall = bundle(
    'tall',
    Array.from({ length: 40 }, (_, at) => ({
      id: `docs/${at + 10}`,
      title: 'T'.repeat(512),
      sections: [section('Words.', { headingPath: ['h'.repeat(512), 'i'.repeat(512)], level: 2 })],
    })),
  );
  const other = await reader(t, await start(t, [tall.source]));
  const found = await pages(other, 'content_search', { query: 'words', limit: 50 });
  assert.ok(found.length > 1);
  assert.equal(new Set(ids(found.flatMap((page) => page.hits))).size, 40);
});

test('a cursor belongs to its tool, its arguments and its snapshots', async (t) => {
  const host = await start(t, [many.source, guide.source]);
  const client = await reader(t, host);
  const first = await call(client, 'content_list', { source: 'many', limit: 2 });
  const cursor = first.nextCursor;
  const searched = await call(client, 'content_search', { query: 'words', limit: 1 });

  // The limit may change.
  const next = await call(client, 'content_list', { source: 'many', limit: 3, cursor });
  assert.equal(new Set(ids([...first.documents, ...next.documents])).size, 5);

  assert.equal(await refused(client, 'content_list', { source: 'many', cursor: 'nonsense' }), 'cursor_invalid');
  assert.equal(await refused(client, 'content_list', { source: 'many', tag: 'third', cursor }), 'cursor_invalid');
  assert.equal(await refused(client, 'content_list', { cursor }), 'cursor_invalid');
  assert.equal(await refused(client, 'content_search', { query: 'words', cursor }), 'cursor_invalid');
  assert.equal(
    await refused(client, 'content_search', { query: 'other', cursor: searched.nextCursor }),
    'cursor_invalid',
  );

  // The same snapshots, verified again, keep a cursor usable.
  const again = { ...many.source.snapshot, verifiedAt: '2026-02-02T00:00:00Z', stale: true };
  await host.replaceContent([{ sourceId: 'many', snapshot: again }, guide.source]);
  const later = await call(client, 'content_list', { source: 'many', limit: 2, cursor });
  assert.equal(later.documents[0].stale, true);

  const changed = bundle('many', [{ id: 'docs/00', sections: [section('New words.')] }]);
  await host.replaceContent([changed.source, guide.source]);
  assert.equal(await refused(client, 'content_list', { source: 'many', cursor }), 'cursor_expired');
  assert.equal(
    await refused(client, 'content_search', { query: 'words', limit: 1, cursor: searched.nextCursor }),
    'cursor_expired',
  );
  const before = { source: 'many', document: 'docs/00', revision: many.about('docs/00').revisionId };
  assert.equal(await refused(client, 'content_get', before), 'revision_unavailable');
  const now = await call(client, 'content_get', { source: 'many', document: 'docs/00' });
  assert.equal(now.snapshotId, changed.snapshotId);
});

test('a cursor grants nothing to another caller', async (t) => {
  // Hidden sources on both sides of the visible one, wherever a server puts them.
  const early = bundle('aaa', [{ id: 'docs/private', title: 'Private' }]);
  const host = await start(t, [guide.source, staffOnly, { ...early.source, permission: 'content:staff' }]);
  const staff = await reader(t, host, 'auto', 'staff');
  const client = await reader(t, host);
  for (const [name, args] of [
    ['content_list', {}],
    ['content_search', { query: 'words' }],
  ] as const) {
    const walked = await pages(staff, name, { ...args, limit: 1 });
    assert.ok(walked.length > 3, name);
    for (const { nextCursor: cursor } of walked.slice(0, -1)) {
      const result: any = await client.callTool({ name, arguments: { ...args, cursor } });
      assert.doesNotMatch(JSON.stringify(result), /docs\/private/, name);
    }
  }
});

// One section too long for a result, one that fits, and links that go with the first.
const text = 'word 😀 '.repeat(20_000);
const links = Array.from({ length: 5 }, (_, at) => ({
  text: `link ${at}`,
  url: `https://example.test/${at}`,
}));
const big = bundle('big', [
  {
    id: 'docs/big',
    sections: [section(text, { links }), section('After.', { anchor: 'after' })],
  },
  {
    id: 'docs/three',
    sections: ['a', 'b', 'c'].map((name) => section(`${name} `.repeat(12_500), { anchor: name })),
  },
]);

test('a long document is read a page at a time', async (t) => {
  const host = await start(t, [big.source]);
  const client = await reader(t, host);

  // Whole sections while they fit.
  const three = await pages(client, 'content_get', { source: 'big', document: 'docs/three' });
  assert.deepEqual(
    three.map((page) => [page.truncated, page.sections.map((part: any) => [part.anchor, part.continued])]),
    [
      [true, [['a', false], ['b', false]]],
      [false, [['c', false]]],
    ],
  );

  const long = { source: 'big', document: 'docs/big' };
  const all = await pages(client, 'content_get', long);
  assert.ok(all.length > 2);
  assert.deepEqual(
    all.map((page) => page.truncated),
    all.map((_, at) => at < all.length - 1),
  );
  const parts = all.flatMap((page) => page.sections).filter((part) => part.anchor !== 'after');
  assert.deepEqual(
    parts.map((part) => part.continued),
    parts.map((_, at) => at > 0),
  );
  assert.equal(parts.map((part) => part.text).join(''), text);
  assert.deepEqual(
    parts.flatMap((part) => part.links),
    links,
  );
  // The text comes before the links.
  const firstLink = parts.findIndex((part) => part.links.length);
  assert.ok(parts.slice(firstLink + 1).every((part) => part.text === ''));
  assert.equal(all.at(-1).sections.at(-1).text, 'After.');

  const { nextCursor: cursor } = all[0];
  assert.equal(await refused(client, 'content_get', { ...long, anchors: ['after'], cursor }), 'cursor_invalid');
  assert.equal(await refused(client, 'content_get', { ...long, cursor: 'nonsense' }), 'cursor_invalid');
  const elsewhere = { source: 'big', document: 'docs/three', cursor };
  assert.equal(await refused(client, 'content_get', elsewhere), 'cursor_invalid');

  // A page of one snapshot is never followed by a page of another.
  const changed = bundle('big', [{ id: 'docs/big', sections: [section('new '.repeat(40_000))] }]);
  await host.replaceContent([changed.source]);
  assert.equal(await refused(client, 'content_get', { ...long, cursor }), 'cursor_expired');
});

test('a long outline is cut and says so', async (t) => {
  const sections = Array.from({ length: 600 }, (_, at) =>
    section('x', { anchor: `s${at}`, headingPath: ['h'.repeat(200)] }),
  );
  const long = bundle('long', [
    { id: 'docs/long', sections },
    { id: 'docs/fits', sections: sections.slice(0, 100) },
  ]);
  const host = await start(t, [long.source]);
  const client = await reader(t, host);
  const fits = await call(client, 'content_sections', { source: 'long', document: 'docs/fits' });
  assert.deepEqual([fits.truncated, fits.sections.length], [false, 100]);
  const outline = await call(client, 'content_sections', { source: 'long', document: 'docs/long' });
  assert.equal(outline.truncated, true);
  assert.equal(outline.nextCursor, undefined);
  assert.ok(outline.sections.length > 0 && outline.sections.length < 600);
  assert.deepEqual(
    outline.sections.map((part: any) => part.anchor),
    sections.slice(0, outline.sections.length).map((part) => part.anchor),
  );
});

const odd = 'docs/a b/é#?%';
const oddUri = 'content://odd/docs/a%20b/%C3%A9%23%3F%25';

test('every visible document is a resource, read as content_get reads it', async (t) => {
  const written = bundle('odd', [{ id: odd }]);
  const host = await start(t, [
    written.source,
    unverified,
    { ...hidden.source, permission: 'content:staff' },
  ]);
  for (const era of eras) {
    const client = await reader(t, host, era);
    assert.ok(client.getServerCapabilities()?.resources, era);
    assert.ok(!client.getServerCapabilities()?.resources?.subscribe, era);
    assert.ok(!client.getServerCapabilities()?.resources?.listChanged, era);
    assert.deepEqual((await client.listResourceTemplates()).resourceTemplates, [], era);

    const { resources, nextCursor } = await client.listResources();
    assert.equal(nextCursor, undefined, era);
    assert.deepEqual(
      resources.map((entry) => [entry.uri, entry._meta?.['subzerodev/untrusted']]),
      [[oddUri, true]],
      era,
    );

    const { contents } = await client.readResource({ uri: oddUri });
    assert.equal(contents.length, 1, era);
    const [entry] = contents as { uri: string; mimeType: string; text: string; _meta: any }[];
    assert.equal(entry!.uri, oddUri);
    assert.equal(entry!.mimeType, 'application/json');
    assert.equal(entry!._meta['subzerodev/untrusted'], true);
    assert.deepEqual(
      JSON.parse(entry!.text),
      await call(client, 'content_get', { source: 'odd', document: odd }),
      era,
    );
  }
  const staff = await reader(t, host, 'auto', 'staff');
  assert.equal((await staff.listResources()).resources.length, 2);
});

test('only the exact URI of a visible document is read', async (t) => {
  const host = await start(t, [
    bundle('odd', [{ id: odd }]).source,
    { ...hidden.source, permission: 'content:staff' },
  ]);
  for (const uri of [
    'content://staff/docs/private',
    'content://nowhere/docs/private',
    'content://odd/docs/none',
    oddUri.replace('%C3%A9', '%c3%a9'),
    oddUri.replace('%20', ' '),
    oddUri.replace('/a%20b/', '%2Fa%20b/'),
    `${oddUri}/`,
    oddUri.replace('content:', 'file:'),
    'content://odd/%E9',
    'content://odd',
  ]) {
    assert.deepEqual(await resourceError(host, 'resources/read', { uri }), notFound, uri);
  }
});

test('resources page by at most 50 and a long one points on to the tool', async (t) => {
  const host = await start(t, [many.source, big.source]);
  const client = await reader(t, host);
  const listed: string[] = [];
  let cursor: string | undefined;
  let next: string | undefined;
  do {
    const { result } = await resource(host, 'resources/list', next === undefined ? {} : { cursor: next });
    assert.ok(result.resources.length <= 50);
    listed.push(...result.resources.map((entry: { uri: string }) => entry.uri));
    next = result.nextCursor;
    cursor ??= next;
    assert.ok(listed.length <= 62);
  } while (next !== undefined);
  assert.ok(cursor, '62 resources are more than one page');
  assert.equal(new Set(listed).size, 62);

  const { contents } = await client.readResource({ uri: 'content://big/docs/big' });
  const { nextCursor } = JSON.parse((contents[0] as { text: string }).text);
  const rest = await call(client, 'content_get', { source: 'big', document: 'docs/big', cursor: nextCursor });
  assert.equal(rest.sections[0].continued, true);

  const refusal = (code: string, category = code) => ({
    code: -32602,
    message: code,
    data: { code, category, retryable: false },
  });
  const catalogue = load('../../contract/vectors/errors.json') as { code: string; category: string }[];
  const category = (code: string) => catalogue.find((entry) => entry.code === code)!.category;
  assert.deepEqual(
    await resourceError(host, 'resources/list', { cursor: 'nonsense' }),
    refusal('cursor_invalid', category('cursor_invalid')),
  );
  await host.replaceContent([guide.source]);
  assert.deepEqual(
    await resourceError(host, 'resources/list', { cursor }),
    refusal('cursor_expired', category('cursor_expired')),
  );
  await host.replaceContent([unverified]);
  for (const [method, params] of [
    ['resources/list', {}],
    ['resources/read', { uri: 'content://draft/docs/guide' }],
  ] as const) {
    const unread = await resourceError(host, method, params);
    assert.deepEqual(
      [unread.code, unread.message, (unread.data as { code: string }).code],
      [-32603, 'source_unverified', 'source_unverified'],
      method,
    );
  }
});

test('a caller without the permission has no resources', async (t) => {
  const host = await start(t, [guide.source]);
  const { result } = await resource(host, 'resources/list', {}, 'outsider');
  assert.deepEqual(result.resources, []);
  const uri = 'content://alpha/docs/guide';
  assert.deepEqual(await resourceError(host, 'resources/read', { uri }, 'outsider'), notFound);
});

test('an endpoint without both resource tools has no resources', async (t) => {
  for (const missing of ['content_list', 'content_get']) {
    const host = await start(t, [guide.source], names.filter((name) => name !== missing));
    for (const era of eras) {
      const client = await reader(t, host, era);
      assert.equal(client.getServerCapabilities()?.resources, undefined, `${missing} ${era}`);
    }
    for (const [method, params] of [
      ['resources/list', {}],
      ['resources/read', { uri: 'content://alpha/docs/guide' }],
    ] as const) {
      const message = await resource(host, method, params);
      assert.ok(message.error && !message.result, `${missing} ${method}`);
    }
  }
});

test('each request is audited as its tool, with nothing that was asked or read', async (t) => {
  const host = await start(t, [guide.source]);
  const client = await reader(t, host);
  await call(client, 'content_search', { query: 'planted' });
  await call(client, 'content_get', { source: 'alpha', document: 'docs/guide' });
  await client.listResources();
  await client.readResource({ uri: 'content://alpha/docs/guide' });
  // Refused reads are requests too.
  for (const uri of ['content://alpha/docs/absent', 'file://alpha/docs/absent']) {
    await resourceError(host, 'resources/read', { uri });
  }
  const audit = await until(host, (events) => (events.audit.length >= 6 ? events.audit : undefined));
  assert.deepEqual(
    audit.map((record) => record.tool),
    ['content_search', 'content_get', 'content_list', 'content_get', 'content_get', 'content_get'],
  );
  assert.ok(audit.slice(0, 4).every((record) => record.outcome === audit[0].outcome));
  assert.ok(audit.slice(4).every((record) => record.outcome !== audit[0].outcome));
  assert.doesNotMatch(JSON.stringify(audit), /planted|docs\/guide|absent|Opening words/i);
});
