// The ways a build is refused. The fixture site covers a build that works.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { buildBundle } from './bundle.ts';
import mcpContent from './index.ts';

const context = { siteDir: 'site', siteConfig: { url: 'https://example.test' }, i18n: { currentLocale: 'en' } };
const html = (canonical: string) =>
  `<html><head><link rel="canonical" href="${canonical}"></head><body><main><h1>A</h1><div class="theme-doc-markdown"></div></main></body></html>`;
const doc = (id: string) => ({ id, title: 'A', permalink: '/docs/a' });

async function build(t: TestContext, docs: object[], pages: Record<string, string>, include: string[] = []) {
  const outDir = mkdtempSync(join(tmpdir(), 'mcp-plugin-'));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));
  for (const [path, content] of Object.entries(pages)) {
    mkdirSync(join(outDir, path, '..'), { recursive: true });
    writeFileSync(join(outDir, path), content);
  }
  const plugin = mcpContent(context, { sourceId: 'test', include });
  await plugin.allContentLoaded({
    allContent: {
      'docusaurus-plugin-content-docs': { default: { loadedVersions: [{ isLast: true, docs }] } },
    },
  });
  await plugin.postBuild({ outDir, baseUrl: '/' });
  return outDir;
}

const good = { 'docs/a/index.html': html('https://example.test/docs/a/') };

test('a page in a directory is read, and its bundle written', async (t) => {
  const outDir = await build(t, [doc('a')], good);
  const manifest = JSON.parse(readFileSync(join(outDir, 'mcp-content/v1/manifest.json'), 'utf8'));
  assert.equal(manifest.documents[0].documentId, 'docs/a');
});

test('an included page that was not built fails the build', async (t) => {
  await assert.rejects(build(t, [doc('a')], {}), /no HTML file/);
});

test('a canonical URL that is not the page fails the build', async (t) => {
  const pages = { 'docs/a.html': html('https://elsewhere.test/docs/a') };
  await assert.rejects(build(t, [doc('a')], pages), /canonical URL/);
});

test('a repeated document ID fails the build', async (t) => {
  await assert.rejects(build(t, [doc('a'), doc('a')], good), /two documents have the ID "docs\/a"/);
});

test('an included route that is not a page fails the build', async (t) => {
  await assert.rejects(build(t, [], {}, ['missing']), /"missing" is not a standalone page/);
});

test('a bundle that is already in the output fails the build', async (t) => {
  const pages = { ...good, 'mcp-content/v1/other.json': '{}' };
  await assert.rejects(build(t, [doc('a')], pages), /already has/);
});

test('bad options are refused', () => {
  assert.throws(() => mcpContent(context, { sourceId: 'Not valid' }), /sourceId/);
  assert.throws(() => mcpContent(context, { sourceId: 'a', sourceRevision: 'main' }), /sourceRevision/);
});

test('a bundle past a limit of the whole is not written', () => {
  const source = { sourceId: 'a', siteUrl: 'https://a.test', baseUrl: '/', locale: 'en', build: { generator: 'g' } };
  const page = {
    documentId: 'docs/a',
    collection: 'docs',
    title: 'A',
    canonicalUrl: 'https://a.test/docs/a',
    tags: [],
    completeness: 'complete' as const,
    sections: Array.from({ length: 100_001 }, (_, at) => (
      { anchor: `${at}`, headingPath: ['A'], level: 2, text: '', links: [], codeBlocks: [] }
    )),
  };
  assert.throws(() => buildBundle(source, [page]), /number of sections is 100001/);
  const locale = `en${'-abcdefgh'.repeat(7)}`;
  assert.throws(() => buildBundle({ ...source, locale }, []), /length of the locale is 65/);
});
