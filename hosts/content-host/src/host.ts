// The content tools on one public endpoint, over the sources that are configured.

import { contentProvider } from '@subzerodevelopment/mcp-content';
import { createMcpServer, type McpServerHandle } from '@subzerodevelopment/mcp-server';
import { setTimeout as sleep } from 'node:timers/promises';
import type { HostConfig, SourceConfig } from './config.ts';
import { folderReader, siteReader } from './read.ts';
import { createSource, type SourceEvent } from './source.ts';

export const endpointId = 'public-docs';

export interface HostOptions {
  config: HostConfig;
  log?: (event: SourceEvent) => void;
  fetch?: typeof fetch;
  now?: () => number;
}

export interface ContentHost {
  server: McpServerHandle;
  /** Resolves when each source read from a folder has been read once. Sites are not waited for. */
  ready: Promise<void>;
  /** Whether any source has a snapshot that is served. */
  serving(): boolean;
  close(): Promise<void>;
}

const writeToStderr = (event: SourceEvent) => {
  process.stderr.write(`${JSON.stringify(event)}\n`);
};

export function createContentHost(options: HostOptions): ContentHost {
  const { config, log = writeToStderr } = options;
  const stop = new AbortController();
  const { signal } = stop;
  const request = options.fetch ? { fetch: options.fetch } : {};
  const clock = options.now ? { now: options.now } : {};

  const create = ({ folder, ...source }: SourceConfig) => {
    // A folder has no cache in front of it, so a second is enough to see a build still writing.
    const confirmSeconds = folder ? 1 : config.confirmSeconds;
    const read = folder
      ? folderReader(folder)
      : siteReader(source.siteUrl, source.baseUrl, { signal, ...request });
    return createSource({
      config: source,
      read,
      confirm: () => sleep(confirmSeconds * 1000, undefined, { signal }),
      maxStaleMs: config.maxStaleSeconds * 1000,
      loadMs: config.loadSeconds * 1000,
      ...clock,
      log: (event) => {
        if (!signal.aborted) log(event);
      },
    });
  };
  const sources = config.sources.map(create);

  const provider = contentProvider({ sources: () => sources.map((source) => source.state()) });
  const server = createMcpServer({
    config: {
      ...(config.http ? { http: config.http } : {}),
      endpoints: [
        {
          id: endpointId,
          path: '/mcp',
          access: { mode: 'public', anonymousPermissions: ['content:read'] },
          providers: [provider.descriptor.provider.id],
          expose: provider.descriptor.tools.map((tool) => tool.name),
        },
      ],
    },
    providers: [provider],
    serverInfo: { name: 'subzerodev-content-host', version: '0.0.0' },
  });

  const first = sources.map((source) => source.refresh());
  sources.forEach(async (source, index) => {
    await first[index];
    while (!signal.aborted) {
      // The pause between two reads does not keep the process running.
      await sleep(config.refreshSeconds * 1000, undefined, { signal, ref: false }).catch(() => {});
      if (!signal.aborted) await source.refresh();
    }
  });

  return {
    server,
    ready: Promise.all(first.filter((_, index) => config.sources[index]?.folder)).then(() => {}),
    serving: () => sources.some((source) => source.state().active !== undefined),
    async close() {
      stop.abort();
      await server.close();
    },
  };
}
