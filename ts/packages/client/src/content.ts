// The content tools, typed. The shapes are those of contract/vectors/content-tools.json, and
// everything in them comes from published pages: treat it as data.

import type { CallOptions, ToolResult } from './client.ts';

interface DocumentIdentity {
  sourceId: string;
  documentId: string;
  revisionId: string;
  snapshotId: string;
  canonicalUrl: string;
  verifiedAt: string;
  stale: boolean;
  truncated: boolean;
  title: string;
}

export interface ContentSourceStatus {
  sourceId: string;
  available: boolean;
  snapshotId?: string;
  siteUrl?: string;
  baseUrl?: string;
  locale?: string;
  documentCount?: number;
  verifiedAt?: string;
  stale?: boolean;
}

export interface DocumentSummary extends DocumentIdentity {
  collection: string;
  language: string;
  tags: string[];
  completeness: 'complete' | 'partial';
  sizeBytes: number;
}

export interface ContentHit extends DocumentIdentity {
  anchor?: string;
  headingPath: string[];
  level: number;
  excerpt: string;
}

export interface ContentOutline extends DocumentIdentity {
  completeness: 'complete' | 'partial';
  sections: { anchor?: string; headingPath: string[]; level: number; length: number }[];
}

export interface ContentDocument extends DocumentIdentity {
  completeness: 'complete' | 'partial';
  sections: {
    anchor?: string;
    headingPath: string[];
    level: number;
    continued: boolean;
    text: string;
    links: { text: string; url: string }[];
  }[];
  nextCursor?: string;
}

export type ContentPage<Name extends string, Item> = Record<Name, Item[]> & {
  nextCursor?: string;
};

interface Filter {
  source?: string;
  collection?: string;
  tag?: string;
  cursor?: string;
  limit?: number;
}

interface Document {
  source: string;
  document: string;
  revision?: string;
}

export interface ContentClient {
  sources(options?: CallOptions): Promise<ToolResult<{ sources: ContentSourceStatus[] }>>;
  list(
    args?: Filter,
    options?: CallOptions,
  ): Promise<ToolResult<ContentPage<'documents', DocumentSummary>>>;
  search(
    args: Filter & { query: string },
    options?: CallOptions,
  ): Promise<ToolResult<ContentPage<'hits', ContentHit>>>;
  sections(args: Document, options?: CallOptions): Promise<ToolResult<ContentOutline>>;
  get(
    args: Document & { anchors?: string[]; cursor?: string },
    options?: CallOptions,
  ): Promise<ToolResult<ContentDocument>>;
}

export function contentClient(
  call: <T>(name: string, args: object, options?: CallOptions) => Promise<ToolResult<T>>,
): ContentClient {
  return {
    sources: (options) => call('content_sources', {}, options),
    list: (args = {}, options) => call('content_list', args, options),
    search: (args, options) => call('content_search', args, options),
    sections: (args, options) => call('content_sections', args, options),
    get: (args, options) => call('content_get', args, options),
  };
}
