#!/usr/bin/env node
// Serves the configured sources over stdio, to the program that started this one.

import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { readConfig } from './config.ts';
import { createContentHost, endpointId } from './host.ts';

try {
  const { values } = parseArgs({ options: { config: { type: 'string' } } });
  if (!values.config) throw new Error('Usage: subzerodev-content-host --config <file>');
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
  const host = createContentHost({ config });
  await host.ready;
  await host.server.stdio(endpointId).closed;
  await host.close();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
