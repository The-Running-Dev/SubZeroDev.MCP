// Writes a content bundle as contract/spec/content-bundle.md says, with no implementation's help.

import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { bundleError, canonical } from '../../scripts/contract-checks.ts';
import type { ContentSource } from '../driver.ts';

export interface Section {
  anchor: string | null;
  headingPath: string[];
  level: number;
  text: string;
  links: { text: string; url: string }[];
  codeBlocks: { language: string | null; code: string }[];
}

export interface Page {
  /** `<collection>/…` */
  id: string;
  title?: string;
  tags?: string[];
  language?: string;
  completeness?: 'complete' | 'partial';
  sections?: Section[];
}

export const sha = (data: string) => `sha256:${createHash('sha256').update(data).digest('hex')}`;

export const section = (text: string, extra: Partial<Section> = {}): Section => ({
  anchor: null,
  headingPath: ['Page'],
  level: 1,
  text,
  links: [],
  codeBlocks: [],
  ...extra,
});

/** What the tools must answer about each document, next to the bundle that says it. */
export function bundle(sourceId: string, pages: Page[], verifiedAt = '2026-01-01T00:00:00Z', stale = false) {
  const siteUrl = `https://${sourceId}.test`;
  const files: Record<string, string> = {};
  const documents = pages
    .map((page) => {
      const { id, title = 'Page', tags = [], sections = [section('Words.')] } = page;
      const { language = 'en', completeness = 'complete' } = page;
      const body = canonical({ formatVersion: '1.0', sections });
      const revisionId = sha(body);
      files[revisionId.slice('sha256:'.length)] = body;
      return {
        documentId: id,
        revisionId,
        collection: id.slice(0, id.indexOf('/')),
        title,
        canonicalUrl: `${siteUrl}/${id.split('/').map(encodeURIComponent).join('/')}`,
        language,
        tags,
        state: 'published',
        visibility: 'public',
        completeness,
        sizeBytes: Buffer.byteLength(body),
      };
    })
    .sort((left, right) => (left.documentId < right.documentId ? -1 : 1));
  const hashed = { formatVersion: '1.0', sourceId, siteUrl, baseUrl: '/', locale: 'en', documents };
  const snapshotId = sha(canonical(hashed));
  const manifest = canonical({ ...hashed, snapshotId, build: { generator: 'conformance' } });
  // A case must not pass because a host refused a bundle that no host could read.
  assert.equal(bundleError({ name: sourceId, manifest, documents: files, error: null }), null, sourceId);
  return {
    source: {
      sourceId,
      snapshot: { manifest, documents: files, verifiedAt, stale },
    } satisfies ContentSource,
    snapshotId,
    /** The members every result about one document carries. */
    about(id: string) {
      const found = documents.find((document) => document.documentId === id)!;
      const { documentId, revisionId, canonicalUrl } = found;
      return { sourceId, documentId, revisionId, snapshotId, canonicalUrl, verifiedAt, stale, truncated: false };
    },
    /** The members `content_list` gives for one document. */
    listed(id: string) {
      const { title, collection, language, tags, completeness, sizeBytes } = documents.find(
        (document) => document.documentId === id,
      )!;
      return { ...this.about(id), title, collection, language, tags, completeness, sizeBytes };
    },
  };
}
