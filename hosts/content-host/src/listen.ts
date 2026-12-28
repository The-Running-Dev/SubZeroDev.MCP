// The content tools over HTTP, with a readiness endpoint. The server checks Host, Origin and the
// size of a request; the limits on connections and on time are set here.

import { toNodeListener } from '@subzerodevelopment/mcp-server';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ContentHost } from './host.ts';

export const readinessPath = '/ready';

export interface ListenOptions {
  address: string;
  port: number;
  /** For the headers of a request to arrive. */
  headersTimeoutMs?: number;
  /** For a whole request to arrive. At least `headersTimeoutMs`. */
  requestTimeoutMs?: number;
  /** How long a connection may go without a byte either way, as when an answer is not read. */
  idleTimeoutMs?: number;
  /** Further connections are dropped. */
  maxConnections?: number;
  /** How long `close` waits for requests under way before it drops their connections. */
  graceMs?: number;
}

export interface Listener {
  port: number;
  /** Stops accepting, then closes the host. */
  close(): Promise<void>;
}

export async function listen(host: ContentHost, options: ListenOptions): Promise<Listener> {
  const {
    address,
    port,
    headersTimeoutMs = 10_000,
    requestTimeoutMs = 30_000,
    idleTimeoutMs = 30_000,
    maxConnections = 256,
    graceMs = 5000,
  } = options;
  const mcp = toNodeListener(host.server);
  const server = createServer(
    {
      headersTimeout: headersTimeoutMs,
      requestTimeout: requestTimeoutMs,
      // How often the two limits are looked at. Node's own interval is 30 seconds.
      connectionsCheckingInterval: Math.min(1000, headersTimeoutMs),
    },
    (incoming, outgoing) => {
      // A request sent before the last one is answered has no connection to answer on yet. Node
      // would hold any number of them, and their answers, for a client that reads none.
      if (!outgoing.socket) return void incoming.socket.destroy();
      if (incoming.url?.split('?', 1)[0] !== readinessPath) return mcp(incoming, outgoing);
      // Answered for any Host: whoever probes it names the host by an address of its own, and it
      // says nothing that content_sources does not.
      if (incoming.method !== 'GET' && incoming.method !== 'HEAD') {
        outgoing.writeHead(405, { allow: 'GET, HEAD', connection: 'close' }).end();
        return;
      }
      const ready = host.serving();
      outgoing
        .writeHead(ready ? 200 : 503, {
          'content-type': 'application/json',
          'cache-control': 'no-store',
        })
        .end(JSON.stringify({ ready }));
    },
  );
  server.maxConnections = maxConnections;
  server.timeout = idleTimeoutMs;
  server.listen(port, address);
  // Rejects when the address cannot be listened on.
  await once(server, 'listening');

  return {
    port: (server.address() as AddressInfo).port,
    async close() {
      const closed = new Promise<void>((done) => server.close(() => done()));
      const drop = setTimeout(() => server.closeAllConnections(), graceMs);
      await closed;
      clearTimeout(drop);
      await host.close();
    },
  };
}
