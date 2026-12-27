// One source and the snapshot that is served of it. A snapshot is served only once every file of it
// has been verified and the site still names it on a second read.

import {
  BundleError,
  indexBundle,
  readBundle,
  type Bundle,
  type ReadFile,
  type SourceState,
} from '@subzerodevelopment/mcp-content';
import type { SourceConfig } from './config.ts';
import { ReadError } from './read.ts';

/** What the host says about a source. It holds no content and no address. */
export type SourceEvent =
  | { event: 'source_activated'; sourceId: string; snapshotId: string; documents: number }
  | { event: 'source_failed'; sourceId: string; code: string; serving: boolean };

export interface SourceOptions {
  config: SourceConfig;
  read: ReadFile;
  /** Waits out the time a new manifest must stay the same. */
  confirm: () => Promise<unknown>;
  maxStaleMs: number;
  /** How long the documents of one snapshot may take to read. */
  loadMs: number;
  log: (event: SourceEvent) => void;
  now?: () => number;
}

export interface Source {
  /** Reads the source once. It never rejects, and two reads of one source must not overlap. */
  refresh(): Promise<void>;
  state(): SourceState;
}

class Refused extends Error {
  readonly code: 'manifest_missing' | 'manifest_changed' | 'source_mismatch' | 'site_mismatch';

  constructor(code: Refused['code']) {
    super(code);
    this.code = code;
  }
}

const codeOf = (error: unknown) =>
  error instanceof BundleError || error instanceof ReadError || error instanceof Refused
    ? error.code
    : 'unreachable';

export function createSource(options: SourceOptions): Source {
  const { config, read, confirm, maxStaleMs, loadMs, log, now = Date.now } = options;
  const { sourceId, siteUrl, baseUrl } = config;
  let held: { manifest: Buffer; bundle: Bundle; verifiedAt: number } | undefined;
  let stale = false;

  const serving = () => (held && now() - held.verifiedAt <= maxStaleMs ? held : undefined);

  async function manifestOf() {
    const bytes = await read('manifest.json');
    if (!bytes) throw new Refused('manifest_missing');
    return Buffer.from(bytes);
  }

  async function load() {
    const manifest = await manifestOf();
    // The manifest that was verified before still names the files that were verified with it.
    if (held?.manifest.equals(manifest)) {
      held.verifiedAt = now();
      return;
    }
    // Each file has its own time limit. Without one for all of them, a slow site could hold the
    // source in one read for days, with no newer manifest seen.
    const until = now() + loadMs;
    const bundle = await readBundle(async (path) => {
      if (path === 'manifest.json') return manifest;
      if (now() > until) throw new ReadError('load_timeout');
      return read(path);
    });
    if (bundle.sourceId !== sourceId) throw new Refused('source_mismatch');
    if (bundle.siteUrl !== siteUrl || bundle.baseUrl !== baseUrl) {
      throw new Refused('site_mismatch');
    }
    await confirm();
    // A cache that answers with two versions in turn activates neither.
    if (!manifest.equals(await manifestOf())) throw new Refused('manifest_changed');
    indexBundle(bundle);
    held = { manifest, bundle, verifiedAt: now() };
    const { snapshotId, documents } = bundle;
    log({ event: 'source_activated', sourceId, snapshotId, documents: documents.size });
  }

  return {
    async refresh() {
      try {
        await load();
        stale = false;
      } catch (error) {
        stale = true;
        log({
          event: 'source_failed',
          sourceId,
          code: codeOf(error),
          serving: serving() !== undefined,
        });
      }
    },
    state() {
      const current = serving();
      if (!current) return { sourceId };
      const verifiedAt = new Date(current.verifiedAt).toISOString();
      return { sourceId, active: { bundle: current.bundle, verifiedAt, stale } };
    },
  };
}
