// How long a made-up site takes to load, search and list. `npm run build` must run first.
// node scripts/bench-content.ts [documents] [sections per document]

import { contentProvider, indexBundle, readBundle } from '@subzerodevelopment/mcp-content';
import { canonicalize } from '@subzerodevelopment/mcp-contracts';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';

const [pages = 500, perPage = 8] = process.argv.slice(2).map(Number);
const sha = (data: string) => `sha256:${createHash('sha256').update(data).digest('hex')}`;

// The same words every run: a small linear congruential generator.
let seed = 1;
const next = (below: number) => (seed = (seed * 48271) % 2147483647) % below;
const vocabulary = Array.from({ length: 4000 }, (_, at) => `word${at}`);
// Low numbers come up most, as common words do.
const words = (count: number) =>
  Array.from({ length: count }, () => vocabulary[next(next(vocabulary.length) + 1)]).join(' ');

const files = new Map<string, Buffer>();
const documents = Array.from({ length: pages }, (_, page) => {
  const body = canonicalize({
    formatVersion: '1.0',
    sections: Array.from({ length: perPage }, (_, at) => ({
      anchor: at ? `part-${at}` : null,
      headingPath: [words(3)],
      level: 2,
      text: words(150),
      links: [],
      codeBlocks: [],
    })),
  });
  const revisionId = sha(body);
  files.set(`docs/${revisionId.slice(7)}.json`, Buffer.from(body));
  const documentId = `docs/page-${String(page).padStart(6, '0')}`;
  return {
    documentId,
    revisionId,
    collection: 'docs',
    title: words(4),
    canonicalUrl: `https://bench.test/${documentId}`,
    language: 'en',
    tags: [],
    state: 'published',
    visibility: 'public',
    completeness: 'complete',
    sizeBytes: Buffer.byteLength(body),
  };
});
const manifest = {
  formatVersion: '1.0',
  sourceId: 'bench',
  siteUrl: 'https://bench.test',
  baseUrl: '/',
  locale: 'en',
  documents,
};
const whole = { ...manifest, snapshotId: sha(canonicalize(manifest)), build: { generator: 'bench' } };
files.set('manifest.json', Buffer.from(canonicalize(whole)));
const bytes = [...files.values()].reduce((sum, file) => sum + file.length, 0);

function timed<T>(run: () => T): [T, number] {
  const start = performance.now();
  const result = run();
  return [result, performance.now() - start];
}

let start = performance.now();
const bundle = await readBundle(async (path) => files.get(path));
const read = performance.now() - start;
const [, indexed] = timed(() => indexBundle(bundle));

const { handlers } = contentProvider({
  sources: () => [
    { sourceId: 'bench', active: { bundle, verifiedAt: '2026-01-01T00:00:00Z', stale: false } },
  ],
});
const call = { endpoint: 'bench', caller: { permissions: ['content:read'] } };

function percentiles(run: (at: number) => unknown): string {
  const times = Array.from({ length: 200 }, (_, at) => timed(() => run(at))[1]).sort((a, b) => a - b);
  return `p50 ${times[99]!.toFixed(1)} ms, p95 ${times[189]!.toFixed(1)} ms`;
}

console.log(`${pages} documents, ${pages * perPage} sections, ${(bytes / 1e6).toFixed(1)} MB`);
console.log(`node ${process.version}, ${process.platform}`);
console.log(`read and verify ${read.toFixed(0)} ms, index ${indexed.toFixed(0)} ms`);
console.log(`search, 3 words: ${percentiles(() => handlers.content_search({ query: words(3) }, call))}`);
console.log(`list: ${percentiles(() => handlers.content_list({}, call))}`);
console.log(
  `get: ${percentiles((at) => handlers.content_get({ source: 'bench', document: documents[at % pages]!.documentId }, call))}`,
);
console.log(`heap ${(process.memoryUsage().heapUsed / 1e6).toFixed(0)} MB`);
