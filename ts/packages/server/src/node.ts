import { once } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import type { McpServerHandle } from './server.ts';

/** A `node:http` request listener for a server. */
export function toNodeListener(server: McpServerHandle) {
  return (incoming: IncomingMessage, outgoing: ServerResponse): void => {
    void serve(server, incoming, outgoing).catch(() => {
      if (outgoing.headersSent) outgoing.destroy();
      else outgoing.writeHead(500, { connection: 'close' }).end();
    });
  };
}

async function serve(server: McpServerHandle, incoming: IncomingMessage, outgoing: ServerResponse) {
  const disconnected = new AbortController();
  outgoing.on('close', () => {
    if (!outgoing.writableFinished) disconnected.abort();
  });

  // A path is matched exactly, so one the URL parser would rewrite matches nothing.
  const target = incoming.url ?? '';
  const url = new URL(`http://localhost${target.startsWith('/') ? target : '/'}`);
  if (url.pathname !== target.split('?', 1)[0]) url.pathname = '/*';

  const headers = new Headers();
  for (let index = 0; index < incoming.rawHeaders.length; index += 2) {
    const name = incoming.rawHeaders[index] as string;
    if (!name.startsWith(':')) headers.append(name, incoming.rawHeaders[index + 1] as string);
  }
  const method = incoming.method ?? 'GET';
  // `Request` cannot carry these, and no endpoint answers them.
  if (method === 'TRACE' || method === 'TRACK') {
    outgoing.writeHead(405, { connection: 'close' }).end();
    return;
  }
  const request = new Request(url, {
    method,
    headers,
    signal: disconnected.signal,
    ...(method === 'GET' || method === 'HEAD'
      ? {}
      : { body: Readable.toWeb(incoming) as ReadableStream, duplex: 'half' }),
  });

  const response = await server.fetch(request);
  outgoing.writeHead(response.status, {
    ...Object.fromEntries(response.headers),
    ...(incoming.complete ? {} : { connection: 'close' }),
  });
  if (!response.body) {
    outgoing.end();
    return;
  }
  const reader = response.body.getReader();
  const release = () => void reader.cancel().catch(() => {});
  disconnected.signal.addEventListener('abort', release);
  for (;;) {
    const { done, value } = await reader.read();
    if (done || disconnected.signal.aborted) break;
    if (!outgoing.write(value)) await once(outgoing, 'drain', { signal: disconnected.signal });
  }
  outgoing.end();
}
