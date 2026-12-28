// The five content tools of contract/spec/content-tools.md, as a provider a server can install.

import {
  canonicalize,
  ToolError,
  type JsonSchema,
  type ProviderDescriptor,
  type ToolDescriptor,
} from '@subzerodevelopment/mcp-contracts';
import { createHash } from 'node:crypto';
import type { Bundle, ContentDocument, Section } from './bundle.ts';
import { bm25Search, excerpter, type Search } from './search.ts';

/** A configured source. `active` is absent until a snapshot is verified, or once it is too old. */
export interface SourceState {
  sourceId: string;
  active?: { bundle: Bundle; verifiedAt: string; stale: boolean } | undefined;
}

export interface ContentCall {
  endpoint: string;
  caller: { permissions: readonly string[]; subject?: string; tenant?: string };
}

export interface ContentOptions {
  /** Read once for each call, so one call sees one set of snapshots. */
  sources: () => readonly SourceState[];
  /** Which sources a caller may know of. Absent, every source. */
  visible?: (sourceId: string, call: ContentCall) => boolean;
  search?: Search;
}

const maxResultBytes = 65536;
const defaultPage = 10;

const string = { type: 'string' };
const boolean = { type: 'boolean' };
const integer = { type: 'integer' };
const array = (items: JsonSchema) => ({ type: 'array', items });
const object = (properties: Record<string, JsonSchema>, optional: string[] = []): JsonSchema => ({
  type: 'object',
  properties,
  required: Object.keys(properties).filter((name) => !optional.includes(name)),
  additionalProperties: false,
});
const text = (maxLength: number) => ({ type: 'string', minLength: 1, maxLength });

const provenance = {
  sourceId: string,
  documentId: string,
  revisionId: string,
  snapshotId: string,
  canonicalUrl: string,
  verifiedAt: string,
  stale: boolean,
  truncated: boolean,
};
const completeness = { type: 'string', enum: ['complete', 'partial'] };
const heading = { anchor: string, headingPath: array(string), level: integer };

const paging = {
  cursor: text(200),
  limit: { type: 'integer', minimum: 1, maximum: 50, default: defaultPage },
};
const filters = { source: text(64), collection: text(64), tag: text(512) };
const oneDocument = { source: text(64), document: text(512), revision: text(71) };

const tool = (
  name: string,
  title: string,
  description: string,
  inputSchema: JsonSchema,
  outputSchema: JsonSchema,
): ToolDescriptor => ({
  name,
  title,
  description,
  inputSchema,
  outputSchema,
  effect: 'read',
  permission: 'content:read',
  output: { untrusted: true },
  limits: { timeoutMs: 5000, maxResultBytes },
});

export const contentDescriptor: ProviderDescriptor = {
  contractVersion: '1.0',
  provider: { id: 'content', title: 'Published content' },
  tools: [
    tool(
      'content_sources',
      'List content sources',
      'Lists the published sites that can be read, with their active snapshot and freshness.',
      object({}),
      object({
        sources: array(
          object(
            {
              sourceId: string,
              available: boolean,
              snapshotId: string,
              siteUrl: string,
              baseUrl: string,
              locale: string,
              documentCount: integer,
              verifiedAt: string,
              stale: boolean,
            },
            ['snapshotId', 'siteUrl', 'baseUrl', 'locale', 'documentCount', 'verifiedAt', 'stale'],
          ),
        ),
      }),
    ),
    tool(
      'content_list',
      'List documents',
      'Lists published documents, optionally by source, collection or tag.',
      object({ ...filters, ...paging }, ['source', 'collection', 'tag', 'cursor', 'limit']),
      object(
        {
          documents: array(
            object({
              ...provenance,
              title: string,
              collection: string,
              language: string,
              tags: array(string),
              completeness,
              sizeBytes: integer,
            }),
          ),
          nextCursor: string,
        },
        ['nextCursor'],
      ),
    ),
    tool(
      'content_search',
      'Search published content',
      'Searches the sections of published documents by words and returns excerpts.',
      object({ query: text(512), ...filters, ...paging }, [
        'source',
        'collection',
        'tag',
        'cursor',
        'limit',
      ]),
      object(
        {
          hits: array(
            object({ ...provenance, title: string, ...heading, excerpt: string }, ['anchor']),
          ),
          nextCursor: string,
        },
        ['nextCursor'],
      ),
    ),
    tool(
      'content_sections',
      'Outline a document',
      'Lists the sections of one published document.',
      object(oneDocument, ['revision']),
      object({
        ...provenance,
        title: string,
        completeness,
        sections: array(object({ ...heading, length: integer }, ['anchor'])),
      }),
    ),
    tool(
      'content_get',
      'Read a document',
      'Returns the text of one published document, or of some of its sections, a page at a time.',
      object(
        {
          ...oneDocument,
          anchors: { type: 'array', minItems: 1, maxItems: 50, items: text(1024) },
          cursor: paging.cursor,
        },
        ['revision', 'anchors', 'cursor'],
      ),
      object(
        {
          ...provenance,
          title: string,
          completeness,
          sections: array(
            object(
              {
                ...heading,
                continued: boolean,
                text: string,
                links: array(object({ text: string, url: string })),
              },
              ['anchor'],
            ),
          ),
          nextCursor: string,
        },
        ['nextCursor'],
      ),
    ),
  ],
};

type Active = { sourceId: string } & NonNullable<SourceState['active']>;
type Args = Record<string, string | undefined> & { anchors?: string[]; limit?: never };

const bytes = (value: unknown) => Buffer.byteLength(canonicalize(value));
const hash = (value: unknown) =>
  createHash('sha256').update(canonicalize(value)).digest('base64url').slice(0, 22);
const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

const provenanceOf = (source: Active, document: ContentDocument, truncated: boolean) => ({
  sourceId: source.sourceId,
  documentId: document.documentId,
  revisionId: document.revisionId,
  snapshotId: source.bundle.snapshotId,
  canonicalUrl: document.canonicalUrl,
  verifiedAt: source.verifiedAt,
  stale: source.stale,
  truncated,
});

const headingOf = ({ anchor, headingPath, level }: Section) => ({
  ...(anchor === null ? {} : { anchor }),
  headingPath,
  level,
});

/**
 * A cursor holds a position, the request it belongs to and the snapshots it was made from. It grants
 * nothing: every call applies visibility again, so a changed cursor only moves within the result.
 */
function cursor(name: string, args: Args, sources: Active[], size: number) {
  const { cursor: given, limit: _, ...request } = args;
  const q = hash([name, request]);
  const s = hash(sources.map((source) => [source.sourceId, source.bundle.snapshotId]));
  let position = new Array<number>(size).fill(0);
  if (given !== undefined) {
    let read: { p?: unknown; q?: unknown; s?: unknown } | null;
    try {
      read = JSON.parse(Buffer.from(given, 'base64url').toString('utf8'));
    } catch {
      throw new ToolError('cursor_invalid');
    }
    const { p } = read ?? {};
    if (
      read?.q !== q ||
      typeof read.s !== 'string' ||
      !Array.isArray(p) ||
      p.length !== size ||
      !p.every((value) => Number.isSafeInteger(value) && value >= 0)
    ) {
      throw new ToolError('cursor_invalid');
    }
    if (read.s !== s) throw new ToolError('cursor_expired');
    position = p;
  }
  return {
    position,
    next: (...p: number[]) => Buffer.from(JSON.stringify({ p, q, s })).toString('base64url'),
  };
}

/** The items from `from` that fit in a page: at most `limit`, and at least one when any is left. */
function page<T>(
  from: number,
  to: number,
  limit: number,
  item: (at: number) => T,
  // Room for the cursor and the object around the items.
  room = maxResultBytes - 1024,
): T[] {
  const items: T[] = [];
  for (let at = from; at < to && items.length < limit; at++) {
    const next = item(at);
    room -= bytes(next) + 1;
    if (room < 0 && items.length) break;
    items.push(next);
  }
  return items;
}

/** The longest start of `value` that `fits`, never ending inside a surrogate pair. */
function longest(value: string, fits: (start: string) => boolean): string {
  const cut = (length: number) =>
    value.slice(0, /[\uD800-\uDBFF]/.test(value.charAt(length - 1)) ? length - 1 : length);
  let low = 0;
  // No character takes less than a byte.
  let high = Math.min(value.length, maxResultBytes);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(cut(middle))) low = middle;
    else high = middle - 1;
  }
  return cut(low);
}

const resourcePattern = /^content:\/\/([a-z][a-z0-9-]{0,63})\/(.+)$/s;

const resourceUri = (sourceId: string, documentId: string) =>
  `content://${sourceId}/${documentId.split('/').map(encodeURIComponent).join('/')}`;

/** The arguments of `content_get` for a URI written exactly as `resourceUri` writes it. */
function readArgs(uri: string): { source: string; document: string } | undefined {
  const [, source, path] = resourcePattern.exec(uri) ?? [];
  if (source === undefined || path === undefined) return undefined;
  try {
    const document = path.split('/').map(decodeURIComponent).join('/');
    return resourceUri(source, document) === uri ? { source, document } : undefined;
  } catch {
    return undefined;
  }
}

/** Every document as a resource, listed by `content_list` and read by `content_get`. */
const resources = {
  list: {
    tool: 'content_list',
    args: (cursor: string | undefined) => ({
      limit: 50,
      ...(cursor === undefined ? {} : { cursor }),
    }),
    page: (result: Record<string, unknown>) => {
      const { documents, nextCursor } = result as {
        documents: { sourceId: string; documentId: string; title: string }[];
        nextCursor?: string;
      };
      return {
        resources: documents.map(({ sourceId, documentId, title }) => ({
          uri: resourceUri(sourceId, documentId),
          name: documentId,
          title,
          mimeType: 'application/json',
        })),
        ...(nextCursor === undefined ? {} : { nextCursor }),
      };
    },
  },
  read: { tool: 'content_get', args: readArgs },
};

export function contentProvider({ sources, visible, search = bm25Search }: ContentOptions) {
  /** The sources this caller may know of, in a fixed order. */
  const known = (call: ContentCall) =>
    sources()
      .filter((source) => !visible || visible(source.sourceId, call))
      .sort((left, right) => compare(left.sourceId, right.sourceId));

  // A bundle of another source is not this source's snapshot.
  const active = ({ sourceId, active }: SourceState): Active | undefined =>
    active && active.bundle.sourceId === sourceId ? { sourceId, ...active } : undefined;

  /**
   * The verified sources a request reads. A source the caller may not know of is answered like one
   * that does not exist.
   */
  function select(call: ContentCall, requested: string | undefined) {
    const all = known(call);
    const verified = all.flatMap((source) => active(source) ?? []);
    if (requested === undefined) {
      if (all.length && !verified.length) throw new ToolError('source_unverified');
      return { verified, chosen: verified };
    }
    const source = all.find((item) => item.sourceId === requested);
    if (!source) throw new ToolError('not_found');
    const chosen = verified.filter((item) => item.sourceId === requested);
    if (!chosen.length) throw new ToolError('source_unverified');
    return { verified, chosen };
  }

  const matches = (document: ContentDocument, { collection, tag }: Args) =>
    (collection === undefined || document.collection === collection) &&
    (tag === undefined || document.tags.includes(tag));

  /** The one document a request names, at the revision it asks for. */
  function find(name: string, args: Args, call: ContentCall, positions: number) {
    const [source] = select(call, args.source).chosen as [Active];
    const at = cursor(name, args, [source], positions);
    const document = source.bundle.documents.get(args.document!);
    if (!document) throw new ToolError('not_found');
    if (args.revision !== undefined && args.revision !== document.revisionId) {
      throw new ToolError('revision_unavailable');
    }
    return { source, document, at };
  }

  const handlers = {
    content_sources: (_: unknown, call: ContentCall) => ({
      sources: known(call).map((source) => {
        const found = active(source);
        if (!found) return { sourceId: source.sourceId, available: false };
        const { bundle, verifiedAt, stale } = found;
        const { snapshotId, siteUrl, baseUrl, locale } = bundle;
        return {
          sourceId: source.sourceId,
          available: true,
          snapshotId,
          siteUrl,
          baseUrl,
          locale,
          documentCount: bundle.documents.size,
          verifiedAt,
          stale,
        };
      }),
    }),

    content_list: (input: Record<string, unknown>, call: ContentCall) => {
      const args = input as Args;
      const { verified, chosen } = select(call, args.source);
      const at = cursor('content_list', args, chosen, 1);
      const found = chosen.flatMap((source) =>
        [...source.bundle.documents.values()]
          .filter((document) => matches(document, args))
          .map((document) => ({ source, document })),
      );
      const from = at.position[0]!;
      const documents = page(from, found.length, Number(input.limit ?? defaultPage), (index) => {
        const { source, document } = found[index]!;
        const { title, collection, language, tags, completeness, sizeBytes } = document;
        return {
          ...provenanceOf(source, document, false),
          title,
          collection,
          language,
          tags,
          completeness,
          sizeBytes,
        };
      });
      const end = from + documents.length;
      return { documents, ...(end < found.length ? { nextCursor: at.next(end) } : {}) };
    },

    content_search: (input: Record<string, unknown>, call: ContentCall) => {
      const args = input as Args;
      const query = args.query!;
      const { verified, chosen } = select(call, args.source);
      const at = cursor('content_search', args, verified, 1);
      // Scores count every visible source, so a filter removes hits and never reorders them.
      const found = search(
        verified.map((source) => source.bundle),
        query,
      ).flatMap((hit) => {
        const source = chosen.find((item) => item.sourceId === hit.sourceId);
        const document = source?.bundle.documents.get(hit.documentId);
        if (!source || !document || !matches(document, args)) return [];
        return [{ source, document, section: document.sections[hit.section]! }];
      });
      const from = at.position[0]!;
      // Documents that share a file share its sections, and an excerpt of one is that of all.
      const excerptOf = excerpter(query);
      const excerpts = new Map<Section, ReturnType<typeof excerptOf>>();
      const hits = page(from, found.length, Number(input.limit ?? defaultPage), (index) => {
        const { source, document, section } = found[index]!;
        const part = excerpts.get(section) ?? excerptOf(section.text);
        excerpts.set(section, part);
        return {
          ...provenanceOf(source, document, part.truncated),
          title: document.title,
          ...headingOf(section),
          excerpt: part.excerpt,
        };
      });
      const end = from + hits.length;
      return { hits, ...(end < found.length ? { nextCursor: at.next(end) } : {}) };
    },

    content_sections: (input: Record<string, unknown>, call: ContentCall) => {
      const { source, document } = find('content_sections', input as Args, call, 0);
      const { title, completeness, sections } = document;
      const about = { ...provenanceOf(source, document, false), title, completeness };
      const outline = page(
        0,
        sections.length,
        sections.length,
        (index) => {
          const section = sections[index]!;
          return { ...headingOf(section), length: [...section.text].length };
        },
        maxResultBytes - bytes(about) - 1024,
      );
      return { ...about, truncated: outline.length < sections.length, sections: outline };
    },

    content_get: (input: Record<string, unknown>, call: ContentCall) => {
      const args = input as Args;
      // The position is a section, a place in its text and a place in its links.
      const { source, document, at } = find('content_get', args, call, 3);
      const { anchors } = args;
      if (anchors?.some((anchor) => !document.sections.some((s) => s.anchor === anchor))) {
        throw new ToolError('not_found');
      }
      const selected = document.sections.filter(
        (section) => !anchors || (section.anchor !== null && anchors.includes(section.anchor)),
      );
      const { title, completeness } = document;
      const about = { ...provenanceOf(source, document, false), title, completeness };
      let [index, offset, link] = at.position as [number, number, number];
      let room = maxResultBytes - bytes(about) - 1024;
      const sections = [];
      while (index < selected.length) {
        const section = selected[index]!;
        // Only a cursor this server did not write can point into the middle of a character.
        if (/[\uDC00-\uDFFF]/.test(section.text.charAt(offset))) throw new ToolError('cursor_invalid');
        const rest = section.text.slice(offset);
        const links = section.links.slice(link);
        const head = { ...headingOf(section), continued: offset > 0 || link > 0 };
        const whole = { ...head, text: rest, links };
        const size = bytes(whole) + 1;
        if (size <= room) {
          sections.push(whole);
          room -= size;
          index++;
          offset = 0;
          link = 0;
          continue;
        }
        if (sections.length) break;
        // The section alone does not fit: as much of its text as does, then as many links.
        const textOnly = (part: string) => bytes({ ...head, text: part, links: [] });
        let part = longest(rest, (start) => textOnly(start) <= room);
        let count = 0;
        if (part === rest) {
          let left = room - textOnly(part);
          while (count < links.length && (left -= bytes(links[count]) + 1) >= 0) count++;
        }
        // A page always moves on. One that cannot fit is refused as too large.
        if (!part && !count) {
          if (rest) part = String.fromCodePoint(rest.codePointAt(0)!);
          else count = 1;
        }
        sections.push({ ...head, text: part, links: links.slice(0, count) });
        offset += part.length;
        link += count;
        if (offset >= section.text.length && link >= section.links.length) {
          index++;
          offset = 0;
          link = 0;
        }
        break;
      }
      const more = index < selected.length;
      return {
        ...about,
        truncated: more,
        sections,
        ...(more ? { nextCursor: at.next(index, offset, link) } : {}),
      };
    },
  };

  return { descriptor: contentDescriptor, handlers, resources };
}
