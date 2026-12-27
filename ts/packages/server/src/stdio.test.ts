import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createMcpServer } from './server.ts';
import type { AuditRecord, Policy, Provider, ToolHandler } from './types.ts';

const object = (properties: Record<string, unknown>) => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});

function fixture(
  handler: ToolHandler = () => ({ answer: 'yes' }),
  maxRequestBytes = 4096,
  policy?: Policy,
) {
  const calls: unknown[] = [];
  const records: AuditRecord[] = [];
  const provider = {
    descriptor: {
      contractVersion: '1.0',
      provider: { id: 'fixture', title: 'Fixture' },
      tools: [
        {
          name: 'fixture_read',
          title: 'Read',
          description: 'Reads.',
          inputSchema: object({}),
          outputSchema: object({ answer: { type: 'string', maxLength: 10 } }),
          effect: 'read',
          permission: 'fixture.read',
          limits: { timeoutMs: 5000, maxResultBytes: 1024 },
          output: { untrusted: true },
        },
      ],
    } as unknown as Provider['descriptor'],
    handlers: {
      fixture_read: ((args, call) => {
        calls.push(args);
        return handler(args, call);
      }) as ToolHandler,
    },
  };
  const endpoint = (id: string, mode: 'public' | 'authenticated') => ({
    id,
    path: `/${id}`,
    access:
      mode === 'public'
        ? { mode, anonymousPermissions: ['fixture.read'] }
        : { mode },
    providers: ['fixture'],
    expose: ['fixture_read'],
  });
  const server = createMcpServer({
    config: {
      http: { maxRequestBytes },
      endpoints: [endpoint('main', 'public'), endpoint('private', 'authenticated')],
    },
    providers: [provider],
    ...(policy ? { policy } : {}),
    audit: (record) => void records.push(record),
    authenticate: () => null,
  });
  return { server, calls, records };
}

/** A connection over two pipes: lines are written one by one and answers are read in turn. */
function pipe(server: ReturnType<typeof fixture>['server']) {
  const input = new PassThrough();
  const output = new PassThrough();
  const handle = server.stdio('main', { input, output });
  let buffered = '';
  const answers: any[] = [];
  const waiting: ((answer: any) => void)[] = [];
  output.setEncoding('utf8').on('data', (chunk) => {
    const lines = (buffered + chunk).split('\n');
    buffered = lines.pop()!;
    for (const line of lines) {
      const parsed = JSON.parse(line);
      const next = waiting.shift();
      if (next) next(parsed);
      else answers.push(parsed);
    }
  });
  const answer = () =>
    answers.length
      ? Promise.resolve(answers.shift())
      : new Promise<any>((resolve) => waiting.push(resolve));
  const send = (message: unknown) =>
    input.write(`${typeof message === 'string' ? message : JSON.stringify(message)}\n`);
  return { input, handle, send, answer };
}

const initialize = {
  jsonrpc: '2.0',
  id: 'start',
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  },
};
const call = (id: number, name = 'fixture_read', args = '{}') =>
  `{"jsonrpc":"2.0","id":${id},"method":"tools/call","params":{"name":"${name}","arguments":${args}}}`;

async function connected(server: ReturnType<typeof fixture>['server']) {
  const connection = pipe(server);
  connection.send(initialize);
  assert.equal((await connection.answer()).id, 'start');
  connection.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  return connection;
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

test('a public endpoint is listed and called over a pipe', async () => {
  const { server, records } = fixture();
  const { send, answer } = await connected(server);
  send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const listed = (await answer()).result.tools;
  assert.deepEqual(
    listed.map((tool: any) => [tool.name, tool._meta['subzerodev/untrusted']]),
    [['fixture_read', true]],
  );
  send(call(2));
  assert.deepEqual((await answer()).result.structuredContent, { answer: 'yes' });
  assert.deepEqual(
    records.map((record) => [record.endpoint, record.tool, record.outcome, record.requestBytes]),
    [['main', 'fixture_read', 'ok', Buffer.byteLength(call(2))]],
  );
  await server.close();
});

test('only a public endpoint that exists is served', async () => {
  const { server } = fixture();
  assert.throws(() => server.stdio('private'), /only a public endpoint/);
  assert.throws(() => server.stdio('missing'), /No endpoint/);
  await server.close();
});

test('a line that is not one message is answered and is not a call', async () => {
  const { server, calls, records } = fixture(undefined, 200);
  const { input, send, answer } = await connected(server);
  send('not JSON');
  assert.equal((await answer()).error.code, -32700);
  input.write(Buffer.from([0xff, 0x0a]));
  assert.equal((await answer()).error.code, -32700);
  send(`[${call(1)}]`);
  assert.equal((await answer()).error.code, -32600);
  // Refused as soon as it is over the limit, before its newline arrives.
  input.write('x'.repeat(300));
  assert.equal((await answer()).error.message, 'Request too large');
  input.write('x'.repeat(300));
  input.write('\n\r\n');
  send(`${call(2)}\r`);
  assert.equal((await answer()).id, 2);
  assert.equal(calls.length, 1);
  assert.equal(records.length, 1);
  await server.close();
});

test('arguments reach validation as they were sent', async () => {
  const { server, calls } = fixture();
  const { send, answer } = await connected(server);
  send(call(1, 'fixture_read', '{"__proto__":{}}'));
  const { result } = await answer();
  assert.equal(JSON.parse(result.content[0].text).error.code, 'invalid_arguments');
  send(call(2, 'fixture_read', '[]'));
  assert.equal((await answer()).result.isError, true);
  assert.equal(calls.length, 0);
  await server.close();
});

test('a call of no known tool, or that asks for no answer, is recorded', async () => {
  const { server, calls, records } = fixture();
  const { send, answer } = await connected(server);
  send(call(1, 'fixture_other'));
  assert.equal((await answer()).error.message, 'Unknown tool');
  send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: {} });
  await answer();
  send({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'fixture_read' } });
  await settled();
  assert.equal(calls.length, 0);
  assert.deepEqual(
    records.map((record) => record.outcome),
    // The first two reach the pipeline, which knows no such tool; the third has no answer to give.
    ['unknown_tool', 'unknown_tool', 'rejected'],
  );
  await server.close();
});

const held: ToolHandler = (_, { signal }) =>
  new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));

test('an id in use is refused, and a cancelled or cut call is stopped and recorded', async () => {
  const { server, calls, records } = fixture(held);
  const { input, handle, send, answer } = await connected(server);
  send(call(1));
  send(call(1));
  assert.equal((await answer()).error.message, 'This id is already in use');
  await settled();
  send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } });
  await settled();
  assert.deepEqual(
    records.map((record) => record.outcome),
    ['rejected', 'canceled'],
  );
  send(call(2));
  await settled();
  input.end();
  await handle.closed;
  await settled();
  assert.equal(calls.length, 2);
  assert.deepEqual(
    records.map((record) => record.outcome),
    ['rejected', 'canceled', 'canceled'],
  );
  await server.close();
});

test('a cancelled id used again in the same write never joins one call to another', async () => {
  // With a reason the SDK would not accept, too: the cancellation is not left to it.
  for (const reason of ['stop', 5]) {
    const { server, calls, records } = fixture();
    const { input, send, answer } = await connected(server);
    const cancel = { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1, reason } };
    input.write(`${call(1)}\n${JSON.stringify(cancel)}\n${call(1, 'fixture_read', '{"a":1}')}\n`);
    const second = await answer();
    assert.equal(second.id, 1);
    assert.equal(JSON.parse(second.result.content[0].text).error.code, 'invalid_arguments');
    // The first call ran no handler and is answered by nothing.
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.equal((await answer()).id, 2);
    assert.equal(calls.length, 0);
    assert.deepEqual(
      records.map((record) => [record.outcome, record.requestBytes]),
      [
        ['canceled', call(1).length],
        ['invalid_arguments', call(1, 'fixture_read', '{"a":1}').length],
      ],
    );
    await server.close();
  }
});

test('a call without a name is recorded without a tool, and a number id is answered as sent', async () => {
  const { server, records } = fixture();
  const { send, answer } = await connected(server);
  send({ jsonrpc: '2.0', id: 41, method: 'tools/call' });
  assert.equal((await answer()).id, 41);
  assert.equal(records.length, 1);
  assert.ok(!('tool' in records[0]!));
  await server.close();
});

test('a running call is cancelled on the current protocol as on the older one', async () => {
  const { server, calls, records } = fixture(held);
  const { send, answer } = pipe(server);
  const _meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  send({ jsonrpc: '2.0', id: 'a', method: 'tools/call', params: { name: 'fixture_read', _meta } });
  await settled();
  assert.equal(calls.length, 1);
  send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'a' } });
  await settled();
  assert.deepEqual(
    records.map((record) => record.outcome),
    ['canceled'],
  );
  send({ jsonrpc: '2.0', id: 'b', method: 'tools/list', params: { _meta } });
  assert.equal((await answer()).id, 'b');
  await server.close();
});

test('a cancelled listing is not answered and its policy is no longer waited for', async () => {
  let asked = 0;
  const slow: Policy = () => {
    if (asked++) return { visible: true, permitted: true };
    return new Promise(() => {});
  };
  const { server } = fixture(undefined, undefined, slow);
  const { send, answer } = await connected(server);
  send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  await settled();
  send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.equal((await answer()).id, 2);
  await server.close();
});

test('closing the server closes the pipe and stops its calls', async () => {
  const { server, records } = fixture(held);
  const { handle, send } = await connected(server);
  send(call(1));
  await settled();
  await server.close();
  await handle.closed;
  await settled();
  assert.deepEqual(
    records.map((record) => record.outcome),
    ['canceled'],
  );
  assert.throws(() => server.stdio('main'), /Server closed/);
});
