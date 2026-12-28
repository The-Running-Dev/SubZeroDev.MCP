// The host's configuration. It is written by the operator and is the only place an address comes
// from: no tool takes one.

import type { ServerConfig } from '@subzerodevelopment/mcp-server';
import { resolve } from 'node:path';

export interface SourceConfig {
  sourceId: string;
  /** The origin the site is published at, as the bundle's `siteUrl` has it. */
  siteUrl: string;
  baseUrl: string;
  /** A build output to read instead of the site, as an absolute path. */
  folder?: string;
}

export interface HostConfig {
  sources: SourceConfig[];
  /** How long after one read of a source the next one starts. */
  refreshSeconds: number;
  /** How long a new manifest must stay the same before its snapshot is served. */
  confirmSeconds: number;
  /** How long the documents of one snapshot may take to read. */
  loadSeconds: number;
  /** How long after it was last verified a snapshot is no longer served. */
  maxStaleSeconds: number;
  /** What the server accepts of a request. The server checks the values. */
  http?: NonNullable<ServerConfig['http']>;
}

const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);
const day = 86_400;

function fail(detail: string): never {
  throw new Error(`Configuration: ${detail}`);
}

function record(value: unknown, what: string, members: string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(`${what} must be an object`);
  }
  const unknown = Object.keys(value).find((name) => !members.includes(name));
  if (unknown !== undefined) fail(`${what} has an unknown member ${unknown}`);
  return value as Record<string, unknown>;
}

function seconds(value: unknown, name: string, fallback: number, least: number, most: number) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || (value as number) < least || (value as number) > most) {
    fail(`${name} must be a whole number from ${least} to ${most}`);
  }
  return value as number;
}

const parsed = (url: string, base?: string) => {
  try {
    return new URL(url, base);
  } catch {
    return undefined;
  }
};

/** Checks a configuration. A relative `folder` is taken from `directory`. */
export function readConfig(value: unknown, directory: string): HostConfig {
  const top = record(value, 'the configuration', [
    'sources',
    'refreshSeconds',
    'confirmSeconds',
    'loadSeconds',
    'maxStaleSeconds',
    'http',
  ]);
  if (!Array.isArray(top.sources) || !top.sources.length) fail('sources must be a list');

  const sources = top.sources.map((entry: unknown): SourceConfig => {
    const source = record(entry, 'a source', ['sourceId', 'siteUrl', 'baseUrl', 'folder']);
    const { sourceId, siteUrl, baseUrl = '/', folder } = source;
    if (typeof sourceId !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(sourceId)) {
      fail('sourceId must be lowercase letters, digits and hyphens');
    }
    const site = typeof siteUrl === 'string' ? parsed(siteUrl) : undefined;
    if (!site || site.origin !== siteUrl) {
      fail(`${sourceId}: siteUrl must be an origin, such as https://example.com`);
    }
    if (site.protocol !== 'https:' && !(site.protocol === 'http:' && loopback.has(site.hostname))) {
      fail(`${sourceId}: siteUrl must use https`);
    }
    // A base of "//host/" would name another host, and a dot segment another folder.
    if (
      typeof baseUrl !== 'string' ||
      !baseUrl.startsWith('/') ||
      !baseUrl.endsWith('/') ||
      baseUrl.startsWith('//') ||
      parsed(baseUrl, site.origin)?.pathname !== baseUrl
    ) {
      fail(`${sourceId}: baseUrl must be a path that starts and ends with /`);
    }
    if (folder !== undefined && (typeof folder !== 'string' || !folder)) {
      fail(`${sourceId}: folder must be a path`);
    }
    return {
      sourceId,
      siteUrl: site.origin,
      baseUrl,
      ...(folder === undefined ? {} : { folder: resolve(directory, folder) }),
    };
  });

  const ids = sources.map((source) => source.sourceId);
  if (new Set(ids).size !== ids.length) fail('two sources have the same sourceId');

  const refreshSeconds = seconds(top.refreshSeconds, 'refreshSeconds', 300, 1, day);
  const confirmSeconds = seconds(top.confirmSeconds, 'confirmSeconds', 30, 1, 3600);
  const loadSeconds = seconds(top.loadSeconds, 'loadSeconds', 600, 1, 3600);
  const maxStaleSeconds = seconds(top.maxStaleSeconds, 'maxStaleSeconds', day, 1, 30 * day);
  // A shorter limit would drop a healthy source between two reads of it.
  if (maxStaleSeconds < 2 * refreshSeconds + confirmSeconds) {
    fail('maxStaleSeconds must be at least twice refreshSeconds plus confirmSeconds');
  }
  const http =
    top.http === undefined
      ? undefined
      : record(top.http, 'http', ['allowedHosts', 'allowedOrigins', 'maxRequestBytes']);
  return {
    sources,
    refreshSeconds,
    confirmSeconds,
    loadSeconds,
    maxStaleSeconds,
    ...(http ? { http } : {}),
  };
}

/** `address:port`, an IPv6 address in brackets. */
export function readListen(value: string): { address: string; port: number } {
  const [, address, port] = /^(\[[0-9a-fA-F:.]+\]|[^:[\]]+):([0-9]{1,5})$/.exec(value) ?? [];
  if (address === undefined || Number(port) > 65535) {
    throw new Error('--listen takes <address>:<port>, such as 127.0.0.1:3000 or [::1]:3000');
  }
  return { address: address.replace(/^\[|\]$/g, ''), port: Number(port) };
}
