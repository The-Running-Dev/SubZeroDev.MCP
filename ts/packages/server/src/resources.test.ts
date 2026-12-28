import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { ToolError } from '@subzerodevelopment/mcp-contracts';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createMcpServer } from './server.ts';
import type { AuditRecord, Policy, Provider } from './types.ts';

const object = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  additionalProperties: false,
  required,
  properties,
});
const text = { type: 'string' };

const tool = (name: string, input: unknown, output: unknown, effect = 'read') => ({
  name,
  title: name,
  description: `Tool ${name}`,
  inputSchema: input,
  outputSchema: output,
  effect,
  permission: 'items.read',
  output: { untrusted: true },
  limits: { timeoutMs: 5000, maxResultBytes: 1024 },
});

function provider(id = 'items', effect = 'read'): Provider {
  return {
    descriptor: {
      contractVersion: '1.0',
      provider: { id, title: id },
      tools: [
        tool(
          `${id}_list`,
          object({ cursor: { type: 'string', maxLength: 8 } }),
          object({ ids: { type: 'array', items: text }, nextCursor: text }, ['ids']),
        ),
        tool(`${id}_get`, object({ id: { type: 'string', maxLength: 8 } }, ['id']), object({ body: text }, ['body']), effect),
      ],
    } as unknown as Provider['descriptor'],
    handlers: {
      [`${id}_list`]: ({ cursor }) => {
        if (cursor === 'bad') throw new ToolError('cursor_invalid');
        return cursor ? { ids: ['b'] } : { ids: ['a'], nextCursor: '1' };
      },
      [`${id}_get`]: ({ id: item }) => {
        if (item === 'gone') throw new ToolError('not_found');
        if (item === 'broken') throw new Error('private detail');
        return { body: `item ${item}` };
      },
    },
    resources: {
      list: {
        tool: `${id}_list`,
        args: (cursor) => (cursor === undefined ? {} : { cursor }),
        page: (result) => {
          const { ids, nextCursor } = result as { ids: string[]; nextCursor?: string };
          return {
            resources: ids.map((item) => ({ uri: `item://${item}`, name: item })),
            ...(nextCursor === undefined ? {} : { nextCursor }),
          };
        },
      },
      read: {
        tool: `${id}_get`,
        args: (uri) => (uri.startsWith('item://') ? { id: uri.slice(7) } : undefined),
      },
    },
  };
}

function served(options: { policy?: Policy; expose?: string[]; provider?: Provider } = {}) {
  const records: AuditRecord[] = [];
  const server = createMcpServer({
    config: {
      endpoints: [
        {
          id: 'main',
          path: '/mcp',
          access: { mode: 'public', anonymousPermissions: ['items.read'] },
          providers: ['items'],
          expose: options.expose ?? ['items_list', 'items_get'],
        },
      ],
    },
    providers: [options.provider ?? provider()],
    ...(options.policy ? { policy: options.policy } : {}),
    audit: (record) => void records.push(record),
  });
  const seen = () => records.map((record) => [record.tool, record.outcome]);
  return { server, records, seen };
}

async function overHttp(server: ReturnType<typeof served>['server'], mode: 'legacy' | 'auto') {
  const client = new Client({ name: 'test', version: '0.0.0' }, { versionNegotiation: { mode } });
  await client.connect(
    new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
      fetch: (url, init) => {
        const request = new Request(url, init);
        request.headers.set('host', 'localhost');
        return server.fetch(request);
      },
    }),
  );
  return client;
}

/** The answer to one request sent over stdio. */
async function overStdio(server: ReturnType<typeof served>['server'], method: string, params = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const handle = server.stdio('main', { input, output });
  const answer = new Promise<any>((resolve) => {
    let buffered = '';
    output.setEncoding('utf8').on('data', (chunk) => {
      buffered += chunk;
      if (buffered.includes('\n')) resolve(JSON.parse(buffered.split('\n')[0]!));
    });
  });
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method, params })}\n`);
  const found = await answer;
  await handle.close();
  return found;
}

/** What a refused request says, apart from the correlation ID. */
async function refused(request: Promise<unknown>) {
  const error: any = await request.then(
    () => assert.fail('was answered'),
    (thrown) => thrown,
  );
  const { correlationId, ...data } = error.data ?? {};
  assert.ok(correlationId);
  assert.doesNotMatch(JSON.stringify([error.message, data]), /private detail/);
  return { code: error.code, message: error.message.replace(/^MCP error -\d+: /, ''), data };
}

const missing = { code: -32602, message: 'Resource not found', data: {} };

for (const mode of ['legacy', 'auto'] as const) {
  test(`resources are listed and read as calls of their tools (${mode})`, async () => {
    const { server, seen } = served();
    const client = await overHttp(server, mode);
    assert.deepEqual(client.getServerCapabilities()?.resources, {});
    const first = await client.listResources({ cursor: '0' });
    assert.deepEqual(first.resources.map((resource) => resource.uri), ['item://b']);
    const { resources } = await client.listResources();
    assert.deepEqual(resources.map((resource) => resource.uri), ['item://a', 'item://b']);
    assert.deepEqual(resources[0]!._meta?.['subzerodev/untrusted'], true);
    assert.deepEqual((await client.listResourceTemplates()).resourceTemplates, []);

    const { contents } = await client.readResource({ uri: 'item://a' });
    assert.deepEqual(contents, [
      {
        uri: 'item://a',
        mimeType: 'application/json',
        text: '{"body":"item a"}',
        _meta: { 'subzerodev/untrusted': true },
      },
    ]);
    assert.deepEqual(seen(), [
      ['items_list', 'ok'],
      ['items_list', 'ok'],
      ['items_list', 'ok'],
      ['items_get', 'ok'],
    ]);
    await client.close();
  });

  test(`what names no visible item is refused alike (${mode})`, async () => {
    const { server, seen } = served();
    const client = await overHttp(server, mode);
    for (const uri of ['item://gone', 'other://a', 'item://much-too-long']) {
      assert.deepEqual(await refused(client.readResource({ uri })), missing, uri);
    }
    assert.deepEqual(await refused(client.readResource({ uri: 'item://broken' })), {
      code: -32603,
      message: 'internal',
      data: { code: 'internal', category: 'infrastructure', retryable: false },
    });
    assert.deepEqual((await refused(client.listResources({ cursor: 'bad' }))).message, 'cursor_invalid');
    assert.deepEqual(
      (await refused(client.listResources({ cursor: 'much-too-long' }))).message,
      'cursor_invalid',
    );
    assert.deepEqual(seen(), [
      ['items_get', 'not_found'],
      ['items_get', 'rejected'],
      ['items_get', 'invalid_arguments'],
      ['items_get', 'internal'],
      ['items_list', 'cursor_invalid'],
      ['items_list', 'invalid_arguments'],
    ]);
    await client.close();
  });

  test(`a policy decides what resources show and give (${mode})`, async () => {
    const hidden = served({ policy: () => ({ visible: false, permitted: false }) });
    const unseen = await overHttp(hidden.server, mode);
    assert.deepEqual((await unseen.listResources()).resources, []);
    assert.deepEqual(await refused(unseen.readResource({ uri: 'item://a' })), missing);
    assert.deepEqual(hidden.seen(), [
      ['items_list', 'unknown_tool'],
      ['items_get', 'unknown_tool'],
    ]);

    const denied = served({ policy: () => ({ visible: true, permitted: false }) });
    const client = await overHttp(denied.server, mode);
    for (const request of [client.listResources(), client.readResource({ uri: 'item://a' })]) {
      assert.equal((await refused(request)).message, 'insufficient_scope');
    }
    await unseen.close();
    await client.close();
  });
}

test('an endpoint without both tools has no resources', async () => {
  for (const expose of [['items_list'], ['items_get'], []]) {
    const { server, seen } = served({ expose });
    const client = await overHttp(server, 'auto');
    assert.equal(client.getServerCapabilities()?.resources, undefined);
    await assert.rejects(client.readResource({ uri: 'item://a' }));
    assert.deepEqual(seen(), []);
    const answer = await overStdio(server, 'resources/read', { uri: 'item://a' });
    assert.equal(answer.error.code, -32601);
    await client.close();
  }
});

test('over stdio a resource request answers and is recorded as over HTTP', async () => {
  const { server, seen, records } = served();
  const read = await overStdio(server, 'resources/read', { uri: 'item://a' });
  assert.equal(read.id, 7);
  assert.equal(read.result.contents[0].text, '{"body":"item a"}');
  const list = await overStdio(server, 'resources/list');
  assert.deepEqual(list.result.resources.map((resource: any) => resource.name), ['a']);
  const gone = await overStdio(server, 'resources/read', { uri: 'item://gone' });
  assert.equal(gone.error.message, 'Resource not found');
  const unnamed = await overStdio(server, 'resources/read');
  assert.equal(unnamed.error.code, -32602);
  assert.deepEqual(seen(), [
    ['items_get', 'ok'],
    ['items_list', 'ok'],
    ['items_get', 'not_found'],
    ['items_get', 'rejected'],
  ]);
  assert.ok(records.every((record) => record.requestBytes > 0));
});

test('resources must name read tools, and one provider of an endpoint has them', () => {
  const start = (providers: Provider[]) => () =>
    createMcpServer({
      config: {
        endpoints: [
          {
            id: 'main',
            path: '/mcp',
            access: { mode: 'public', anonymousPermissions: [] },
            providers: providers.map(({ descriptor }) => descriptor.provider.id),
            expose: [],
          },
        ],
      },
      providers,
    });
  assert.throws(start([provider('items'), provider('others')]), /only one provider/);
  const unnamed = provider();
  unnamed.resources!.read.tool = 'items_none';
  assert.throws(start([unnamed]), /is not its read tool/);
});

test('a resource function that throws is an internal error without its text', async () => {
  const fail = () => {
    throw new Error('private detail');
  };
  for (const broken of ['list.args', 'list.page', 'read.args']) {
    const items = provider();
    const { list, read } = items.resources!;
    if (broken === 'list.args') list.args = fail;
    if (broken === 'list.page') list.page = fail;
    if (broken === 'read.args') read.args = fail;
    const { server, seen } = served({ provider: items });
    const client = await overHttp(server, 'auto');
    const reading = broken === 'read.args';
    const request = reading ? client.readResource({ uri: 'item://a' }) : client.listResources();
    assert.equal((await refused(request)).message, 'internal', broken);
    assert.deepEqual(seen(), [[reading ? 'items_get' : 'items_list', 'internal']], broken);
    await client.close();
  }
});

test('resource functions may be methods of a class instance', async () => {
  class Get {
    tool = 'items_get';
    scheme = 'item://';
    args(uri: string) {
      return { id: uri.slice(this.scheme.length) };
    }
  }
  const items = provider();
  items.resources!.read = new Get();
  const { server } = served({ provider: items });
  const client = await overHttp(server, 'auto');
  const { contents } = await client.readResource({ uri: 'item://a' });
  assert.equal((contents[0] as { text: string }).text, '{"body":"item a"}');
  await client.close();
});
