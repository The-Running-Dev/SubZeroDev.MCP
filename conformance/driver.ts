// Starts a conformance host and talks to it over HTTP. It imports no server implementation.

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { TestContext } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export interface Scenario {
  /** contract/schema/v1/endpoint-config.schema.json, or a configuration that must not start. */
  config: any;
  /** Provider descriptors. */
  providers: any[];
  /** The tool names that get a handler. Absent, every declared tool does. */
  handlers?: string[];
  tokens?: { token: string; audience: string; expiresAt: string; permissions: string[] }[];
  policy?: 'show_all' | 'fail';
  /** The sources of the `content` provider, which the host serves with its own implementation. */
  content?: ContentSource[];
}

export interface ContentSource {
  sourceId: string;
  /** Absent, every caller may know of the source. */
  permission?: string;
  /** A verified bundle, written as contract/vectors/bundle.json writes one. Absent, there is none. */
  snapshot?: {
    manifest: string;
    documents: Record<string, string>;
    verifiedAt: string;
    stale: boolean;
  };
}

export interface Events {
  /** Calls that reached a handler, in order. */
  calls: { tool: string; arguments: unknown; aborted: boolean }[];
  audit: any[];
}

export interface Host {
  url: string;
  events(): Promise<Events>;
  /** Replaces the content sources of the running host. */
  replaceContent(content: ContentSource[]): Promise<void>;
}

export type Era = 'legacy' | 'auto';

const command: string[] = process.env.CONFORMANCE_HOST
  ? JSON.parse(process.env.CONFORMANCE_HOST)
  : [process.execPath, fileURLToPath(new URL('./hosts/ts.ts', import.meta.url))];

async function launch(scenario: Scenario) {
  const directory = await mkdtemp(join(tmpdir(), 'mcp-conformance-'));
  const file = join(directory, 'scenario.json');
  await writeFile(file, JSON.stringify(scenario));
  const child = spawn(command[0]!, [...command.slice(1), file], { stdio: 'pipe' });
  let errors = '';
  child.stderr.on('data', (chunk) => (errors += chunk));
  // Not `exit`, which can come before the last of stdout is read.
  const exited = once(child, 'close');

  const stop = async () => {
    child.stdin.end();
    const forced = globalThis.setTimeout(() => child.kill(), 5000);
    await exited;
    clearTimeout(forced);
    await rm(directory, { recursive: true, force: true });
  };

  const deadline = globalThis.setTimeout(() => child.kill(), 30_000);
  const lines = createInterface({ input: child.stdout });
  const first = await Promise.race([
    once(lines, 'line').then(([line]) => JSON.parse(line as string)),
    exited.then(() => undefined),
  ]);
  clearTimeout(deadline);
  if (!first) {
    await stop();
    throw new Error(`The host said nothing before it ended: ${errors}`);
  }
  return { first, stop, exited, kill: () => child.kill() };
}

/** The startup error code of a scenario, or `null` when the host starts. */
export async function startupError(scenario: Scenario): Promise<string | null> {
  const { first, stop, exited, kill } = await launch(scenario);
  // A host that did not start ends by itself, and says so in its exit status.
  let status: unknown;
  if (first.startupError) {
    const forced = globalThis.setTimeout(kill, 5000);
    [status] = await exited;
    clearTimeout(forced);
  }
  await stop();
  if (first.startupError && !(typeof status === 'number' && status !== 0)) {
    throw new Error(`The host reported ${first.startupError} and ended with status ${status}`);
  }
  return first.startupError ?? null;
}

export async function startHost(t: TestContext, scenario: Scenario): Promise<Host> {
  const { first, stop } = await launch(scenario);
  t.after(stop);
  if (first.startupError) throw new Error(`The host did not start: ${first.startupError}`);
  return {
    url: first.url,
    events: async () => (await (await fetch(first.control)).json()) as Events,
    replaceContent: async (content) => {
      const answer = await fetch(first.control, { method: 'POST', body: JSON.stringify(content) });
      assert.equal(answer.status, 200, await answer.text());
    },
  };
}

/** Waits for something the host does after it has answered, or after a caller has gone. */
export async function until<T>(host: Host, read: (events: Events) => T | undefined): Promise<T> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const found = read(await host.events());
    if (found) return found;
    await setTimeout(25);
  }
  throw new Error('The host never got there');
}

/** A client of the official SDK: `legacy` speaks the 2025 protocol, `auto` the newest offered. */
export async function connect(t: TestContext, host: Host, era: Era, path = '/mcp', token?: string) {
  const client = new Client(
    { name: 'conformance', version: '0.0.0' },
    { versionNegotiation: { mode: era } },
  );
  t.after(() => client.close());
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  await client.connect(
    new StreamableHTTPClientTransport(new URL(path, host.url), { requestInit: { headers } }),
  );
  return client;
}

export interface Raw {
  path?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

/** One POST exactly as written, for what a client would not send: any header, any body. */
export function post(host: Host, body: string, { path = '/mcp', headers, signal }: Raw = {}) {
  return new Promise<{ status: number; message: any }>((resolve, reject) => {
    const request = httpRequest(
      new URL(path, host.url),
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'content-length': Buffer.byteLength(body),
          ...headers,
        },
        ...(signal ? { signal } : {}),
      },
      (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => (text += chunk));
        response.on('error', reject);
        response.on('end', () => {
          const data = text.split('\n').find((line) => line.startsWith('data:'));
          const json = data ? data.slice(5) : text;
          resolve({ status: response.statusCode!, message: json ? JSON.parse(json) : undefined });
        });
      },
    );
    request.on('error', reject);
    request.end(body);
  });
}

export const callBody = (name: string, args = '{}') =>
  `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"${name}","arguments":${args}}}`;

const errorCatalogue = JSON.parse(
  readFileSync(new URL('../contract/vectors/errors.json', import.meta.url), 'utf8'),
) as { code: string; category: string; retryable: boolean }[];

/** The code of a tool error, checked against the catalogue. */
export async function refused(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  assert.equal(result.isError, true, name);
  assert.equal(result.structuredContent, undefined, name);
  assert.equal((result.content as unknown[]).length, 1, name);
  assert.ok(!JSON.stringify(result).includes('private detail'), name);
  const [block] = result.content as { type: string; text: string }[];
  const { error } = JSON.parse(block!.text);
  const listed = errorCatalogue.find((entry) => entry.code === error.code)!;
  assert.equal(error.category, listed.category, error.code);
  assert.equal(error.retryable, listed.retryable, error.code);
  assert.ok(error.correlationId, error.code);
  return error.code as string;
}
