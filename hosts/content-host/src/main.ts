#!/usr/bin/env node
// Serves the configured sources: over stdio to the program that started this one, or over HTTP when
// an address is given.

import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { readConfig, readListen } from './config.ts';
import { createContentHost, endpointId } from './host.ts';
import { listen } from './listen.ts';

const stopped = () =>
  new Promise<void>((done) => {
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => done());
  });

try {
  const { values } = parseArgs({
    options: { config: { type: 'string' }, listen: { type: 'string' } },
  });
  if (!values.config) {
    throw new Error('Usage: subzerodev-content-host --config <file> [--listen <address>:<port>]');
  }
  const at = values.listen === undefined ? undefined : readListen(values.listen);
  const file = resolve(values.config);
  const text = await readFile(file, 'utf8');
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // The parser's own message quotes the file.
    throw new Error('Configuration: the file is not JSON');
  }
  const config = readConfig(value, dirname(file));
  // Asked for before the first read, so that no signal that follows is missed.
  const stop = at ? stopped() : undefined;
  const host = createContentHost({ config });
  try {
    await host.ready;
    if (!at) {
      await host.server.stdio(endpointId).closed;
    } else {
      const listener = await listen(host, at);
      const event = { event: 'listening', address: at.address, port: listener.port };
      process.stderr.write(`${JSON.stringify(event)}\n`);
      await stop;
      await listener.close();
    }
  } finally {
    await host.close();
  }
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
