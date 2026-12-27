// The TypeScript conformance host. conformance/README.md says what any host does.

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
import type { Events, Scenario } from '../driver.ts';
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
  const control = await listen((_request, response) => response.end(JSON.stringify(events)));
  process.stdout.write(`${JSON.stringify({ url, control })}\n`);
  // The driver ends stdin to stop the host.
  process.stdin.on('end', () => process.exit(0)).resume();
} catch (error) {
  if (!(error instanceof StartupError)) throw error;
  process.stdout.write(`${JSON.stringify({ startupError: error.code })}\n`);
  process.exitCode = 1;
}
