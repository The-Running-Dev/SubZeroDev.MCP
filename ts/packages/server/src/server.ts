import { randomUUID } from 'node:crypto';
import {
  createMcpHandler,
  Server,
  type McpRequestContext,
} from '@modelcontextprotocol/server';
import { hostAllowed, originAllowed, readBody } from './http.ts';
import { createPipeline, type Hooks } from './pipeline.ts';
import { answer, listed, separateArguments, type Call } from './protocol.ts';
import { serveResources, toolBehind } from './resources.ts';
import { checkStartup } from './startup.ts';
import { serveEndpointOnStdio, type StdioHandle, type StdioStreams } from './stdio.ts';
import type { Caller, Provider, ServerConfig } from './types.ts';
import { isObject } from './validate.ts';

export interface McpServerOptions extends Hooks {
  config: ServerConfig;
  providers: readonly Provider[];
  /**
   * The caller of a request to an authenticated endpoint, or `null` when the request carries no
   * valid token. It checks the token's signature, expiry and audience. Without it, every request
   * to an authenticated endpoint is refused.
   */
  authenticate?: (request: Request, endpoint: string) => Caller | null | Promise<Caller | null>;
  serverInfo?: { name: string; version: string };
}

export interface McpServerHandle {
  /** Serves one HTTP request. The `Host` header must be on the request. */
  fetch(request: Request): Promise<Response>;
  /**
   * Serves one public endpoint, named by its `id`, over a pipe: by default this process's stdin and
   * stdout. Nothing else may then write to stdout.
   */
  stdio(endpoint: string, streams?: StdioStreams): StdioHandle;
  close(): Promise<void>;
}

const refuse = (status: number, message: string, code = -32000, headers?: Record<string, string>) =>
  Response.json(
    { jsonrpc: '2.0', error: { code, message }, id: null },
    { status, ...(headers ? { headers } : {}) },
  );

// Read to its end, so that what became of a call is known before it is answered.
async function complete(response: Response, disconnected: AbortSignal): Promise<Response> {
  if (!response.body) return response;
  const reader = response.body.getReader();
  const release = () => void reader.cancel().catch(() => {});
  disconnected.addEventListener('abort', release);
  if (disconnected.aborted) release();
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
  } finally {
    disconnected.removeEventListener('abort', release);
  }
  const { status, headers } = response;
  return new Response(Buffer.concat(chunks), { status, headers });
}

export function createMcpServer(options: McpServerOptions): McpServerHandle {
  const { http, endpoints } = checkStartup(options.config, options.providers);
  const { authenticate, serverInfo = { name: 'subzerodev-mcp', version: '0.0.0' } } = options;
  const limit = http.maxRequestBytes ?? 65536;
  const pipeline = createPipeline(options);
  const running = new Set<AbortController>();
  const pipes = new Set<StdioHandle>();
  let closed = false;

  const handler = createMcpHandler(
    (context: McpRequestContext) => {
      const call = context.authInfo?.extra?.call as Call;
      const { resources } = call.endpoint;
      const server = new Server(serverInfo, {
        capabilities: { tools: {}, ...(resources ? { resources: {} } : {}) },
      });
      if (resources) {
        serveResources(server, pipeline, call.endpoint, ({ signal }) => ({
          call,
          cancel: AbortSignal.any([signal, call.signal]),
        }));
      }
      server.setRequestHandler('tools/list', async () => ({
        tools: (await pipeline.visibleTools(call, call.signal)).map(listed),
      }));
      server.setRequestHandler('tools/call', async (request, { mcpReq }) => {
        const cancel = AbortSignal.any([mcpReq.signal, call.signal]);
        const { name } = request.params;
        call.recorded = true;
        return answer(await pipeline.call(call, name, call.arguments, cancel), call.correlationId);
      });
      return server;
    },
    // Nothing here changes while the server runs, so no subscription stream is held open.
    { maxSubscriptions: 0 },
  );

  async function serve(request: Request): Promise<Response> {
    const { headers, method, url, signal } = request;
    if (
      !hostAllowed(headers.get('host'), http.allowedHosts) ||
      !originAllowed(headers.get('origin'), http.allowedOrigins)
    ) {
      return refuse(403, 'Forbidden');
    }
    const body = await readBody(request, limit);
    if (!body) return refuse(413, 'Request body too large');
    const endpoint = endpoints.get(new URL(url).pathname);
    if (!endpoint) return refuse(404, 'Not found');

    let caller: Caller | null = null;
    if (endpoint.access.mode === 'public') {
      caller = { permissions: [...endpoint.access.anonymousPermissions] };
    } else if (authenticate) {
      try {
        caller = await authenticate(new Request(url, { method, headers, signal }), endpoint.id);
      } catch {
        caller = null;
      }
    }
    if (!caller) return refuse(401, 'Unauthorized', -32000, { 'www-authenticate': 'Bearer' });

    let message: unknown;
    if (method === 'POST') {
      const type = headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
      if (type !== 'application/json') return refuse(415, 'Content-Type must be application/json');
      try {
        message = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
      } catch {
        return refuse(400, 'Parse error', -32700);
      }
      // Protocol 2025-06-18 removed batches, and one request is one call here.
      if (Array.isArray(message)) return refuse(400, 'Batches are not supported', -32600);
    }
    const separated = separateArguments(message);
    const stop = new AbortController();
    const call: Call = {
      endpoint,
      caller,
      correlationId: randomUUID(),
      requestBytes: body.byteLength,
      arguments: separated.args,
      signal: AbortSignal.any([signal, stop.signal]),
      recorded: false,
    };
    const sent = isObject(separated.message) ? separated.message : {};
    const behind = toolBehind(endpoint, sent.method);
    const isCall = sent.method === 'tools/call' || behind !== undefined;
    const started = performance.now();
    running.add(stop);
    try {
      const response = await handler.fetch(new Request(url, { method, headers, signal }), {
        authInfo: { token: '', clientId: '', scopes: [], extra: { call } },
        ...(method === 'POST' ? { parsedBody: separated.message } : {}),
      });
      return isCall ? await complete(response, signal) : response;
    } finally {
      running.delete(stop);
      // The SDK answers some calls itself, without the handler above ever running.
      if (isCall && !call.recorded) {
        const name = behind ?? (isObject(sent.params) ? String(sent.params.name) : '');
        await pipeline.record(call, name, signal.aborted ? 'canceled' : 'rejected', started);
      }
    }
  }

  return {
    async fetch(request) {
      if (closed) return refuse(503, 'Server closed');
      try {
        return await serve(request);
      } catch {
        return refuse(500, 'Internal error', -32603);
      }
    },
    stdio(id, streams = {}) {
      if (closed) throw new Error('Server closed');
      const endpoint = [...endpoints.values()].find((known) => known.id === id);
      if (!endpoint) throw new Error(`No endpoint ${id}`);
      const pipe = serveEndpointOnStdio({
        ...streams,
        endpoint,
        pipeline,
        serverInfo,
        maxRequestBytes: limit,
      });
      pipes.add(pipe);
      void pipe.closed.then(() => pipes.delete(pipe));
      return pipe;
    },
    async close() {
      closed = true;
      for (const stop of running) stop.abort();
      await Promise.all([...pipes].map((pipe) => pipe.close()));
      await handler.close();
    },
  };
}
