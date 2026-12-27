// The contract's schemas and the reader checks of its content bundle, for tests. It has its own small
// canonical form, so it does not depend on an implementation.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';

export const contract = new URL('../contract/', import.meta.url);
export const read = (path: string) => JSON.parse(readFileSync(new URL(path, contract), 'utf8'));

export const ajv = new Ajv2020({ strict: true, ownProperties: true });
for (const file of readdirSync(new URL('schema/v1/', contract)).sort()) {
  ajv.addSchema(read(`schema/v1/${file}`));
}
export const schema = (name: string) => {
  const validate = ajv.getSchema(`urn:subzerodev:mcp:v1:${name}`);
  assert.ok(validate, name);
  return validate;
};

export const canonical = (value: unknown): string => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const object = value as Record<string, unknown>;
  const members = Object.keys(object)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(object[key])}`);
  return `{${members.join(',')}}`;
};

// Whether a parsed value has an RFC 8785 form.
export const wellFormed = (value: unknown): boolean => {
  if (typeof value === 'string') return !/\p{Surrogate}/u.test(value);
  if (typeof value === 'number') return Number.isFinite(value);
  if (value === null || typeof value !== 'object') return true;
  return Object.entries(value).every(([key, item]) => wellFormed(key) && wellFormed(item));
};

export const duplicates = (values: string[]) => new Set(values).size !== values.length;

type Manifest = {
  siteUrl: string;
  baseUrl: string;
  snapshotId: string;
  build?: unknown;
  documents: { documentId: string; collection: string; canonicalUrl: string; revisionId: string; sizeBytes: number }[];
};
type Section = { anchor: string | null };
type File = string | { base64: string };
export type Bundle = { name: string; manifest: string; documents: Record<string, File>; error: string | null };

const bytes = (file: File) =>
  typeof file === 'string' ? Buffer.from(file, 'utf8') : Buffer.from(file.base64, 'base64');
const sha256 = (data: string | Buffer) => `sha256:${createHash('sha256').update(data).digest('hex')}`;

// A file's value, if the file is JSON in its canonical form.
const canonicalFile = (file: File): unknown => {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes(file));
    const value: unknown = JSON.parse(text);
    return wellFormed(value) && canonical(value) === text ? value : undefined;
  } catch {
    return undefined;
  }
};

// The reader checks of spec/content-bundle.md, in its order.
export const bundleError = ({ manifest: text, documents: files }: Bundle): string | null => {
  const manifest = canonicalFile(text) as Manifest;
  const valid =
    manifest !== undefined && bytes(text).length <= 8 * 1024 * 1024 && schema('content-manifest')(manifest) === true;
  const documents = valid ? manifest.documents : [];
  const ids = documents.map((item) => item.documentId);
  const hex = (revisionId: string) => revisionId.slice('sha256:'.length);
  const read = () =>
    documents.map((item) => canonicalFile(files[hex(item.revisionId)]!) as { sections: Section[] });
  const checks: [string, () => boolean][] = [
    ['manifest_invalid', () => !valid],
    ['bundle_too_large', () => documents.reduce((sum, d) => sum + d.sizeBytes, 0) > 64 * 1024 * 1024],
    ['document_order', () => ids.some((id, at) => at > 0 && ids[at - 1]! > id)],
    ['duplicate_document', () => duplicates(ids)],
    ['document_id_collection', () => documents.some((d) => !d.documentId.startsWith(`${d.collection}/`))],
    ['url_outside_site', () => documents.some((d) => !d.canonicalUrl.startsWith(manifest.siteUrl + manifest.baseUrl))],
    [
      'snapshot_mismatch',
      () => {
        const { snapshotId, build: _, ...hashed } = manifest;
        return sha256(canonical(hashed)) !== snapshotId;
      },
    ],
    ['document_missing', () => documents.some((d) => !Object.hasOwn(files, hex(d.revisionId)))],
    [
      'document_mismatch',
      () =>
        documents.some((d) => {
          const data = bytes(files[hex(d.revisionId)]!);
          return data.length !== d.sizeBytes || sha256(data) !== d.revisionId;
        }),
    ],
    ['document_invalid', () => read().some((file) => file === undefined || !schema('content-document')(file))],
    [
      'anchor_invalid',
      () =>
        read().some(({ sections }) => {
          const anchors = sections.map((section) => section.anchor);
          return anchors.lastIndexOf(null) > 0 || duplicates(anchors.filter((anchor) => anchor !== null));
        }),
    ],
    ['too_many_sections', () => read().reduce((sum, file) => sum + file.sections.length, 0) > 100_000],
  ];
  const documented = readFileSync(new URL('spec/content-bundle.md', contract), 'utf8');
  assert.deepEqual(
    checks.map(([code]) => code),
    [...documented.matchAll(/^\| `([a-z_]+)` \|/gm)].map((match) => match[1]),
  );
  return checks.find(([, fails]) => fails())?.[0] ?? null;
};
