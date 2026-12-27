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

/** The manifest's bytes, and each document file's bytes by its hex name. */
export function buildBundle(
  { sourceId, siteUrl, baseUrl, locale, build }: BundleSource,
  documents: BundleDocument[],
): { manifest: string; files: Map<string, string> } {
  const files = new Map<string, string>();
  // The default order of strings is by UTF-16 code unit, which is the order the format asks for.
  const sorted = [...documents].sort((a, b) => (a.documentId < b.documentId ? -1 : 1));
  const entries = sorted.map(({ sections, ...document }, index) => {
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
    return {
      ...document,
      revisionId: `sha256:${name}`,
      language: locale,
      state: 'published',
      visibility: 'public',
      sizeBytes: Buffer.byteLength(file, 'utf8'),
    };
  });
  const hashed = { formatVersion: '1.0', sourceId, siteUrl, baseUrl, locale, documents: entries };
  const snapshotId = `sha256:${hash(canonicalize(hashed))}`;
  return { manifest: canonicalize({ ...hashed, snapshotId, build }), files };
}
