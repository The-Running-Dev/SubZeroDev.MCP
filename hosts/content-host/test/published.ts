// The files of a content bundle, for the host's tests.

import { canonicalize } from '@subzerodevelopment/mcp-contracts';
import { createHash } from 'node:crypto';

const sha = (data: string) => `sha256:${createHash('sha256').update(data).digest('hex')}`;
export const site = 'https://docs.test';

/** The files of a bundle holding one page for each entry, written as a writer writes them. */
export function published(pages: Record<string, string>, over: Record<string, unknown> = {}) {
  const files = new Map<string, string>();
  const documents = Object.keys(pages)
    .sort()
    .map((documentId) => {
      const section = {
        anchor: null,
        headingPath: ['Top'],
        level: 1,
        text: pages[documentId],
        links: [],
        codeBlocks: [],
      };
      const body = canonicalize({ formatVersion: '1.0', sections: [section] });
      const revisionId = sha(body);
      files.set(`docs/${revisionId.slice(7)}.json`, body);
      return {
        documentId,
        revisionId,
        collection: documentId.split('/')[0]!,
        title: documentId,
        canonicalUrl: `${site}/${documentId}`,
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
    sourceId: 'product',
    siteUrl: site,
    baseUrl: '/',
    locale: 'en',
    documents,
    ...over,
  };
  const snapshotId = sha(canonicalize(manifest));
  const whole = { ...manifest, snapshotId, build: { generator: 'test' } };
  files.set('manifest.json', canonicalize(whole));
  return { files, snapshotId };
}
