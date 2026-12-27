// Reads a content bundle and accepts it only whole: the checks of contract/spec/content-bundle.md,
// in its order. The shapes below are those of the two bundle schemas, so this package needs no
// JSON Schema validator.

import { canonicalize } from '@subzerodevelopment/mcp-contracts';
import { createHash } from 'node:crypto';

export interface Link {
  text: string;
  url: string;
}

export interface CodeBlock {
  language: string | null;
  code: string;
}

export interface Section {
  anchor: string | null;
  headingPath: string[];
  level: number;
  text: string;
  links: Link[];
  codeBlocks: CodeBlock[];
}

interface Entry {
  documentId: string;
  revisionId: string;
  collection: string;
  title: string;
  canonicalUrl: string;
  language: string;
  tags: string[];
  state: 'published';
  visibility: 'public';
  completeness: 'complete' | 'partial';
  sizeBytes: number;
}

export interface ContentDocument extends Entry {
  sections: Section[];
}

/** A verified bundle. `documents` is in the manifest's order, which is by `documentId`. */
export interface Bundle {
  sourceId: string;
  siteUrl: string;
  baseUrl: string;
  locale: string;
  snapshotId: string;
  documents: ReadonlyMap<string, ContentDocument>;
}

export type BundleErrorCode =
  | 'manifest_invalid'
  | 'bundle_too_large'
  | 'document_order'
  | 'duplicate_document'
  | 'document_id_collection'
  | 'url_outside_site'
  | 'snapshot_mismatch'
  | 'document_missing'
  | 'document_mismatch'
  | 'document_invalid'
  | 'anchor_invalid'
  | 'too_many_sections';

export class BundleError extends Error {
  readonly code: BundleErrorCode;

  constructor(code: BundleErrorCode) {
    super(`The content bundle was refused: ${code}`);
    this.name = 'BundleError';
    this.code = code;
  }
}

/** The bytes of `manifest.json` or `docs/<hex>.json`, or `undefined` when there is no such file. */
export type ReadFile = (path: string) => Promise<Uint8Array | undefined>;

/** The limits of the format, which keep the cost of a bundle and the size of a result bounded. */
export const limits = {
  manifestBytes: 8 * 1024 * 1024,
  documentBytes: 4 * 1024 * 1024,
  bundleBytes: 64 * 1024 * 1024,
  documents: 10_000,
  sections: 100_000,
  tags: 32,
  tag: 128,
  language: 64,
  heading: 512,
  linkText: 512,
  url: 2048,
  path: 512,
} as const;

type Check = (value: unknown) => boolean;

const string =
  (pattern?: string, { min = 0, max = Infinity } = {}): Check =>
  (value) => {
    if (typeof value !== 'string' || value.length < min) return false;
    // Code points are counted only where there is a limit, and never of a string far past it.
    if (max !== Infinity && (value.length > 2 * max || [...value].length > max)) return false;
    return !pattern || new RegExp(pattern, 'u').test(value);
  };
const integer =
  (min: number, max: number): Check =>
  (value) =>
    Number.isInteger(value) && (value as number) >= min && (value as number) <= max;
const one =
  (...values: unknown[]): Check =>
  (value) =>
    values.includes(value);
const list =
  (item: Check, min = 0, max = Infinity): Check =>
  (value) =>
    Array.isArray(value) && value.length >= min && value.length <= max && value.every(item);
/** A closed object: no member it does not name, and every member it does not mark optional. */
const object =
  (members: Record<string, Check>, optional: string[] = []): Check =>
  (value) =>
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).every((name) => Object.hasOwn(members, name)) &&
    Object.entries(members).every(([name, check]) =>
      Object.hasOwn(value, name)
        ? check((value as Record<string, unknown>)[name])
        : optional.includes(name),
    );
const nullable =
  (check: Check): Check =>
  (value) =>
    value === null || check(value);

const end = '(?![\\s\\S])';
const dotSegment = /\/(\.|%2[Ee]){1,2}(?![^/?#])/u;
const noDotSegment =
  (check: Check): Check =>
  (value) =>
    check(value) && !dotSegment.test(value as string);
const digest = string(`^sha256:[0-9a-f]{64}${end}`);
const language = string(`^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*${end}`, { max: limits.language });
const name = string(`^[a-z][a-z0-9-]{0,63}${end}`);
const noCarriageReturn = string(`^[^\\r]*${end}`);

const manifestShape = object({
  formatVersion: one('1.0'),
  sourceId: name,
  siteUrl: string(`^https?://[^\\x00-\\x20\\x7f/?#@\\\\]+${end}`, { max: limits.url }),
  baseUrl: noDotSegment(string(`^/([^\\x00-\\x20\\x7f?#\\\\]*/)?${end}`, { max: limits.path })),
  locale: language,
  snapshotId: digest,
  documents: list(
    object({
      documentId: string(`^[^\\x00-\\x1f\\x7f]+${end}`, { max: 512 }),
      revisionId: digest,
      collection: name,
      title: string(undefined, { min: 1, max: limits.heading }),
      canonicalUrl: noDotSegment(
        string(`^https?://[^\\x00-\\x20\\x7f\\\\]+${end}`, { max: limits.url }),
      ),
      language,
      tags: (value) =>
        list(string(undefined, { min: 1, max: limits.tag }), 0, limits.tags)(value) &&
        new Set(value as string[]).size === (value as string[]).length,
      state: one('published'),
      visibility: one('public'),
      completeness: one('complete', 'partial'),
      sizeBytes: integer(1, limits.documentBytes),
    }),
    0,
    limits.documents,
  ),
  build: object(
    {
      sourceRevision: string(`^[0-9a-f]{7,64}${end}`),
      sourceRevisionTime: string(
        `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})${end}`,
      ),
      generator: string(undefined, { min: 1, max: 200 }),
    },
    ['sourceRevision', 'sourceRevisionTime'],
  ),
});

const documentShape = object({
  formatVersion: one('1.0'),
  sections: list(
    object({
      anchor: nullable(string(undefined, { min: 1, max: limits.heading })),
      headingPath: list(string(undefined, { min: 1, max: limits.heading }), 1, 6),
      level: integer(1, 6),
      text: noCarriageReturn,
      links: list(
        object({
          text: string(undefined, { max: limits.linkText }),
          url: string(
            `^(https?://[^\\x00-\\x20\\x7f/?#\\\\]+([/?#][^\\x00-\\x20\\x7f]*)?|mailto:[^\\x00-\\x20\\x7f]+)${end}`,
            { max: limits.url },
          ),
        }),
      ),
      codeBlocks: list(
        object({ language: nullable(string(undefined, { min: 1 })), code: noCarriageReturn }),
      ),
    }),
    1,
  ),
});

const sha256 = (data: string | Uint8Array) =>
  `sha256:${createHash('sha256').update(data).digest('hex')}`;

/** The value of a file that is JSON in its RFC 8785 form and has the shape. */
function parse(bytes: Uint8Array, shape: Check): unknown {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const value: unknown = JSON.parse(text);
    return canonicalize(value) === text && shape(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

type Manifest = Omit<Bundle, 'documents'> & { documents: Entry[]; build: unknown };

const hex = (revisionId: string) => revisionId.slice('sha256:'.length);
const refuse = (code: BundleErrorCode, failed: boolean) => {
  if (failed) throw new BundleError(code);
};

/**
 * Reads and verifies a bundle. Throws `BundleError` when a check fails; an error of `read` itself
 * passes through, so a caller can tell an unreachable bundle from a bad one.
 */
export async function readBundle(read: ReadFile): Promise<Bundle> {
  const manifestBytes = await read('manifest.json');
  const manifest =
    manifestBytes && manifestBytes.length <= limits.manifestBytes
      ? (parse(manifestBytes, manifestShape) as Manifest | undefined)
      : undefined;
  if (!manifest) throw new BundleError('manifest_invalid');
  const entries = manifest.documents;
  // Before any file is read. A shared file counts for each document that names it.
  refuse(
    'bundle_too_large',
    entries.reduce((sum, entry) => sum + entry.sizeBytes, 0) > limits.bundleBytes,
  );
  const ids = entries.map((entry) => entry.documentId);
  refuse('document_order', ids.some((id, at) => at > 0 && ids[at - 1]! > id));
  refuse('duplicate_document', new Set(ids).size !== ids.length);
  refuse(
    'document_id_collection',
    entries.some((entry) => !entry.documentId.startsWith(`${entry.collection}/`)),
  );
  const site = manifest.siteUrl + manifest.baseUrl;
  refuse('url_outside_site', entries.some((entry) => !entry.canonicalUrl.startsWith(site)));
  const { snapshotId, build: _, ...hashed } = manifest;
  refuse('snapshot_mismatch', sha256(canonicalize({ ...hashed })) !== snapshotId);

  // A file that is not as long as it was declared is not kept, so that what is held stays within the
  // total checked above. The reading goes on, because an absent file is reported first.
  const lengths = new Map<string, Set<number>>();
  for (const { revisionId, sizeBytes } of entries) {
    const revision = hex(revisionId);
    lengths.set(revision, (lengths.get(revision) ?? new Set()).add(sizeBytes));
  }
  const files = new Map<string, Uint8Array>();
  let misdeclared = false;
  for (const [revision, declared] of lengths) {
    const bytes = await read(`docs/${revision}.json`);
    if (!bytes) throw new BundleError('document_missing');
    if (declared.size === 1 && declared.has(bytes.length)) files.set(revision, bytes);
    else misdeclared = true;
  }
  refuse('document_mismatch', misdeclared);
  // Each file is hashed once, however many documents name it.
  const digests = new Map<string, string>();
  const digest = (revision: string) => {
    const found = digests.get(revision) ?? sha256(files.get(revision)!);
    digests.set(revision, found);
    return found;
  };
  refuse(
    'document_mismatch',
    entries.some((entry) => digest(hex(entry.revisionId)) !== entry.revisionId),
  );
  const parsed = new Map(
    [...files].map(([revision, bytes]) => [
      revision,
      parse(bytes, documentShape) as { sections: Section[] } | undefined,
    ]),
  );
  refuse('document_invalid', [...parsed.values()].includes(undefined));
  refuse(
    'anchor_invalid',
    [...parsed.values()].some((file) => {
      const anchors = file!.sections.map((section) => section.anchor);
      const named = anchors.filter((anchor) => anchor !== null);
      return anchors.lastIndexOf(null) > 0 || new Set(named).size !== named.length;
    }),
  );

  // A shared file counts for each document that names it.
  refuse(
    'too_many_sections',
    entries.reduce((sum, entry) => sum + parsed.get(hex(entry.revisionId))!.sections.length, 0) >
      limits.sections,
  );

  const documents = new Map(
    entries.map((entry) => [
      entry.documentId,
      { ...entry, sections: parsed.get(hex(entry.revisionId))!.sections },
    ]),
  );
  const { sourceId, siteUrl, baseUrl, locale } = manifest;
  return { sourceId, siteUrl, baseUrl, locale, snapshotId, documents };
}
