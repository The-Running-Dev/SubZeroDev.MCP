// The TypeScript conformance host. conformance/README.md says what any host does.

import { contentProvider, readBundle, type SourceState } from '@subzerodevelopment/mcp-content';
import {
  createMcpServer,
  StartupError,
  toNodeListener,
  type McpServerOptions,
  type Provider,
  type ToolHandler,
} from '@subzerodevelopment/mcp-server';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ContentSource, Events, Scenario } from '../driver.ts';
import { handlers } from '../synthetic/provider.ts';

const scenario = JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as Scenario;
const events: Events = { calls: [], audit: [] };

/** The named behaviour, or an empty answer, with each call noted. */
const noted = (name: string): ToolHandler => (args, call) => {
  const entry = { tool: name, arguments: args, aborted: false };
  events.calls.push(entry);
  call.signal.addEventListener('abort', () => (entry.aborted = true));
  return Object.hasOwn(handlers, name) ? handlers[name]!(args, call) : {};
};

const providers = scenario.providers.map((descriptor) => ({
  descriptor,
  handlers: Object.fromEntries(
    (scenario.handlers ?? descriptor.tools.map((tool: { name: string }) => tool.name)).map((name: string) => [
      name,
      noted(name),
    ]),
  ),
})) as Provider[];

let sources: { permission: string | undefined; state: SourceState }[] = [];

/** Reads each bundle with the content package's own reader. */
async function load(content: ContentSource[]): Promise<void> {
  sources = await Promise.all(
    content.map(async ({ sourceId, permission, snapshot }) => {
      if (!snapshot) return { permission, state: { sourceId } };
      const { manifest, documents, verifiedAt, stale } = snapshot;
      const files = new Map([
        ['manifest.json', manifest],
        ...Object.entries(documents).map(([hex, text]) => [`docs/${hex}.json`, text] as const),
      ]);
      const bundle = await readBundle(async (path) => {
        const text = files.get(path);
        return text === undefined ? undefined : Buffer.from(text);
      });
      return { permission, state: { sourceId, active: { bundle, verifiedAt, stale } } };
    }),
  );
}

if (scenario.content) {
  await load(scenario.content);
  providers.push(
    contentProvider({
      sources: () => sources.map((source) => source.state),
      visible: (sourceId, { caller }) => {
        const needed = sources.find((source) => source.state.sourceId === sourceId)?.permission;
        return needed === undefined || caller.permissions.includes(needed);
      },
    }),
  );
}

const policies: Record<string, McpServerOptions['policy']> = {
  show_all: (caller, tool) => ({
    visible: true,
    permitted: caller.permissions.includes(tool.permission),
  }),
  fail: () => {
    throw new Error('The policy cannot answer');
  },
};

async function listen(listener: RequestListener): Promise<string> {
  const server = createServer(listener).listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

try {
  const server = createMcpServer({
    config: scenario.config,
    providers,
    authenticate: (request, endpoint) => {
      const sent = request.headers.get('authorization');
      const token = scenario.tokens?.find((entry) => sent === `Bearer ${entry.token}`);
      if (!token || token.audience !== endpoint) return null;
      if (!(Date.parse(token.expiresAt) > Date.now())) return null;
      return { subject: token.token, permissions: token.permissions };
    },
    ...(scenario.policy ? { policy: policies[scenario.policy]! } : {}),
    audit: (record) => void events.audit.push(record),
  });
  const url = await listen(toNodeListener(server));
  // A GET answers with what was noted; a POST replaces the content sources.
  const control = await listen(async (request, response) => {
    if (request.method !== 'POST') return void response.end(JSON.stringify(events));
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      await load(JSON.parse(Buffer.concat(chunks).toString('utf8')) as ContentSource[]);
      response.end();
    } catch (error) {
      response.writeHead(500).end(String(error));
    }
  });
  process.stdout.write(`${JSON.stringify({ url, control })}\n`);
  // The driver ends stdin to stop the host.
  process.stdin.on('end', () => process.exit(0)).resume();
} catch (error) {
  if (!(error instanceof StartupError)) throw error;
  process.stdout.write(`${JSON.stringify({ startupError: error.code })}\n`);
  process.exitCode = 1;
}
