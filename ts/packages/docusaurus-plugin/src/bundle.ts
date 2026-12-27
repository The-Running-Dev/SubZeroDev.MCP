// Assembles a content bundle, version 1: contract/spec/content-bundle.md.
import { createHash } from 'node:crypto';
import { canonicalize } from '@subzerodevelopment/mcp-contracts';
import type { Section } from './extract.ts';

export type BundleDocument = {
  documentId: string;
  collection: string;
  title: string;
  canonicalUrl: string;
  tags: string[];
  completeness: 'complete' | 'partial';
  sections: Section[];
};

export type BundleSource = {
  sourceId: string;
  siteUrl: string;
  baseUrl: string;
  locale: string;
  build: { generator: string; sourceRevision?: string; sourceRevisionTime?: string };
};

const hash = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
const mebibyte = 1024 * 1024;

// A limit of the format, contract/spec/content-bundle.md, that only the site's owner can meet.
function atMost(value: number, limit: number, what: string): void {
  if (value > limit) throw new Error(`${what} is ${value}, over the limit of ${limit}`);
}

/** The manifest's bytes, and each document file's bytes by its hex name. */
export function buildBundle(
  { sourceId, siteUrl, baseUrl, locale, build }: BundleSource,
  documents: BundleDocument[],
): { manifest: string; files: Map<string, string> } {
  const files = new Map<string, string>();
  // The default order of strings is by UTF-16 code unit, which is the order the format asks for.
  const sorted = [...documents].sort((a, b) => (a.documentId < b.documentId ? -1 : 1));
  atMost(sorted.length, 10_000, 'the number of documents');
  atMost([...(siteUrl + baseUrl)].length, 2048, 'the length of the site address');
  atMost([...baseUrl].length, 512, 'the length of the base URL');
  atMost([...locale].length, 64, 'the length of the locale');
  atMost(
    sorted.reduce((sum, document) => sum + document.sections.length, 0),
    100_000,
    'the number of sections',
  );
  let total = 0;
  const entries = sorted.map(({ sections, ...document }, index) => {
    const of = `of "${document.documentId}"`;
    atMost([...document.title].length, 512, `the length of the title ${of}`);
    atMost([...document.canonicalUrl].length, 2048, `the length of the URL ${of}`);
    atMost(document.tags.length, 32, `the number of tags ${of}`);
    for (const tag of document.tags) atMost([...tag].length, 128, `the length of a tag ${of}`);
    // What a reader would refuse fails the build instead.
    if ([...document.documentId].length > 512 || /[\x00-\x1f\x7f]/.test(document.documentId)) {
      throw new Error(`the document ID "${document.documentId}" is too long or has a control character`);
    }
    if (!document.canonicalUrl.startsWith(siteUrl + baseUrl)) {
      throw new Error(`${document.canonicalUrl} is outside ${siteUrl + baseUrl}`);
    }
    if (index > 0 && sorted[index - 1]!.documentId === document.documentId) {
      throw new Error(`two documents have the ID "${document.documentId}"`);
    }
    const file = canonicalize({ formatVersion: '1.0', sections });
    const name = hash(file);
    files.set(name, file);
    const sizeBytes = Buffer.byteLength(file, 'utf8');
    atMost(sizeBytes, 4 * mebibyte, `the size in bytes ${of}`);
    total += sizeBytes;
    atMost(total, 64 * mebibyte, 'the size in bytes of all documents');
    return {
      ...document,
      revisionId: `sha256:${name}`,
      language: locale,
      state: 'published',
      visibility: 'public',
      sizeBytes,
    };
  });
  const hashed = { formatVersion: '1.0', sourceId, siteUrl, baseUrl, locale, documents: entries };
  const snapshotId = `sha256:${hash(canonicalize(hashed))}`;
  const manifest = canonicalize({ ...hashed, snapshotId, build });
  atMost(Buffer.byteLength(manifest, 'utf8'), 8 * mebibyte, 'the size in bytes of the manifest');
  return { manifest, files };
}
