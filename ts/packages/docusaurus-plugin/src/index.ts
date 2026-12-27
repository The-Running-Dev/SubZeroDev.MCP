// A Docusaurus plugin that writes the site's public content to `<outDir>/mcp-content/v1/`.
// It reads the built HTML, so a bundle holds what a reader without a browser is served.
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildBundle, type BundleDocument } from './bundle.ts';
import { collect, type AllContent, type Candidate } from './collect.ts';
import { readPage } from './extract.ts';

export type Options = {
  /** Names this site among the sources a server reads. */
  sourceId: string;
  /** Standalone page routes to include, relative to the base URL. None are included by default. */
  include?: string[];
  /** The commit the site was built from. */
  sourceRevision?: string;
  /** That commit's time, in RFC 3339 form. */
  sourceRevisionTime?: string;
};

/** The parts of Docusaurus's load context that are read. */
export type Context = {
  siteDir: string;
  siteConfig: { url: string };
  i18n: { currentLocale: string };
};

const name = 'docusaurus-plugin-mcp-content';
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  version: string;
};

// Source that renders only in a browser, so the built page holds less than the reader sees.
const browserOnly = /BrowserOnly|<\s*Mermaid\b|^[ \t>]*(`{3,}|~{3,})[ \t]*mermaid\b|^[ \t>]*(`{3,}|~{3,})[^\n]*\slive\b/m;

function check({ sourceId, include = [], sourceRevision, sourceRevisionTime }: Options): void {
  const fail = (reason: string) => {
    throw new Error(`${name}: ${reason}`);
  };
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(sourceId ?? '')) {
    fail('"sourceId" must be lower-case letters, digits and hyphens, starting with a letter');
  }
  if (!Array.isArray(include) || include.some((route) => typeof route !== 'string')) {
    fail('"include" must be a list of routes');
  }
  if (sourceRevision !== undefined && !/^[0-9a-f]{7,64}$/.test(sourceRevision)) {
    fail('"sourceRevision" must be a commit hash');
  }
  if (sourceRevisionTime !== undefined && !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/.test(sourceRevisionTime)) {
    fail('"sourceRevisionTime" must be an RFC 3339 time');
  }
}

const bare = (url: string) => new URL(url).href.replace(/\/$/, '');

export default function mcpContent(context: Context, options: Options) {
  check(options);
  const { sourceId, include = [], sourceRevision, sourceRevisionTime } = options;
  let content: AllContent = {};

  async function read(candidate: Candidate, outDir: string, siteUrl: string, baseUrl: string) {
    const fail = (reason: string): never => {
      throw new Error(`${name}: ${candidate.permalink}: ${reason}`);
    };
    const relative = candidate.permalink.slice(baseUrl.length).replace(/\/$/, '');
    const paths = [...new Set([relative, decodeURI(relative)])].flatMap((path) => [
      join(outDir, path, 'index.html'),
      join(outDir, `${path || 'index'}.html`),
    ]);
    const file = paths.find((path) => existsSync(path)) ?? fail('the build has no HTML file for it');
    const page = readPage(await readFile(file, 'utf8'), candidate.collection);
    if (page.noindex) return undefined;

    const expected = bare(siteUrl + candidate.permalink);
    if (!page.canonical || !URL.canParse(page.canonical) || bare(page.canonical) !== expected) {
      fail(`its canonical URL is not ${expected}`);
    }
    const title = candidate.title || page.heading || fail('it has no title');
    const sections = page.sections(title) ?? fail('no content element was found in it');
    const source = candidate.source?.replace(/^@site/, context.siteDir);
    const partial = page.partial || (!!source && existsSync(source) && browserOnly.test(await readFile(source, 'utf8')));
    return {
      documentId: candidate.documentId,
      collection: candidate.collection,
      title,
      canonicalUrl: new URL(page.canonical!).href,
      tags: candidate.tags,
      completeness: partial ? 'partial' : 'complete',
      sections,
    } satisfies BundleDocument;
  }

  return {
    name,

    async allContentLoaded({ allContent }: { allContent: unknown }): Promise<void> {
      content = allContent as AllContent;
    },

    async postBuild({ outDir, baseUrl }: { outDir: string; baseUrl: string }): Promise<void> {
      const siteUrl = new URL(context.siteConfig.url).origin;
      const base = new URL(baseUrl, siteUrl).pathname;
      const candidates = collect(content, include, baseUrl);
      const documents: BundleDocument[] = [];
      // One at a time, so a large site does not hold every page in memory at once.
      for (const candidate of candidates) {
        const document = await read(candidate, outDir, siteUrl, baseUrl);
        if (document) documents.push(document);
      }

      const { manifest, files } = buildBundle(
        {
          sourceId,
          siteUrl,
          baseUrl: base,
          locale: context.i18n.currentLocale,
          build: {
            generator: `${name}/${version}`,
            ...(sourceRevision !== undefined && { sourceRevision }),
            ...(sourceRevisionTime !== undefined && { sourceRevisionTime }),
          },
        },
        documents,
      );
      const target = join(outDir, 'mcp-content', 'v1');
      // The format allows no files but the bundle's own there.
      if (existsSync(target)) throw new Error(`${name}: the build output already has ${target}`);
      await mkdir(join(target, 'docs'), { recursive: true });
      for (const [hex, file] of files) await writeFile(join(target, 'docs', `${hex}.json`), file, 'utf8');
      await writeFile(join(target, 'manifest.json'), manifest, 'utf8');
      console.log(
        `${name}: wrote ${documents.length} documents, left out ${candidates.length - documents.length} marked noindex`,
      );
    },
  };
}
