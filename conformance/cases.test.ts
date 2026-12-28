// The cases of the S1 rows, run against whichever host `CONFORMANCE_HOST` names.

import {
  contractDigest,
  visibleTool,
  type ToolDescriptor,
  type VisibleTool,
} from '@subzerodevelopment/mcp-contracts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import {
  callBody,
  connect,
  post,
  startHost,
  startupError,
  until,
  type Era,
  type Host,
  type Scenario,
} from './driver.ts';

const load = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const provider = load('./synthetic/provider.json');
const errorCatalogue = load('../contract/vectors/errors.json') as {
  code: string;
  category: string;
  retryable: boolean;
}[];

const everyTool: string[] = provider.tools.map((tool: ToolDescriptor) => tool.name);
const readTools = everyTool.filter((name) => name !== 'synthetic_note');
const eras: Era[] = ['legacy', 'auto'];
const protocol = { legacy: '2025-11-25', auto: '2026-07-28' };

/** The digest of the whole synthetic provider. Every implementation must arrive at it. */
const everyToolDigest = 'sha256:a38d53c7e4fdc5d075dba25beb06ec9c11b16e9f0813988db6d34db366d0fa6a';

const endpoint = (extra: Record<string, unknown> = {}) => ({
  id: 'main',
  path: '/mcp',
  access: { mode: 'public', anonymousPermissions: ['synthetic.read'] },
  providers: ['synthetic'],
  expose: readTools,
  ...extra,
});

const scenario = (extra: Record<string, unknown> = {}, rest: Partial<Scenario> = {}): Scenario => ({
  config: { endpoints: [endpoint(extra)] },
  providers: [provider],
  ...rest,
});

const later = '2999-01-01T00:00:00Z';
const token = (name: string, permissions: string[], extra: Record<string, string> = {}) => ({
  token: name,
  audience: 'main',
  expiresAt: later,
  permissions,
  ...extra,
});

const tokens = [
  token('reader', ['synthetic.read']),
  token('writer', ['synthetic.read', 'synthetic.write', 'synthetic.admin']),
  token('expired', ['synthetic.read'], { expiresAt: '2000-01-01T00:00:00Z' }),
  token('elsewhere', ['synthetic.read'], { audience: 'other' }),
];

const authenticated = { access: { mode: 'authenticated' }, expose: everyTool, allowWrites: ['synthetic_note'] };
const bearer = (name: string) => ({ headers: { authorization: `Bearer ${name}` } });

type Client = Awaited<ReturnType<typeof connect>>;

/** The tools as `tools/list` shows them, in the fields the digest covers. */
async function visible(client: Client): Promise<VisibleTool[]> {
  const { tools } = await client.listTools();
  return tools.map((tool) => ({
    name: tool.name,
    title: tool.title!,
    description: tool.description!,
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema!,
    effect: tool.annotations?.readOnlyHint === true ? 'read' : 'write',
    untrusted: tool._meta?.['subzerodev/untrusted'] !== false,
  }));
}

/** The code of a tool error, checked against the catalogue. */
async function refused(client: Client, name: string, args: Record<string, unknown> = {}) {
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

/** The `paths` of the error a call over HTTP is answered with. */
async function refusedPaths(host: Host, name: string, args: string) {
  const { message } = await post(host, callBody(name, args));
  return JSON.parse(message.result.content[0].text).error.paths;
}

/** What a caller gets for a name that is not there for them, without the correlation ID. */
async function unknown(host: Host, name: string, args?: string, extra?: ReturnType<typeof bearer>) {
  const { message } = await post(host, callBody(name, args), extra);
  const { correlationId, ...data } = message.error.data;
  assert.ok(correlationId);
  return { ...message.error, data };
}

const unknownTool = { code: -32602, message: 'Unknown tool', data: {} };

/** How the SDK's client sees a call that the protocol refuses, without the correlation ID. */
async function rejection(client: Client, name: string) {
  const error: any = await client.callTool({ name, arguments: { not: 'checked' } }).then(
    () => assert.fail(`${name} was answered`),
    (reason) => reason,
  );
  const { correlationId, ...data } = error.data;
  assert.ok(correlationId, name);
  return { code: error.code, message: error.message, data };
}

/** The audit, once it holds `count` records. A host may write one after it has answered. */
const audited = (host: Host, count: number) =>
  until(host, ({ audit }) => (audit.length >= count ? audit : undefined));

test('row 1: nothing exposed gives an empty list, and no call reaches a handler', async (t) => {
  const nothing = { providers: [], expose: [] };
  for (const registry of [
    scenario({ expose: [] }),
    scenario(nothing),
    scenario(nothing, { providers: [] }),
  ]) {
    const host = await startHost(t, registry);
    for (const era of eras) {
      const client = await connect(t, host, era);
      assert.deepEqual(await visible(client), [], era);
      await assert.rejects(client.callTool({ name: 'synthetic_echo', arguments: { text: 'a' } }), {
        code: -32602,
      });
    }
    assert.deepEqual((await host.events()).calls, []);
  }
});

test('row 2: each invalid configuration stops startup with its code', async (t) => {
  const vectors = load('../contract/vectors/startup.json');
  // A few at a time: each one starts a process.
  for (let at = 0; at < vectors.length; at += 8) {
    await Promise.all(
      vectors.slice(at, at + 8).map(async (vector: any) => {
        const { config, providers, handlers, error } = vector;
        assert.equal(await startupError({ config, providers, handlers }), error, vector.name);
      }),
    );
  }
});

test('row 3: declaration order does not change the digest, in either protocol', async (t) => {
  const reversed = { ...provider, tools: [...provider.tools].reverse() };
  const declared = contractDigest(provider.tools.map(visibleTool));
  assert.equal(declared, everyToolDigest);
  for (const providers of [[provider], [reversed]]) {
    const host = await startHost(t, { ...scenario(authenticated, { tokens }), providers });
    for (const era of eras) {
      const client = await connect(t, host, era, '/mcp', 'writer');
      assert.equal(client.getNegotiatedProtocolVersion(), protocol[era]);
      assert.equal(contractDigest(await visible(client)), everyToolDigest, era);
    }
  }
});

test('valid calls answer the same in both protocols', async (t) => {
  const host = await startHost(t, scenario(authenticated, { tokens }));
  for (const era of eras) {
    const client = await connect(t, host, era, '/mcp', 'writer');
    const calls: [string, Record<string, unknown>, unknown][] = [
      ['synthetic_echo', { text: 'héllo 😀' }, { text: 'héllo 😀' }],
      ['synthetic_admin', {}, { text: 'admin' }],
      ['synthetic_note', { text: 'kept by no one' }, { text: 'kept by no one' }],
      ['synthetic_wait', { ms: 0 }, { waitedMs: 0 }],
    ];
    for (const [name, args, expected] of calls) {
      const result = await client.callTool({ name, arguments: args });
      assert.deepEqual(result.structuredContent, expected, `${era} ${name}`);
      const [block] = result.content as { text: string }[];
      assert.deepEqual(JSON.parse(block!.text), expected, `${era} ${name}`);
    }
  }
  const audit = await audited(host, 8);
  assert.equal(audit.length, 8);
  assert.ok(audit.every((record) => record.outcome === 'ok'));
  assert.ok(!JSON.stringify(audit).includes('kept by no one'));
});

test('row 4: invalid input and hidden tools never reach a handler', async (t) => {
  const host = await startHost(t, scenario({ expose: ['synthetic_echo', 'synthetic_admin'] }));
  const invalid = [
    '{}',
    '{"text":1}',
    '{"text":"a","more":true}',
    '{"text":"a","__proto__":{}}',
    `{"text":"${'x'.repeat(1001)}"}`,
  ];
  // Not permitted, not exposed and not there at all look the same.
  const hidden = ['synthetic_admin', 'synthetic_wait'];
  for (const era of eras) {
    const client = await connect(t, host, era);
    for (const args of invalid) {
      const code = await refused(client, 'synthetic_echo', JSON.parse(args));
      assert.equal(code, 'invalid_arguments', `${era} ${args}`);
    }
    const absent = await rejection(client, 'synthetic_none');
    assert.equal(absent.code, -32602, era);
    assert.match(absent.message, /Unknown tool/, era);
    for (const name of hidden) {
      assert.deepEqual(await rejection(client, name), absent, `${era} ${name}`);
    }
  }
  for (const name of [...hidden, 'synthetic_none']) {
    assert.deepEqual(await unknown(host, name, '{"not":"checked"}'), unknownTool, name);
  }
  // Arguments that are no object may be refused by the tool or by the protocol layer.
  for (const args of ['"text"', 'null']) {
    const { message } = await post(host, callBody('synthetic_echo', args));
    if (message.error) continue;
    assert.equal(JSON.parse(message.result.content[0].text).error.code, 'invalid_arguments', args);
  }
  assert.deepEqual((await host.events()).calls, []);
  const count = eras.length * (invalid.length + hidden.length + 1) + hidden.length + 1 + 2;
  const outcomes = (await audited(host, count)).map((record) => record.outcome);
  assert.equal(outcomes.length, count);
  const refusals = ['invalid_arguments', 'unknown_tool', 'rejected'];
  assert.ok(outcomes.every((outcome) => refusals.includes(outcome)), outcomes.join());
});

test('invalid arguments are answered with where they fail', async (t) => {
  const host = await startHost(t, scenario({ expose: ['synthetic_echo', 'synthetic_wait'] }));
  for (const [name, args, paths] of [
    ['synthetic_echo', '{}', ['/text']],
    ['synthetic_echo', '{"text":1,"more":true}', ['', '/text']],
    ['synthetic_wait', '{"ms":60001}', ['/ms']],
  ] as const) {
    assert.deepEqual(await refusedPaths(host, name, args), paths, args);
  }
});

test('row 5: a public caller has only what the endpoint grants', async (t) => {
  const host = await startHost(t, scenario());
  const client = await connect(t, host, 'auto');
  const names = (await visible(client)).map((tool) => tool.name);
  assert.deepEqual(names.sort(), readTools.filter((name) => name !== 'synthetic_admin').sort());
  assert.deepEqual(await unknown(host, 'synthetic_admin'), unknownTool);
});

test('row 5: a token that is missing, unknown, expired or for another audience', async (t) => {
  const other = { ...authenticated, id: 'other', path: '/other' };
  const base = scenario(authenticated, { tokens });
  base.config.endpoints.push(endpoint(other));
  const host = await startHost(t, base);
  const call = callBody('synthetic_echo', '{"text":"a"}');
  assert.equal((await post(host, call)).status, 401, 'no token');
  for (const name of ['nobody', 'expired', 'elsewhere']) {
    assert.equal((await post(host, call, bearer(name))).status, 401, name);
  }
  assert.equal((await post(host, call, { path: '/other', ...bearer('reader') })).status, 401);
  assert.deepEqual(await host.events(), { calls: [], audit: [] });
  assert.equal((await post(host, call, bearer('reader'))).status, 200);
  assert.equal((await post(host, call, { path: '/other', ...bearer('elsewhere') })).status, 200);
});

test('row 5: a visible tool without its scope', async (t) => {
  const host = await startHost(t, scenario(authenticated, { tokens, policy: 'show_all' }));
  const client = await connect(t, host, 'auto', '/mcp', 'reader');
  assert.equal((await visible(client)).length, everyTool.length);
  assert.equal(await refused(client, 'synthetic_admin'), 'insufficient_scope');
  assert.equal(await refused(client, 'synthetic_note', { text: 'a' }), 'insufficient_scope');
  assert.deepEqual((await host.events()).calls, []);
  const outcomes = (await audited(host, 2)).map((record) => record.outcome);
  assert.deepEqual(outcomes, ['insufficient_scope', 'insufficient_scope']);
});

test('row 5: a policy that fails denies', async (t) => {
  const host = await startHost(t, scenario({}, { policy: 'fail' }));
  const client = await connect(t, host, 'auto');
  assert.deepEqual(await visible(client), []);
  assert.deepEqual(await unknown(host, 'synthetic_echo', '{"text":"a"}'), unknownTool);
  assert.deepEqual((await host.events()).calls, []);
});

test('row 6: every request is checked, also on a connection already used', async (t) => {
  const host = await startHost(t, scenario(authenticated, { tokens }));
  const call = callBody('synthetic_admin');
  const first = await post(host, call, bearer('writer'));
  assert.deepEqual(first.message.result.structuredContent, { text: 'admin' });
  assert.deepEqual(await unknown(host, 'synthetic_admin', '{}', bearer('reader')), unknownTool);
  assert.equal((await post(host, call)).status, 401);
  assert.equal((await host.events()).calls.length, 1);
});

test('row 6: a bad Host or Origin is refused, with or without a token', async (t) => {
  const hosts = new Map<string, { host: Host; accepted: number }>();
  for (const vector of load('../contract/vectors/http.json')) {
    const { allowedHosts, allowedOrigins, accepted, origin } = vector;
    const key = JSON.stringify([allowedHosts, allowedOrigins]);
    let entry = hosts.get(key);
    if (!entry) {
      const base = scenario({}, { tokens });
      base.config.endpoints.push(endpoint({ ...authenticated, id: 'other', path: '/other' }));
      if (allowedHosts || allowedOrigins) base.config.http = { allowedHosts, allowedOrigins };
      entry = { host: await startHost(t, base), accepted: 0 };
      hosts.set(key, entry);
    }
    const headers = { host: vector.host, ...(origin === undefined ? {} : { origin }) };
    const signed = { ...headers, ...bearer('elsewhere').headers };
    const call = callBody('synthetic_echo', '{"text":"a"}');
    for (const raw of [{ headers }, { path: '/other', headers: signed }]) {
      const { status } = await post(entry.host, call, raw);
      assert.equal(status, accepted ? 200 : 403, vector.name);
      if (accepted) entry.accepted++;
    }
    assert.equal((await entry.host.events()).calls.length, entry.accepted, vector.name);
  }
});

test('limits: body, time and result size', async (t) => {
  const base = scenario();
  base.config.http = { maxRequestBytes: 2000 };
  const host = await startHost(t, base);
  const large = callBody('synthetic_echo', `{"text":"${'x'.repeat(2000)}"}`);
  assert.equal((await post(host, large)).status, 413);
  assert.deepEqual((await host.events()).calls, []);
  for (const era of eras) {
    const client = await connect(t, host, era);
    assert.equal(await refused(client, 'synthetic_slow'), 'timeout', era);
    assert.equal(await refused(client, 'synthetic_fail', { mode: 'too_large' }), 'result_too_large');
  }
  // The handler hears of its time limit, though it may only do so after the answer.
  await until(host, ({ calls }) => {
    const slow = calls.filter((call) => call.tool === 'synthetic_slow');
    return slow.length === eras.length && slow.every((call) => call.aborted);
  });
});

test('errors carry their code and nothing of the exception', async (t) => {
  const host = await startHost(t, scenario());
  for (const era of eras) {
    const client = await connect(t, host, era);
    await client.listTools();
    for (const [mode, code] of [
      ['throw', 'internal'],
      ['not_found', 'not_found'],
      ['bad_output', 'internal'],
    ] as const) {
      assert.equal(await refused(client, 'synthetic_fail', { mode }), code, `${era} ${mode}`);
    }
  }
});

/** Cancels a running call by `cancel`, and checks that the handler and the audit both learn it. */
async function cancelled(t: TestContext, host: Host, cancel: AbortController, call: Promise<unknown>) {
  const outcome = assert.rejects(call);
  await until(host, ({ calls }) => calls.length > 0);
  cancel.abort();
  await outcome;
  await until(host, ({ calls }) => calls.at(-1)!.aborted);
  const record = await until(host, ({ audit }) => audit.at(-1));
  assert.equal(record.outcome, 'canceled');
}

test('closing the connection cancels the call', async (t) => {
  const host = await startHost(t, scenario());
  const cancel = new AbortController();
  const call = post(host, callBody('synthetic_wait', '{"ms":20000}'), { signal: cancel.signal });
  await cancelled(t, host, cancel, call);
});

test('a 2026-07-28 client that cancels ends the call', async (t) => {
  const host = await startHost(t, scenario());
  const client = await connect(t, host, 'auto');
  const cancel = new AbortController();
  const params = { name: 'synthetic_wait', arguments: { ms: 20000 } };
  await cancelled(t, host, cancel, client.callTool(params, { signal: cancel.signal }));
});
