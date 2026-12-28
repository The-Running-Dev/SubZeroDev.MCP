import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { Agent, request } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { published, site } from '../test/published.ts';
import { readConfig, readListen } from './config.ts';
import { createContentHost } from './host.ts';
import { listen, type ListenOptions } from './listen.ts';

const main = fileURLToPath(new URL('main.ts', import.meta.url));

function temporary(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'mcp-listen-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  for (const [path, text] of published({ 'docs/a': 'A sentence about installing.' }).files) {
    const file = join(folder, 'build', 'mcp-content', 'v1', path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  return folder;
}

const source = { sourceId: 'product', siteUrl: site };

async function served(
  t: TestContext,
  over: object = {},
  options: Partial<ListenOptions> = {},
  extra: Partial<Parameters<typeof createContentHost>[0]> = {},
) {
  const folder = temporary(t);
  const config = readConfig({ sources: [{ ...source, folder: 'build' }], ...over }, folder);
  const host = createContentHost({ config, log: () => {}, ...extra });
  await host.ready;
  const listener = await listen(host, { address: '127.0.0.1', port: 0, ...options });
  t.after(() => listener.close());
  return { folder, host, port: listener.port, url: `http://127.0.0.1:${listener.port}` };
}

/** A request with headers as given; `fetch` will not send another Host. */
function send(port: number, headers: Record<string, string>, body: string, path = '/mcp') {
  return new Promise<number>((resolve, reject) => {
    const sent = request({ host: '127.0.0.1', port, path, method: 'POST', headers }, (answer) => {
      answer.resume();
      resolve(answer.statusCode!);
    });
    sent.on('error', reject);
    sent.end(body);
  });
}

const json = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
};
const listTools = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}';

async function answers(client: Client) {
  const { tools } = await client.listTools();
  const results = [];
  for (const [name, args] of [
    ['content_sources', {}],
    ['content_list', {}],
    ['content_search', { query: 'installing' }],
    ['content_get', { source: 'product', document: 'docs/a' }],
    ['content_get', { source: 'product', document: 'docs/none' }],
  ] as const) {
    const result = (await client.callTool({ name, arguments: args })) as any;
    const value = result.structuredContent ?? JSON.parse(result.content[0].text).error.code;
    // When each process verified the snapshot.
    results.push(JSON.parse(JSON.stringify(value, (key, v) => (key === 'verifiedAt' ? '' : v))));
  }
  const { resources } = await client.listResources();
  const { contents } = await client.readResource({ uri: resources[0]!.uri });
  const [read] = contents as { text: string }[];
  const resource = JSON.parse(read!.text, (key, v) => (key === 'verifiedAt' ? '' : v));
  assert.deepEqual(resource, results[3]);
  return { tools: tools.map((tool) => tool.name).sort(), resources, results };
}

test('the tools answer over HTTP as they do over stdio', async (t) => {
  const { folder, url } = await served(t);
  const config = join(folder, 'host.json');
  writeFileSync(config, JSON.stringify({ sources: [{ ...source, folder: 'build' }] }));

  const clients = [new Client({ name: 'http', version: '1' }), new Client({ name: 'stdio', version: '1' })];
  await clients[0]!.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`)));
  await clients[1]!.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [main, '--config', config],
      stderr: 'ignore',
    }),
  );
  t.after(() => Promise.all(clients.map((client) => client.close())));

  const [overHttp, overStdio] = [await answers(clients[0]!), await answers(clients[1]!)];
  assert.equal(overHttp.tools.length, 5);
  assert.deepEqual(overHttp, overStdio);
});

test('a request with a foreign Host or Origin, or too long, or for another path, is refused', async (t) => {
  const { port } = await served(t, { http: { maxRequestBytes: 200 } });
  const host = `localhost:${port}`;
  assert.equal(await send(port, { ...json, host }, listTools), 200);
  assert.equal(await send(port, { ...json, host: 'docs.test' }, listTools), 403);
  assert.equal(await send(port, { ...json, host, origin: 'http://localhost' }, listTools), 403);
  assert.equal(await send(port, { ...json, host }, listTools + ' '.repeat(200)), 413);
  assert.equal(await send(port, { ...json, host }, listTools, '/mcp/'), 404);
});

test('the Host and Origin names of the configuration are the ones accepted', async (t) => {
  const http = { allowedHosts: ['docs.test'], allowedOrigins: ['https://app.test'] };
  const { port, url } = await served(t, { http });
  const headers = { ...json, host: 'docs.test', origin: 'https://app.test' };
  assert.equal(await send(port, headers, listTools), 200);
  assert.equal(await send(port, { ...json, host: `localhost:${port}` }, listTools), 403);
  // Whoever probes readiness names the host by its own address.
  assert.equal((await fetch(`${url}/ready`)).status, 200);
});

test('a configuration the server would not accept does not start', () => {
  for (const http of [
    { allowedHosts: [] },
    { allowedHosts: ['*'] },
    { allowedOrigins: ['https://app.test/'] },
    { maxRequestBytes: 0 },
  ]) {
    const config = readConfig({ sources: [source], http }, tmpdir());
    assert.throws(() => createContentHost({ config, log: () => {} }), { code: 'config_invalid' });
  }
  assert.throws(() => readConfig({ sources: [source], http: { port: 1 } }, tmpdir()), /Configuration/);
  assert.throws(() => readConfig({ sources: [source], http: [] }, tmpdir()), /Configuration/);
});

test('the host is ready only while a source has a snapshot it serves', async (t) => {
  let time = 0;
  let found = false;
  const { files } = published({ 'docs/a': 'text' });
  const timing = { refreshSeconds: 1, confirmSeconds: 1, maxStaleSeconds: 60 };
  const config = readConfig({ sources: [source], ...timing }, tmpdir());
  const host = createContentHost({
    config,
    log: () => {},
    now: () => time,
    fetch: (async (url: string) => {
      const file = found ? files.get(String(url).split('/mcp-content/v1/')[1]!) : undefined;
      return new Response(file ?? null, { status: file === undefined ? 404 : 200 });
    }) as typeof fetch,
  });
  const listener = await listen(host, { address: '127.0.0.1', port: 0 });
  t.after(() => listener.close());
  const ready = async (method = 'GET') => {
    const answer = await fetch(`http://127.0.0.1:${listener.port}/ready?probe=1`, { method });
    return [answer.status, method === 'GET' && answer.status !== 405 ? await answer.json() : null];
  };
  assert.deepEqual(await ready(), [503, { ready: false }]);
  assert.deepEqual(await ready('HEAD'), [503, null]);
  assert.deepEqual(await ready('POST'), [405, null]);
  found = true;
  // The next round of the refresh loop reads the site.
  for (let tries = 0; !host.serving() && tries < 200; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.deepEqual(await ready(), [200, { ready: true }]);
  // Not verified again within the stale limit.
  found = false;
  time = 60_001;
  assert.deepEqual(await ready(), [503, { ready: false }]);
});

// Node's own limits would drop these too, but only after a minute or more.
test('a slow request is dropped, and so are connections past the limit', { timeout: 10_000 }, async (t) => {
  const { port } = await served(t, {}, { headersTimeoutMs: 200, requestTimeoutMs: 400, maxConnections: 2 });
  const open = () => {
    const socket = connect(port, '127.0.0.1');
    socket.on('error', () => {});
    let received = '';
    socket.on('data', (chunk) => (received += chunk));
    // A dropped connection may arrive as a reset, which `once` would reject on.
    const closed = new Promise<string>((done) => socket.on('close', () => done(received)));
    t.after(() => socket.destroy());
    return { socket, closed };
  };
  const headers = open();
  headers.socket.write('POST /mcp HTTP/1.1\r\nhost: localhost\r\n');
  const body = open();
  body.socket.write(
    'POST /mcp HTTP/1.1\r\nhost: localhost\r\ncontent-type: application/json\r\ncontent-length: 50\r\n\r\n{',
  );
  await Promise.all([once(headers.socket, 'connect'), once(body.socket, 'connect')]);
  const third = open();
  third.socket.write('GET /ready HTTP/1.1\r\nhost: localhost\r\nconnection: close\r\n\r\n');
  assert.equal(await third.closed, '');
  assert.match(await headers.closed, /^(HTTP\/1\.1 408|$)/);
  assert.match(await body.closed, /^(HTTP\/1\.1 408|$)/);
});

const half = 'POST /mcp HTTP/1.1\r\nhost: localhost\r\ncontent-length: 50\r\n\r\n{';
const probe = 'GET /ready HTTP/1.1\r\nhost: localhost\r\n\r\n';

test('a connection that stands still is dropped', { timeout: 10_000 }, async (t) => {
  const slow = { headersTimeoutMs: 60_000, requestTimeoutMs: 60_000, idleTimeoutMs: 200 };
  const { port } = await served(t, {}, slow);
  const socket = connect(port, '127.0.0.1');
  socket.on('error', () => {});
  t.after(() => socket.destroy());
  const dropped = new Promise((done) => socket.on('close', done));
  socket.write(half);
  await dropped;
});

test('a request sent before the last one is answered ends the connection', { timeout: 10_000 }, async (t) => {
  const { port } = await served(t);
  const socket = connect(port, '127.0.0.1');
  socket.on('error', () => {});
  t.after(() => socket.destroy());
  let received = '';
  socket.on('data', (chunk) => (received += chunk));
  const dropped = new Promise((done) => socket.on('close', done));
  socket.write(probe.repeat(50));
  await dropped;
  assert.ok((received.match(/HTTP\/1\.1 /g)?.length ?? 0) <= 1, received);
});

test('requests sent one after another share a connection', async (t) => {
  const { port } = await served(t);
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  const ports = new Set<number>();
  for (let count = 0; count < 25; count++) {
    await new Promise<void>((resolve, reject) => {
      const options = { host: '127.0.0.1', port, path: '/mcp', method: 'POST', agent };
      const headers = { ...json, host: `localhost:${port}` };
      const sent = request({ ...options, headers }, (answer) => {
        ports.add(answer.socket.localPort!);
        assert.equal(answer.statusCode, 200);
        answer.resume().on('end', resolve);
      });
      sent.on('error', reject);
      sent.end(listTools);
    });
  }
  assert.equal(ports.size, 1);
});

test('closing drops what does not finish in time', { timeout: 10_000 }, async (t) => {
  const folder = temporary(t);
  const host = createContentHost({
    config: readConfig({ sources: [{ ...source, folder: 'build' }] }, folder),
    log: () => {},
  });
  await host.ready;
  const listener = await listen(host, { address: '127.0.0.1', port: 0, graceMs: 500 });
  const socket = connect(listener.port, '127.0.0.1');
  socket.on('error', () => {});
  socket.write(half);
  await once(socket, 'connect');
  await new Promise((resolve) => setTimeout(resolve, 50));
  const dropped = new Promise((done) => socket.on('close', done));
  const started = performance.now();
  await listener.close();
  // The request under way is given its time first.
  assert.ok(performance.now() - started >= 450);
  await dropped;
  await assert.rejects(fetch(`http://127.0.0.1:${listener.port}/ready`));
});

test('an address to listen on is a host and a port', () => {
  assert.deepEqual(readListen('127.0.0.1:3000'), { address: '127.0.0.1', port: 3000 });
  assert.deepEqual(readListen('[::1]:0'), { address: '::1', port: 0 });
  assert.deepEqual(readListen('0.0.0.0:80'), { address: '0.0.0.0', port: 80 });
  for (const value of ['3000', ':3000', 'localhost', '::1:3000', 'a:65536', 'a:-1', 'a:3000 ']) {
    assert.throws(() => readListen(value), /--listen/, value);
  }
});

test('the program listens, says where, and stops when told to', async (t) => {
  const folder = temporary(t);
  const config = join(folder, 'host.json');
  writeFileSync(config, JSON.stringify({ sources: [{ ...source, folder: 'build' }] }));
  const child = spawn(process.execPath, [main, '--config', config, '--listen', '127.0.0.1:0'], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  t.after(() => child.kill('SIGKILL'));
  let logged = '';
  const port = await new Promise<number>((resolve, reject) => {
    child.stderr.on('data', (chunk) => {
      logged += chunk;
      const found = /"event":"listening","address":"127.0.0.1","port":([0-9]+)/.exec(logged);
      if (found) resolve(Number(found[1]));
    });
    child.once('exit', () => reject(new Error(logged)));
  });
  assert.equal((await fetch(`http://127.0.0.1:${port}/ready`)).status, 200);
  // Windows ends a process on a signal without letting it answer.
  child.kill('SIGTERM');
  const [code] = await once(child, 'exit');
  if (process.platform !== 'win32') assert.equal(code, 0);
});
