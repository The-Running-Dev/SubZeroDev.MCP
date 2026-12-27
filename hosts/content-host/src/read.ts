// The two places a bundle is read from: the configured origin, and a build output on this machine.

import type { ReadFile } from '@subzerodevelopment/mcp-content';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

/** The largest files a bundle may hold, from contract/spec/content-bundle.md. */
const manifestBytes = 8 * 1024 * 1024;
const documentBytes = 4 * 1024 * 1024;
const largest = (path: string) => (path === 'manifest.json' ? manifestBytes : documentBytes);

const redirects = new Set([301, 302, 303, 307, 308]);

/** Why a file could not be read. The code is all that is logged of it. */
export class ReadError extends Error {
  readonly code: 'redirect_refused' | 'http_status' | 'file_too_large' | 'load_timeout';

  constructor(code: ReadError['code']) {
    super(code);
    this.name = 'ReadError';
    this.code = code;
  }
}

export interface SiteOptions {
  signal: AbortSignal;
  /** For each file. */
  timeoutMs?: number;
  fetch?: typeof fetch;
}

async function capped(response: Response, limit: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let length = 0;
  // Leaving the loop by a throw cancels the body.
  for await (const chunk of response.body ?? []) {
    length += chunk.byteLength;
    if (length > limit) throw new ReadError('file_too_large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const discard = (response: Response) => response.body?.cancel().catch(() => {});

/** Reads from `<siteUrl><baseUrl>mcp-content/v1/`, following redirects within the origin only. */
export function siteReader(siteUrl: string, baseUrl: string, options: SiteOptions): ReadFile {
  const { signal, timeoutMs = 30_000, fetch: request = fetch } = options;
  const root = `${siteUrl}${baseUrl}mcp-content/v1/`;
  return async (path) => {
    let url = root + path;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    for (let hops = 0; hops <= 3; hops++) {
      const response = await request(url, { redirect: 'manual', signal: deadline });
      if (response.status === 200) return capped(response, largest(path));
      await discard(response);
      if (response.status === 404) return undefined;
      if (!redirects.has(response.status)) throw new ReadError('http_status');
      const location = response.headers.get('location');
      const next = location === null ? undefined : new URL(location, url);
      if (next?.origin !== siteUrl) throw new ReadError('redirect_refused');
      url = next.href;
    }
    throw new ReadError('redirect_refused');
  };
}

/** Reads from `<folder>/mcp-content/v1/`. */
export function folderReader(folder: string): ReadFile {
  const root = join(folder, 'mcp-content', 'v1');
  return async (path) => {
    const file = join(root, path);
    try {
      if ((await stat(file)).size > largest(path)) throw new ReadError('file_too_large');
      return await readFile(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  };
}
