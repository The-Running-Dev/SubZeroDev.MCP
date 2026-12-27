// Checks the contract's schemas and vectors against each other. It has its own small canonical
// form and integer rule, so it does not depend on an implementation.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Ajv2020, type AnySchema } from 'ajv/dist/2020.js';

const contract = new URL('../contract/', import.meta.url);
const read = (path: string) => JSON.parse(readFileSync(new URL(path, contract), 'utf8'));
const vectors = <T>(name: string) => read(`vectors/${name}.json`) as T[];

const ajv = new Ajv2020({ strict: true, ownProperties: true });
for (const file of readdirSync(new URL('schema/v1/', contract)).sort()) {
  ajv.addSchema(read(`schema/v1/${file}`));
}
const schema = (name: string) => {
  const validate = ajv.getSchema(`urn:subzerodev:mcp:v1:${name}`);
  assert.ok(validate, name);
  return validate;
};

const canonical = (value: unknown): string => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const object = value as Record<string, unknown>;
  const members = Object.keys(object)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(object[key])}`);
  return `{${members.join(',')}}`;
};

test('every schema compiles', () => {
  const names = ['profile', 'provider', 'endpoint-config', 'error', 'content-manifest', 'content-document'];
  for (const name of names) schema(name);
});

test('profile vectors', () => {
  for (const item of vectors<{ name: string; schema: unknown; valid: boolean }>('profile')) {
    assert.equal(schema('profile')(item.schema), item.valid, item.name);
  }
});

type SchemaNode = { type?: string; properties?: Record<string, SchemaNode>; items?: SchemaNode };
// The one rule JSON Schema does not state: an integer stays within ±(2^53 − 1).
const integersInRange = (node: SchemaNode, value: unknown): boolean => {
  if (node.type === 'integer') return Number.isSafeInteger(value);
  if (node.items && Array.isArray(value)) {
    return value.every((item) => integersInRange(node.items!, item));
  }
  return Object.entries(node.properties ?? {}).every(
    ([key, child]) =>
      typeof value !== 'object' ||
      value === null ||
      !Object.hasOwn(value, key) ||
      integersInRange(child, (value as Record<string, unknown>)[key]),
  );
};

// Whether a parsed value has an RFC 8785 form.
const wellFormed = (value: unknown): boolean => {
  if (typeof value === 'string') return !/\p{Surrogate}/u.test(value);
  if (typeof value === 'number') return Number.isFinite(value);
  if (value === null || typeof value !== 'object') return true;
  return Object.entries(value).every(([key, item]) => wellFormed(key) && wellFormed(item));
};

test('validation vectors', () => {
  const plain = new Ajv2020({ strict: false, ownProperties: true });
  type Case = { name: string; schema: SchemaNode; instance: unknown; valid: boolean };
  for (const item of vectors<Case>('validation')) {
    assert.ok(schema('profile')(item.schema), `${item.name}: schema outside the profile`);
    const validate = plain.compile(item.schema as AnySchema);
    const valid =
      wellFormed(item.instance) &&
      validate(item.instance) === true &&
      integersInRange(item.schema, item.instance);
    assert.equal(valid, item.valid, item.name);
  }
});

test('canonicalization vectors', () => {
  type Case = { name: string; input: string; canonical: string };
  for (const item of vectors<Case>('canonicalization')) {
    assert.equal(canonical(JSON.parse(item.input)), item.canonical, item.name);
  }
});

test('digest vectors', () => {
  type Case = { name: string; tools: Tool[]; canonical: string; digest: string };
  for (const item of vectors<Case>('digest')) {
    const descriptor = {
      contractVersion: '1.0',
      provider: { id: 'fixture', title: 'Fixture' },
      tools: item.tools,
    };
    assert.ok(schema('provider')(descriptor), `${item.name}: ${ajv.errorsText(schema('provider').errors)}`);
    const visible = [...item.tools]
      .sort((a, b) => (a.name < b.name ? -1 : 1))
      .map(({ name, title, description, inputSchema, outputSchema, effect, output }) => ({
        name,
        title,
        description,
        inputSchema,
        outputSchema,
        effect,
        untrusted: (output as { untrusted: boolean }).untrusted,
      }));
    assert.equal(canonical(visible), item.canonical, item.name);
    const digest = createHash('sha256').update(item.canonical, 'utf8').digest('hex');
    assert.equal(`sha256:${digest}`, item.digest, item.name);
  }
});

test('error vectors give valid errors', () => {
  type Case = { code: string; category: string; retryable: boolean };
  const codes = vectors<Case>('errors');
  assert.equal(new Set(codes.map((item) => item.code)).size, codes.length);
  for (const item of codes) {
    assert.ok(schema('error')({ error: { ...item, correlationId: 'c-1' } }), item.code);
  }
});

type Tool = Record<string, unknown> & { name: string };
type Provider = { provider: { id: string }; tools: Tool[] };
type Endpoint = {
  id: string;
  path: string;
  access?: { mode?: string };
  providers: string[];
  expose: string[];
  allowWrites?: string[];
};
type Setup = { config: { endpoints: Endpoint[] }; providers: Provider[]; handlers: string[] };

const duplicates = (values: string[]) => new Set(values).size !== values.length;

// The startup checks of spec/configuration.md, in its order.
const startupError = ({ config, providers, handlers }: Setup): string | null => {
  const root = ajv.getSchema('urn:subzerodev:mcp:v1:provider#/$defs/rootSchema')!;
  const endpoints = config.endpoints;
  const tools = providers.flatMap((item) => item.tools);
  const offered = (endpoint: Endpoint) =>
    providers
      .filter((item) => endpoint.providers.includes(item.provider.id))
      .flatMap((item) => item.tools);
  const exposed = (endpoint: Endpoint) =>
    offered(endpoint).filter((tool) => endpoint.expose.includes(tool.name));
  const writes = (endpoint: Endpoint) => exposed(endpoint).filter((tool) => tool.effect === 'write');
  const checks: [string, () => boolean][] = [
    ['access_mode_missing', () => endpoints.some((e) => e.access === undefined || (e.access !== null && !('mode' in e.access)))],
    ['config_invalid', () => !schema('endpoint-config')(config)],
    ['duplicate_endpoint', () => duplicates(endpoints.map((e) => e.id)) || duplicates(endpoints.map((e) => e.path))],
    ['permission_missing', () => tools.some((tool) => !('permission' in tool))],
    ['schema_outside_profile', () => tools.some((tool) => ['inputSchema', 'outputSchema'].some((key) => key in tool && !root(tool[key])))],
    ['descriptor_invalid', () => providers.some((item) => !schema('provider')(item) || !wellFormed(item))],
    ['duplicate_provider', () => duplicates(providers.map((item) => item.provider.id))],
    ['unknown_provider', () => endpoints.some((e) => e.providers.some((id) => !providers.some((item) => item.provider.id === id)))],
    ['duplicate_tool_name', () => endpoints.some((e) => duplicates(offered(e).map((tool) => tool.name)))],
    ['unknown_tool', () => endpoints.some((e) => [...e.expose, ...(e.allowWrites ?? [])].some((name) => !offered(e).some((tool) => tool.name === name)))],
    ['write_tool_on_public_endpoint', () => endpoints.some((e) => e.access?.mode === 'public' && writes(e).length > 0)],
    ['write_not_enabled', () => endpoints.some((e) => writes(e).some((tool) => !e.allowWrites?.includes(tool.name)))],
    ['handler_missing', () => endpoints.some((e) => exposed(e).some((tool) => !handlers.includes(tool.name)))],
  ];
  const documented = readFileSync(new URL('spec/configuration.md', contract), 'utf8');
  assert.deepEqual(
    checks.map(([code]) => code),
    [...documented.matchAll(/^\| `([a-z_]+)` \|/gm)].map((match) => match[1]),
  );
  return checks.find(([, fails]) => fails())?.[0] ?? null;
};

test('startup vectors', () => {
  const cases = vectors<Setup & { name: string; error: string | null }>('startup');
  for (const item of cases) assert.equal(startupError(item), item.error, item.name);
});

test('Host and Origin vectors', () => {
  type Case = {
    name: string;
    allowedHosts?: string[];
    allowedOrigins?: string[];
    host: string;
    origin?: string;
    accepted: boolean;
  };
  for (const item of vectors<Case>('http')) {
    const name = item.host.toLowerCase().replace(/:\d+$/, '');
    const hostOk = (item.allowedHosts ?? ['localhost', '127.0.0.1', '[::1]']).includes(name);
    const originOk =
      item.origin === undefined ||
      (item.allowedOrigins ?? []).includes(item.origin.toLowerCase());
    assert.equal(hostOk && originOk, item.accepted, item.name);
  }
});

type Manifest = {
  siteUrl: string;
  baseUrl: string;
  snapshotId: string;
  build?: unknown;
  documents: { documentId: string; collection: string; canonicalUrl: string; revisionId: string; sizeBytes: number }[];
};
type Section = { anchor: string | null };
type File = string | { base64: string };
type Bundle = { name: string; manifest: string; documents: Record<string, File>; error: string | null };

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
const bundleError = ({ manifest: text, documents: files }: Bundle): string | null => {
  const manifest = canonicalFile(text) as Manifest;
  const valid = manifest !== undefined && schema('content-manifest')(manifest) === true;
  const documents = valid ? manifest.documents : [];
  const ids = documents.map((item) => item.documentId);
  const hex = (revisionId: string) => revisionId.slice('sha256:'.length);
  const read = () =>
    documents.map((item) => canonicalFile(files[hex(item.revisionId)]!) as { sections: Section[] });
  const checks: [string, () => boolean][] = [
    ['manifest_invalid', () => !valid],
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
  ];
  const documented = readFileSync(new URL('spec/content-bundle.md', contract), 'utf8');
  assert.deepEqual(
    checks.map(([code]) => code),
    [...documented.matchAll(/^\| `([a-z_]+)` \|/gm)].map((match) => match[1]),
  );
  return checks.find(([, fails]) => fails())?.[0] ?? null;
};

test('bundle vectors', () => {
  const cases = vectors<Bundle>('bundle');
  for (const item of cases) assert.equal(bundleError(item), item.error, item.name);
  // Every code has a case.
  const documented = readFileSync(new URL('spec/content-bundle.md', contract), 'utf8');
  for (const [, code] of documented.matchAll(/^\| `([a-z_]+)` \|/gm)) {
    assert.ok(cases.some((item) => item.error === code), code);
  }
});
