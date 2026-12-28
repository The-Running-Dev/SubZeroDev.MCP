// Runs the content host's image over a folder and asks it what a deployment would ask.
//   node scripts/check-image.ts <image>

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { published, site } from '../hosts/content-host/test/published.ts';

const image = process.argv[2];
if (!image) throw new Error('Usage: node scripts/check-image.ts <image>');

function docker(...args: string[]) {
  const run = spawnSync('docker', args, { encoding: 'utf8' });
  if (run.status !== 0) throw new Error(`docker ${args[0]}: ${run.stderr}`);
  return run.stdout.trim();
}

// The host says what is wrong on stderr.
function logs(id: string) {
  const run = spawnSync('docker', ['logs', id], { encoding: 'utf8' });
  return `${run.stdout}${run.stderr}`;
}

const folder = mkdtempSync(join(tmpdir(), 'mcp-image-'));
// The image's user is not the one that made these.
const open = (path: string) => chmodSync(path, 0o755);
for (const [path, text] of published({ 'docs/a': 'A sentence about installing.' }).files) {
  const file = join(folder, 'build', 'mcp-content', 'v1', path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text, { mode: 0o644 });
  for (let at = dirname(file); at.startsWith(folder); at = dirname(at)) open(at);
}
const source = { sourceId: 'product', siteUrl: site, folder: 'build' };
writeFileSync(join(folder, 'host.json'), JSON.stringify({ sources: [source] }), { mode: 0o644 });

let id: string | undefined;
try {
  id = docker(
    'run',
    '--detach',
    '--read-only',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--publish',
    '127.0.0.1::3000',
    '--volume',
    `${folder}:/config:ro`,
    image,
  );
  const port = Number(docker('port', id, '3000/tcp').split('\n')[0]!.split(':').pop());
  const url = `http://127.0.0.1:${port}`;

  let status = 0;
  for (let tries = 0; status !== 200 && tries < 150; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    status = await fetch(`${url}/ready`).then(
      (answer) => answer.status,
      () => 0,
    );
  }
  assert.equal(status, 200, 'not ready');

  const body =
    '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"content_list","arguments":{}}}';
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  const listed = await fetch(`${url}/mcp`, { method: 'POST', headers, body });
  assert.equal(listed.status, 200);
  assert.match(await listed.text(), /docs\/a/);

  // `fetch` will not send another Host.
  const foreign = await new Promise<number>((resolve, reject) => {
    const options = { host: '127.0.0.1', port, path: '/mcp', method: 'POST' };
    request({ ...options, headers: { ...headers, host: 'docs.test' } }, (answer) => {
      answer.resume();
      resolve(answer.statusCode!);
    })
      .on('error', reject)
      .end(body);
  });
  assert.equal(foreign, 403);

  assert.notEqual(docker('exec', id, 'id', '-u'), '0');
  docker('stop', '--time', '20', id);
  assert.equal(docker('inspect', '--format', '{{.State.ExitCode}}', id), '0');
  console.log('check-image: OK');
} catch (error) {
  if (id) console.error(logs(id));
  throw error;
} finally {
  if (id) docker('rm', '--force', id);
  rmSync(folder, { recursive: true, force: true });
}
