import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Ajv2020 } from 'ajv/dist/2020.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { hostAllowed, originAllowed } from './http.ts';
import {
  createMcpServer,
  errorCodes,
  StartupError,
  toNodeListener,
  ToolError,
  type AuditRecord,
  type McpServerOptions,
  type Provider,
  type ServerConfig,
  type ToolHandler,
} from './index.ts';
import { configSchema, providerSchema } from './schemas.ts';
import { checkStartup } from './startup.ts';
import { compileProfile } from './validate.ts';

const contract = (path: string) =>
  JSON.parse(readFileSync(new URL(`../../../../contract/${path}`, import.meta.url), 'utf8'));

const object = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({
  type: 'object',
  additionalProperties: false,
  required,
  properties,
});

const tool = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  title: name,
  description: `Tool ${name}`,
  inputSchema: object({ n: { type: 'integer' } }, []),
  outputSchema: object({ answer: { type: 'string' } }),
  effect: 'read' as const,
  permission: 'fixture.read',
  output: { untrusted: false },
  limits: { timeoutMs: 5000, maxResultBytes: 65536 },
  ...extra,
});

interface Fixture {
  calls: unknown[];
  records: AuditRecord[];
  server: ReturnType<typeof createMcpServer>;
}

const open = { mode: 'public' as const, anonymousPermissions: ['fixture.read'] };

/** A server with one endpoint at `/mcp` whose tools record every call that reaches them. */
function fixture(
  handlers: Record<string, ToolHandler> = {},
  options: Partial<McpServerOptions> & {
    tools?: ReturnType<typeof tool>[];
    expose?: string[];
    access?: ServerConfig['endpoints'][number]['access'];
  } = {},
): Fixture {
  const { tools = [tool('fixture_read')], expose, access = open, ...rest } = options;
  const calls: unknown[] = [];
  const records: AuditRecord[] = [];
  const provider: Provider = {
    descriptor: {
      contractVersion: '1.0',
      provider: { id: 'fixture', title: 'Fixture' },
      tools,
    } as unknown as Provider['descriptor'],
    handlers: Object.fromEntries(
      tools.map(({ name }) => [
        name,
        (args, call) => {
          calls.push(args);
          return handlers[name] ? handlers[name](args, call) : { answer: 'yes' };
        },
      ]),
    ),
  };
  const writes = tools.filter((entry) => entry.effect !== 'read').map((entry) => entry.name);
  const server = createMcpServer({
    config: {
      endpoints: [
        {
          id: 'main',
          path: '/mcp',
          access,
          providers: ['fixture'],
          expose: expose ?? tools.map((entry) => entry.name),
          ...(writes.length ? { allowWrites: writes } : {}),
        },
      ],
    },
    providers: [provider],
    audit: (record) => void records.push(record),
    ...rest,
  });
  return { calls, records, server };
}

const post = (body: string, headers: Record<string, string> = {}, signal?: AbortSignal) =>
  new Request('http://localhost/mcp', {
    method: 'POST',
    headers: {
      host: 'localhost',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body,
    ...(signal ? { signal } : {}),
  });

const callBody = (name: string, args = '{}') =>
  `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"${name}","arguments":${args}}}`;

/** The JSON-RPC message of an answer, whether it came as JSON or as an event stream. */
async function reply(response: Response) {
  const text = await response.text();
  const data = text.split('\n').find((line) => line.startsWith('data:'));
  return JSON.parse(data ? data.slice(5) : text);
}

/** The error code of a tool call that answered with a tool error. */
async function failure(server: Fixture['server'], name: string, args?: string) {
  const { result } = await reply(await server.fetch(post(callBody(name, args))));
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent, undefined);
  return JSON.parse(result.content[0].text).error;
}

async function connect(
  server: Fixture['server'],
  mode: 'legacy' | 'auto',
  headers: Record<string, string> = {},
) {
  const client = new Client({ name: 'test', version: '0.0.0' }, { versionNegotiation: { mode } });
  await client.connect(
    new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
      requestInit: { headers },
      fetch: (url, init) => {
        const request = new Request(url, init);
        request.headers.set('host', 'localhost');
        return server.fetch(request);
      },
    }),
  );
  return client;
}

test('the carried schemas are the contract schemas', () => {
  const published = contract('schema/v1/provider.schema.json');
  published.$defs.rootSchema = true;
  const strip = (schema: unknown) =>
    JSON.parse(
      JSON.stringify(schema, (key, value) =>
        key === '$comment' || (key === 'description' && typeof value === 'string')
          ? undefined
          : value,
      ),
    );
  assert.deepEqual(strip(providerSchema), strip(published));
  assert.deepEqual(strip(configSchema), strip(contract('schema/v1/endpoint-config.schema.json')));
});

test('the error codes are those of the vectors', () => {
  assert.deepEqual(
    Object.entries(errorCodes).map(([code, rest]) => ({ code, ...rest })),
    contract('vectors/errors.json'),
  );
});

test('startup vectors', () => {
  for (const vector of contract('vectors/startup.json')) {
    const providers = vector.providers.map((descriptor: Provider['descriptor']) => ({
      descriptor,
      handlers: Object.fromEntries(vector.handlers.map((name: string) => [name, () => ({})])),
    }));
    if (vector.error === null) {
      assert.doesNotThrow(() => checkStartup(vector.config, providers), vector.name);
    } else {
      assert.throws(
        () => checkStartup(vector.config, providers),
        (error) => error instanceof StartupError && error.code === vector.error,
        vector.name,
      );
    }
  }
});

test('Host and Origin vectors', () => {
  for (const vector of contract('vectors/http.json')) {
    const accepted =
      hostAllowed(vector.host, vector.allowedHosts) &&
      originAllowed(vector.origin ?? null, vector.allowedOrigins);
    assert.equal(accepted, vector.accepted, vector.name);
  }
});

test('only refused arguments are answered with paths', async () => {
  const published = new Ajv2020({ strict: false }).compile(contract('schema/v1/error.schema.json'));
  const bad = fixture();
  const refused = await failure(bad.server, 'fixture_read', '{"n":"1"}');
  assert.deepEqual(refused.paths, ['/n']);
  assert.ok(published({ error: refused }), JSON.stringify(published.errors));
  assert.deepEqual((await failure(bad.server, 'fixture_read', '{"more":1}')).paths, ['']);
  assert.ok(!JSON.stringify(bad.records).includes('paths'));
  for (const code of ['invalid_arguments', 'precondition_failed', 'conflict'] as const) {
    const reported = fixture({
      fixture_read: () => {
        throw new ToolError(code);
      },
    });
    const error = await failure(reported.server, 'fixture_read');
    assert.deepEqual(
      [error.code, error.category, error.retryable, 'paths' in error],
      [code, errorCodes[code].category, false, false],
    );
  }
});

test('validation vectors', () => {
  for (const vector of contract('vectors/validation.json')) {
    const paths = compileProfile(vector.schema)(vector.instance);
    assert.equal(paths === undefined, vector.valid, vector.name);
    assert.deepEqual(paths, vector.paths, vector.name);
  }
});

for (const mode of ['legacy', 'auto'] as const) {
  test(`an unexposed tool is not listed and never runs (${mode} client)`, async () => {
    const { server, calls, records } = fixture({}, { expose: [] });
    const client = await connect(server, mode);
    assert.deepEqual((await client.listTools()).tools, []);
    await assert.rejects(client.callTool({ name: 'fixture_read' }), {
      code: -32602,
      message: /Unknown tool/,
    });
    assert.deepEqual(calls, []);
    assert.deepEqual(
      records.map((record) => [record.tool, record.outcome]),
      [['fixture_read', 'unknown_tool']],
    );
    await client.close();
  });

  test(`callers see and call only what they may (${mode} client)`, async () => {
    // Stands in for a token check: an expired grant or a wrong audience is no caller.
    const grants: Record<string, string[] | undefined> = {
      'Bearer reader': ['fixture.read'],
      'Bearer other': ['something.else'],
    };
    const { server, calls } = fixture(
      {},
      {
        access: { mode: 'authenticated' },
        authenticate: (request) => {
          const permissions = grants[request.headers.get('authorization') ?? ''];
          return permissions ? { permissions } : null;
        },
      },
    );
    for (const authorization of ['', 'Bearer expired', 'Bearer wrong-audience']) {
      const response = await server.fetch(post(callBody('fixture_read'), { authorization }));
      assert.equal(response.status, 401);
      assert.equal(response.headers.get('www-authenticate'), 'Bearer');
    }
    const reader = await connect(server, mode, { authorization: 'Bearer reader' });
    const other = await connect(server, mode, { authorization: 'Bearer other' });
    assert.equal((await reader.listTools()).tools.length, 1);
    assert.equal((await other.listTools()).tools.length, 0);
    await assert.rejects(other.callTool({ name: 'fixture_read' }), { code: -32602 });
    assert.deepEqual(calls, []);
    await reader.callTool({ name: 'fixture_read', arguments: { n: 1 } });
    assert.deepEqual(calls, [{ n: 1 }]);
    await reader.close();
    await other.close();
  });

  test(`a caller that cancels stops the handler (${mode} client)`, async () => {
    if (mode === 'legacy') {
      // A 2025 client's `notifications/cancelled` is ignored (contract/spec/requests.md).
      // Closing the connection is what stops the handler.
      const controller = new AbortController();
      let stopped: AbortSignal | undefined;
      const { server, records } = fixture({
        fixture_read: (_, call) => {
          stopped = call.signal;
          setImmediate(() => controller.abort());
          return new Promise(() => {});
        },
      });
      const request = post(callBody('fixture_read'), {}, controller.signal);
      await server.fetch(request).then((response) => response.text()).catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(stopped?.aborted, true);
      assert.equal(records[0]?.outcome, 'canceled');
      return;
    }
    const controller = new AbortController();
    let stopped: AbortSignal | undefined;
    const { server, records } = fixture({
      fixture_read: (_, call) => {
        stopped = call.signal;
        setImmediate(() => controller.abort());
        return new Promise(() => {});
      },
    });
    const client = await connect(server, mode);
    await assert.rejects(
      client.callTool({ name: 'fixture_read' }, { signal: controller.signal }),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(stopped?.aborted, true);
    assert.equal(records[0]?.outcome, 'canceled');
    await client.close();
  });
}

test('invalid arguments never reach the handler', async () => {
  const { server, calls } = fixture();
  for (const args of [
    '{"n":"1"}',
    '{"n":1.5}',
    '{"n":9007199254740992}',
    '{"extra":1}',
    '{"__proto__":{"n":1}}',
    '[1]',
    'null',
  ]) {
    assert.equal((await failure(server, 'fixture_read', args)).code, 'invalid_arguments', args);
  }
  assert.deepEqual(calls, []);
  await reply(await server.fetch(post(callBody('fixture_read', '{"n":1.0}'))));
  assert.deepEqual(calls, [{ n: 1 }]);
});

test('a policy decides permission, and one that fails denies', async () => {
  const shown = fixture({}, { policy: () => ({ visible: true, permitted: false }) });
  assert.equal((await failure(shown.server, 'fixture_read')).code, 'insufficient_scope');
  const broken = fixture(
    {},
    {
      policy: () => {
        throw new Error('down');
      },
    },
  );
  const { error } = await reply(await broken.server.fetch(post(callBody('fixture_read'))));
  assert.equal(error.message, 'Unknown tool');
  assert.deepEqual([...shown.calls, ...broken.calls], []);
});

test('refused requests reach nothing', async () => {
  const { server, calls, records } = fixture();
  const body = callBody('fixture_read');
  const status = async (request: Request) => (await server.fetch(request)).status;

  assert.equal(await status(post(body, { host: 'evil.example' })), 403);
  assert.equal(await status(post(body, { origin: 'https://evil.example' })), 403);
  assert.equal(await status(post(' '.repeat(65537))), 413);
  assert.equal(await status(post(body, { 'content-type': 'text/plain' })), 415);
  assert.equal(await status(post('{')), 400);
  assert.equal(await status(post(`[${body},${body}]`)), 400);
  const elsewhere = new Request('http://localhost/other', { headers: { host: 'localhost' } });
  assert.equal(await status(elsewhere), 404);
  assert.deepEqual(calls, []);
  assert.deepEqual(records, []);
});

test('only a result inside the schema and the limit is sent', async () => {
  const secret = 'do-not-send';
  const results: [ToolHandler, string][] = [
    [() => ({ answer: 1 }), 'internal'],
    [() => ({ answer: 'a', extra: secret }), 'internal'],
    [() => ({ answer: '\ud800' }), 'internal'],
    [() => ({ answer: Number.NaN }), 'internal'],
    [() => undefined, 'internal'],
    [() => ({ answer: 'x'.repeat(100) }), 'result_too_large'],
    [
      () => {
        throw new Error(secret);
      },
      'internal',
    ],
    [
      () => {
        throw new ToolError('not_found');
      },
      'not_found',
    ],
  ];
  for (const [handler, code] of results) {
    const { server, records } = fixture(
      { fixture_read: handler },
      { tools: [tool('fixture_read', { limits: { timeoutMs: 5000, maxResultBytes: 50 } })] },
    );
    const answered = await (await server.fetch(post(callBody('fixture_read')))).text();
    assert.ok(!answered.includes(secret), code);
    assert.equal((await failure(server, 'fixture_read')).code, code);
    assert.equal(records[0]?.outcome, code);
    assert.ok(!JSON.stringify(records).includes(secret));
  }
});

test('redaction runs before the size limit and its result is checked', async () => {
  const limits = { timeoutMs: 5000, maxResultBytes: 50 };
  const long = () => ({ answer: 'x'.repeat(100) });
  const shortened = fixture(
    { fixture_read: long },
    { tools: [tool('fixture_read', { limits })], redact: () => ({ answer: 'gone' }) },
  );
  const { result } = await reply(await shortened.server.fetch(post(callBody('fixture_read'))));
  assert.deepEqual(result.structuredContent, { answer: 'gone' });

  const broken = fixture({}, { redact: () => ({ other: true }) });
  assert.equal((await failure(broken.server, 'fixture_read')).code, 'internal');
});

test('a timed-out call is stopped, and a write is never marked retryable', async () => {
  const limits = { timeoutMs: 20, maxResultBytes: 65536 };
  for (const effect of ['read', 'write'] as const) {
    let signal: AbortSignal | undefined;
    const { server } = fixture(
      {
        fixture_read: (_, call) => {
          signal = call.signal;
          return new Promise(() => {});
        },
      },
      {
        tools: [tool('fixture_read', { limits, effect: effect as 'read' })],
        access: { mode: 'authenticated' },
        authenticate: () => ({ permissions: ['fixture.read'] }),
      },
    );
    const error = await failure(server, 'fixture_read');
    assert.deepEqual([error.code, error.retryable], ['timeout', effect === 'read']);
    assert.equal(signal?.aborted, true);
  }
});

test('the audit holds every call and no argument, result or caller', async () => {
  let fail = false;
  const written: AuditRecord[] = [];
  const { server } = fixture(
    { fixture_read: () => ({ answer: 'result-secret' }) },
    {
      tools: [tool('fixture_read', { inputSchema: object({ text: { type: 'string' } }, []) })],
      access: { mode: 'authenticated' },
      authenticate: () => ({ permissions: ['fixture.read'], subject: 'subject-secret' }),
      audit: (record) => {
        written.push(record);
        if (fail) throw new Error('down');
      },
    },
  );
  const send = async (name: string, args = '{"text":"argument-secret"}') =>
    reply(await server.fetch(post(callBody(name, args), { authorization: 'Bearer token-secret' })));
  await send('fixture_read');
  await send('Not A Name');
  await send('fixture__read');
  const hidden = await send('other');
  assert.deepEqual(
    written.map((record) => [record.tool, record.outcome]),
    [
      ['fixture_read', 'ok'],
      [undefined, 'unknown_tool'],
      [undefined, 'unknown_tool'],
      ['other', 'unknown_tool'],
    ],
  );
  assert.equal(new Set(written.map((record) => record.correlationId)).size, 4);
  assert.equal(hidden.error.data.correlationId, written[3]?.correlationId);
  assert.ok(!/secret/.test(JSON.stringify(written)));

  fail = true;
  const answered = await send('fixture_read');
  assert.deepEqual(answered.result.structuredContent, { answer: 'result-secret' });
});

test('a call the protocol layer refuses is still recorded', async () => {
  const { server, calls, records } = fixture();
  const message = (params: string) => `{"jsonrpc":"2.0","id":1,"method":"tools/call"${params}}`;
  const named = ',"params":{"name":"fixture_read"';
  const requests = [
    post(message('')),
    post(message(',"params":[]')),
    post(message(`${named},"_meta":5}`)),
    post(message(`${named}}`), { accept: 'application/json' }),
    post(message(`${named}}`), { 'mcp-protocol-version': '1999-01-01' }),
  ];
  for (const request of requests) await (await server.fetch(request)).text();
  assert.deepEqual(calls, []);
  assert.deepEqual(
    records.map((record) => record.outcome),
    requests.map(() => 'rejected'),
  );
});

test('a tool is listed as it is, and only `true` from a policy permits', async () => {
  const written = fixture(
    {},
    {
      tools: [tool('fixture_write', { effect: 'write' as 'read' })],
      access: { mode: 'authenticated' },
      authenticate: () => ({ permissions: ['fixture.read'] }),
    },
  );
  const listed = await reply(
    await written.server.fetch(post('{"jsonrpc":"2.0","id":1,"method":"tools/list"}')),
  );
  assert.equal(listed.result.tools[0].annotations.readOnlyHint, false);

  const truthy = fixture(
    {},
    { policy: () => ({ visible: true, permitted: 'yes' as unknown as boolean }) },
  );
  assert.equal((await failure(truthy.server, 'fixture_read')).code, 'insufficient_scope');
});

test('policy, redaction and a blocking handler are bound by the timeout', async () => {
  const tools = [tool('fixture_read', { limits: { timeoutMs: 20, maxResultBytes: 65536 } })];
  const never = () => new Promise<never>(() => {});
  const unjudged = fixture({}, { tools, policy: never });
  const { error } = await reply(await unjudged.server.fetch(post(callBody('fixture_read'))));
  assert.equal(error.message, 'Unknown tool');

  const unredacted = fixture({}, { tools, redact: never });
  assert.equal((await failure(unredacted.server, 'fixture_read')).code, 'timeout');

  const blocking = fixture(
    {
      fixture_read: () => {
        const until = performance.now() + 40;
        while (performance.now() < until);
        return { answer: 'late' };
      },
    },
    { tools },
  );
  assert.equal((await failure(blocking.server, 'fixture_read')).code, 'timeout');
});

test('closing the server stops running calls and refuses new ones', async () => {
  let signal: AbortSignal | undefined;
  let started: () => void = () => {};
  const running = new Promise<void>((resolve) => (started = resolve));
  const { server, records } = fixture({
    fixture_read: (_, call) => {
      signal = call.signal;
      started();
      return new Promise(() => {});
    },
  });
  const answered = server.fetch(post(callBody('fixture_read'))).then((response) => response.text());
  await running;
  await server.close();
  await answered.catch(() => {});
  assert.equal(signal?.aborted, true);
  assert.equal(records[0]?.outcome, 'canceled');
  assert.equal((await server.fetch(post(callBody('fixture_read')))).status, 503);
});

test('a changed configuration object changes nothing that is served', async () => {
  const access = { mode: 'public' as const, anonymousPermissions: ['fixture.read'] };
  const { server } = fixture({}, { access });
  access.anonymousPermissions.length = 0;
  const { result } = await reply(await server.fetch(post(callBody('fixture_read'))));
  assert.equal(result.isError, undefined);
});

test('over node:http: a long body, an odd path and a dropped connection', async (t) => {
  let stopped: AbortSignal | undefined;
  let started: () => void = () => {};
  const running = new Promise<void>((resolve) => (started = resolve));
  const { server } = fixture({
    fixture_read: (_, call) => {
      stopped = call.signal;
      started();
      return new Promise(() => {});
    },
  });
  const http = createServer(toNodeListener(server)).listen(0, '127.0.0.1');
  await once(http, 'listening');
  t.after(() => {
    http.closeAllConnections();
    http.close();
  });
  const { port } = http.address() as AddressInfo;
  const send = (path: string, body: string) => {
    const outgoing = httpRequest({
      port,
      host: '127.0.0.1',
      method: 'POST',
      path,
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
    });
    outgoing.on('error', () => {});
    outgoing.end(body);
    return outgoing;
  };
  const status = async (path: string, body: string) => {
    const [response] = await once(send(path, body), 'response');
    response.resume();
    return response.statusCode;
  };

  assert.equal(await status('/mcp', 'x'.repeat(1_000_000)), 413);
  const trace = httpRequest({ port, host: '127.0.0.1', method: 'TRACE', path: '/mcp' });
  trace.end();
  const [traced] = await once(trace, 'response');
  traced.resume();
  assert.equal(traced.statusCode, 405);
  assert.equal(await status('/a/../mcp', callBody('fixture_read')), 404);
  assert.equal(await status('//mcp', callBody('fixture_read')), 404);

  const outgoing = send('/mcp', callBody('fixture_read'));
  await running;
  const aborted = once(stopped as unknown as EventTarget, 'abort');
  outgoing.destroy();
  await aborted;
});
