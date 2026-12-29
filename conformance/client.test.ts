// The TypeScript client against whichever host `CONFORMANCE_HOST` names: what a caller of the
// client sees when a call works, is denied, is invalid, takes too long or is canceled.

import {
  connectMcpClient,
  McpClientError,
  type McpClient,
  type McpClientOptions,
  type ProtocolVersion,
} from '@subzerodevelopment/mcp-client';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer, type RequestListener, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { bundle, section } from './content/bundle.ts';
import { startHost, until, type Host, type Scenario } from './driver.ts';

const load = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const provider = load('./synthetic/provider.json');
const content = load('../contract/vectors/content-tools.json');

const everyTool: string[] = provider.tools.map((tool: { name: string }) => tool.name);
const everyToolDigest = 'sha256:a38d53c7e4fdc5d075dba25beb06ec9c11b16e9f0813988db6d34db366d0fa6a';

const settings: ProtocolVersion[] = ['auto', '2025-06-18', '2025-11-25', '2026-07-28'];
const negotiated = (setting: ProtocolVersion) => (setting === 'auto' ? '2026-07-28' : setting);

const token = (name: string, permissions: string[], expiresAt = '2999-01-01T00:00:00Z') => ({
  token: name,
  audience: 'main',
  expiresAt,
  permissions,
});

const scenario: Scenario = {
  config: {
    endpoints: [
      {
        id: 'main',
        path: '/mcp',
        access: { mode: 'authenticated' },
        providers: ['synthetic'],
        expose: everyTool,
        allowWrites: ['synthetic_note'],
      },
    ],
  },
  providers: [provider],
  tokens: [
    token('reader', ['synthetic.read']),
    token('writer', ['synthetic.read', 'synthetic.write', 'synthetic.admin']),
    token('expired', ['synthetic.read'], '2000-01-01T00:00:00Z'),
  ],
};

async function client(t: TestContext, host: Host, options: Partial<McpClientOptions> = {}) {
  const connected = await connectMcpClient({
    url: new URL('/mcp', host.url),
    token: 'writer',
    ...options,
  });
  t.after(() => connected.close());
  return connected;
}

/** The error a promise is refused with. */
async function refusal(promise: Promise<unknown>): Promise<McpClientError> {
  return promise.then(
    () => assert.fail('nothing was refused'),
    (error: unknown) => {
      assert.ok(error instanceof McpClientError, String(error));
      return error;
    },
  );
}

const shape = ({ code, category, retryable, outcomeUnknown }: McpClientError) => ({
  code,
  category,
  retryable,
  outcomeUnknown,
});

const refusedAs = (
  code: string,
  category: string,
  retryable = false,
  outcomeUnknown = false,
) => ({ code, category, retryable, outcomeUnknown });

test('every protocol setting lists, calls and agrees on the digest', async (t) => {
  const host = await startHost(t, scenario);
  for (const setting of settings) {
    const mcp = await client(t, host, {
      protocolVersion: setting,
      expectedContractDigest: everyToolDigest,
    });
    assert.equal(mcp.protocolVersion, negotiated(setting), setting);
    assert.equal(mcp.contractDigest(), everyToolDigest, setting);
    const echoed = await mcp.callTool('synthetic_echo', { text: 'a' });
    assert.deepEqual([echoed.data, echoed.untrusted], [{ text: 'a' }, true], setting);
    assert.equal((await mcp.callTool('synthetic_admin')).untrusted, false, setting);
    assert.deepEqual((await mcp.callTool('synthetic_note', { text: 'b' })).data, { text: 'b' });
  }
});

test('a caller sees its own tools, and another digest refuses the connection', async (t) => {
  const host = await startHost(t, scenario);
  const mcp = await client(t, host, { token: async () => 'reader' });
  const names = (await mcp.listTools()).map((tool) => tool.name);
  assert.ok(!names.includes('synthetic_note') && !names.includes('synthetic_admin'));
  const error = await refusal(client(t, host, { token: 'reader', expectedContractDigest: everyToolDigest }));
  assert.equal(error.code, 'precondition_failed');
});

test('denied calls say why', async (t) => {
  const host = await startHost(t, scenario);
  for (const setting of settings) {
    for (const bad of [{ token: '' }, { token: 'expired' }, { token: 'nobody' }]) {
      const error = await refusal(client(t, host, { ...bad, protocolVersion: setting }));
      assert.deepEqual(shape(error), refusedAs('authentication_required', 'authorization'), setting);
    }
    const mcp = await client(t, host, { token: 'reader', protocolVersion: setting });
    // Hidden from this caller, and not there at all: told apart by nothing.
    for (const name of ['synthetic_note', 'synthetic_admin', 'no_such_tool']) {
      const error = await refusal(mcp.callTool(name, { text: 'a' }));
      assert.equal(error.code, 'not_found', `${setting} ${name}`);
      assert.ok(error.correlationId, `${setting} ${name}`);
    }
    assert.deepEqual((await host.events()).calls, []);
  }
});

test('invalid and failing calls carry the contract error', async (t) => {
  const host = await startHost(t, scenario);
  for (const setting of settings) {
    const mcp = await client(t, host, { protocolVersion: setting });
    const invalid = await refusal(mcp.callTool('synthetic_echo', { text: 1 }));
    assert.deepEqual(shape(invalid), refusedAs('invalid_arguments', 'validation'), setting);
    assert.deepEqual(invalid.paths, ['/text'], setting);
    assert.ok(invalid.correlationId, setting);
    for (const [mode, code, category] of [
      ['throw', 'internal', 'infrastructure'],
      ['not_found', 'not_found', 'not_found'],
      ['too_large', 'result_too_large', 'limit'],
    ] as const) {
      const error = await refusal(mcp.callTool('synthetic_fail', { mode }));
      assert.deepEqual(shape(error), refusedAs(code, category), `${setting} ${mode}`);
      assert.ok(!error.message.includes('private detail'));
    }
    // The server's own time limit on a read is safe to try again.
    const slow = await refusal(mcp.callTool('synthetic_slow'));
    assert.deepEqual(shape(slow), refusedAs('timeout', 'timeout', true, false), setting);
  }
});

/** Waits for the host to see the last `synthetic_wait` aborted. */
const aborted = (host: Host, count: number) =>
  until(host, ({ calls }) => calls.length === count && calls.at(-1)!.aborted);

test('a canceled call, and one over the time limit, end in the server too', async (t) => {
  const host = await startHost(t, scenario);
  let count = 0;
  for (const setting of settings) {
    const mcp = await client(t, host, { protocolVersion: setting });

    const cancel = new AbortController();
    const canceled = refusal(mcp.callTool('synthetic_wait', { ms: 20000 }, { signal: cancel.signal }));
    count++;
    await until(host, ({ calls }) => calls.length === count);
    cancel.abort();
    assert.deepEqual(shape(await canceled), refusedAs('canceled', 'timeout'), setting);
    await aborted(host, count);

    const late = await refusal(mcp.callTool('synthetic_wait', { ms: 20000 }, { timeoutMs: 500 }));
    assert.deepEqual(shape(late), refusedAs('timeout', 'timeout', true), setting);
    await aborted(host, ++count);

    // The connection still works.
    assert.deepEqual((await mcp.callTool('synthetic_echo', { text: 'a' })).data, { text: 'a' });
    count++;

    const already = await refusal(
      mcp.callTool('synthetic_echo', { text: 'a' }, { signal: AbortSignal.abort() }),
    );
    assert.equal(already.code, 'canceled', setting);
    assert.equal((await host.events()).calls.length, count, setting);
  }
});

test('a write whose result is refused or lost is not safe to repeat', async (t) => {
  const host = await startHost(t, scenario);
  const mcp = await client(t, host, { maxResultBytes: 200 });
  const error = await refusal(mcp.callTool('synthetic_note', { text: 'x'.repeat(500) }));
  assert.deepEqual(shape(error), refusedAs('result_too_large', 'limit', false, true));
  const read = await refusal(mcp.callTool('synthetic_echo', { text: 'x'.repeat(500) }));
  assert.deepEqual(shape(read), refusedAs('result_too_large', 'limit'));
  assert.equal((await host.events()).calls.length, 2);
});

/** Serves on a free port for as long as the test runs, and answers its endpoint. */
async function listening(t: TestContext, handle: RequestListener) {
  const server = createServer(handle);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}/mcp`;
}

interface Message {
  id?: number;
  method?: string;
}

/** Answers a message in the host's place, or says it did not. No answer at all also counts. */
type Fault = (message: Message, response: ServerResponse) => boolean;

/** Passes everything to the host but what `fault` takes, and counts the calls that arrive. */
async function faulty(t: TestContext, host: Host, fault: Fault) {
  let calls = 0;
  const url = await listening(t, async (request, response) => {
    const body = await new Response(request as unknown as ReadableStream).text();
    const message: Message = body ? JSON.parse(body) : {};
    if (message.method === 'tools/call') calls++;
    if (fault(message, response)) return;
    const { host: _, connection: __, 'content-length': ___, ...headers } = request.headers;
    const answer = await fetch(new URL(request.url!, host.url), {
      method: request.method!,
      headers: headers as Record<string, string>,
      ...(body ? { body } : {}),
    });
    response.writeHead(answer.status, { 'content-type': answer.headers.get('content-type') ?? '' });
    response.end(await answer.text());
  });
  return { url, calls: () => calls };
}

function reply(response: ServerResponse, status: number, body: object, headers = {}) {
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(JSON.stringify(body));
  return true;
}

/** A fault that answers every call alike. */
const onCall =
  (status: number, answer: object, headers = {}): Fault =>
  ({ id, method }, response) =>
    method === 'tools/call' &&
    reply(response, status, { jsonrpc: '2.0', id, ...answer }, headers);

const silence: Fault = ({ method }) => method === 'tools/call';

test('a write is sent once, whatever the server answers', async (t) => {
  const host = await startHost(t, scenario);
  let elsewhere = 0;
  const other = await listening(t, (_, response) => {
    elsewhere++;
    response.end();
  });
  const elicitation = {
    method: 'elicitation/create',
    params: { mode: 'form', message: 'Name?', requestedSchema: { type: 'object', properties: {} } },
  };
  const answers: [string, Fault][] = [
    ['the call again', onCall(200, { result: { resultType: 'input_required', requestState: 'a' } })],
    [
      'more input',
      onCall(200, {
        result: { resultType: 'input_required', inputRequests: { name: elicitation } },
      }),
    ],
    ['a header mismatch', onCall(400, { error: { code: -32020, message: 'Header mismatch' } })],
    ['a redirect', onCall(307, {}, { location: other })],
    [
      'no structured result',
      onCall(200, { result: { resultType: 'complete', content: [{ type: 'text', text: '{}' }] } }),
    ],
  ];
  for (const [answer, fault] of answers) {
    for (const setting of settings) {
      const proxy = await faulty(t, host, fault);
      const mcp = await client(t, host, { url: proxy.url, protocolVersion: setting });
      const error = await refusal(mcp.callTool('synthetic_note', { text: 'a' }));
      assert.deepEqual(
        shape(error),
        refusedAs('internal', 'infrastructure', false, true),
        `${setting} ${answer}`,
      );
      assert.equal(proxy.calls(), 1, `${setting} ${answer}`);
    }
  }
  assert.equal(elsewhere, 0);
});

test('a write that was sent and not answered is not safe to repeat', async (t) => {
  const host = await startHost(t, scenario);
  for (const setting of settings) {
    const proxy = await faulty(t, host, silence);
    const mcp = await client(t, host, { url: proxy.url, protocolVersion: setting });
    const note = (options = {}) => mcp.callTool('synthetic_note', { text: 'a' }, options);
    const arrived = async (count: number) => {
      while (proxy.calls() < count) await setTimeout(10);
    };

    const late = await refusal(note({ timeoutMs: 500 }));
    assert.deepEqual(shape(late), refusedAs('timeout', 'timeout', false, true), setting);

    const cancel = new AbortController();
    const canceled = refusal(note({ signal: cancel.signal }));
    await arrived(2);
    cancel.abort();
    assert.deepEqual(shape(await canceled), refusedAs('canceled', 'timeout', false, true), setting);

    const closed = refusal(note());
    await arrived(3);
    await mcp.close();
    assert.deepEqual(
      shape(await closed),
      refusedAs('upstream_unavailable', 'upstream', false, true),
      setting,
    );
  }
});

test('a write that was never sent is safe to repeat', async (t) => {
  const host = await startHost(t, scenario);
  for (const setting of settings) {
    const proxy = await faulty(t, host, () => false);
    let source: () => Promise<string> = async () => 'writer';
    const mcp = await client(t, host, {
      url: proxy.url,
      protocolVersion: setting,
      token: () => source(),
    });
    const note = (args: object = { text: 'a' }) =>
      mcp.callTool('synthetic_note', args, { timeoutMs: 300 });

    source = () => Promise.reject(new Error('no token'));
    const without = await refusal(note());
    assert.deepEqual(shape(without), refusedAs('upstream_unavailable', 'upstream', true), setting);

    // The token comes after the time is up: the call must not follow it out.
    source = () => setTimeout(600, 'writer');
    assert.deepEqual(shape(await refusal(note())), refusedAs('timeout', 'timeout', true), setting);
    await setTimeout(600);

    source = async () => 'writer';
    for (const args of [{ text: Number.NaN }, { text: 1n }]) {
      const error = await refusal(note(args));
      assert.deepEqual(shape(error), refusedAs('invalid_arguments', 'validation'), setting);
    }
    assert.equal(proxy.calls(), 0, setting);
  }
});

test('a refusal for the scope it lacks says so', async (t) => {
  const host = await startHost(t, scenario);
  const challenge = 'Bearer error="insufficient_scope", scope="synthetic.write"';
  const forbidden = onCall(403, {}, { 'www-authenticate': challenge });
  for (const setting of settings) {
    const proxy = await faulty(t, host, forbidden);
    const mcp = await client(t, host, { url: proxy.url, protocolVersion: setting });
    const error = await refusal(mcp.callTool('synthetic_note', { text: 'a' }));
    assert.deepEqual(shape(error), refusedAs('insufficient_scope', 'authorization'), setting);
  }
});

test('a server that never finishes the handshake is given up on', { timeout: 30_000 }, async (t) => {
  const host = await startHost(t, scenario);
  const proxy = await faulty(t, host, ({ method }) => method === 'notifications/initialized');
  for (const setting of ['2025-06-18', '2025-11-25'] as const) {
    const error = await refusal(
      client(t, host, { url: proxy.url, protocolVersion: setting, timeoutMs: 1000 }),
    );
    assert.equal(error.code, 'timeout', setting);
  }
});

test('the size of a result counts its text as it is', async (t) => {
  const host = await startHost(t, scenario);
  const mcp = await client(t, host, { maxResultBytes: 3200 });
  const text = 'é'.repeat(300);
  assert.deepEqual((await mcp.callTool('synthetic_echo', { text })).data, { text });
});

test('a server that is not there, and a version that is not one', async () => {
  const gone = await refusal(connectMcpClient({ url: 'http://127.0.0.1:1/mcp' }));
  assert.deepEqual(shape(gone), refusedAs('upstream_unavailable', 'upstream', true));
  await assert.rejects(
    connectMcpClient({ url: 'http://127.0.0.1:1/mcp', protocolVersion: '2024-01-01' as ProtocolVersion }),
    TypeError,
  );
});

test('the typed content methods', async (t) => {
  const guide = bundle('alpha', [
    {
      id: 'docs/guide',
      title: 'Guide',
      tags: ['setup'],
      sections: [section('A sentence about installing.')],
    },
  ]);
  const host = await startHost(t, {
    config: {
      endpoints: [
        {
          id: 'main',
          path: '/mcp',
          access: { mode: 'authenticated' },
          providers: ['content'],
          expose: content.tools.map((tool: { name: string }) => tool.name),
        },
      ],
    },
    providers: [],
    tokens: [token('reader', ['content:read'])],
    content: [guide.source],
  });
  for (const setting of settings) {
    const mcp: McpClient = await client(t, host, { token: 'reader', protocolVersion: setting });
    const { data: sources, untrusted } = await mcp.content.sources();
    assert.deepEqual(sources.sources.map((source) => source.sourceId), ['alpha']);
    assert.equal(untrusted, true);
    const { data: listed } = await mcp.content.list({ tag: 'setup' });
    assert.deepEqual(listed.documents, [guide.listed('docs/guide')]);
    const { data: found } = await mcp.content.search({ query: 'installing' });
    assert.deepEqual(found.hits.map((hit) => hit.documentId), ['docs/guide']);
    const at = { source: 'alpha', document: 'docs/guide' };
    assert.equal((await mcp.content.sections(at)).data.sections.length, 1);
    const { data: got } = await mcp.content.get(at);
    assert.equal(got.sections[0]!.text, 'A sentence about installing.');
    const missing = await refusal(mcp.content.get({ ...at, document: 'docs/none' }));
    assert.equal(missing.code, 'not_found');
  }
});
