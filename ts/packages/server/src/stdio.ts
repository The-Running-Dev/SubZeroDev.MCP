// One endpoint served to the process at the other end of a pipe: one JSON-RPC message a line. A pipe
// has no Host, Origin or token, so only a public endpoint is served, and the caller holds its
// anonymous permissions. Every later step is the one HTTP runs.

import { randomUUID } from 'node:crypto';
import type { Readable, Writable } from 'node:stream';
import {
  deserializeMessage,
  Server,
  type JSONRPCMessage,
  type RequestId,
  type Transport,
} from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import type { createPipeline } from './pipeline.ts';
import { answer, listed, separateArguments, type Call } from './protocol.ts';
import { serveResources, toolBehind } from './resources.ts';
import type { Endpoint } from './startup.ts';
import { isObject } from './validate.ts';

export interface StdioStreams {
  input?: Readable;
  output?: Writable;
}

export interface StdioHandle {
  /** Resolves when the input has ended or the connection was closed. */
  closed: Promise<void>;
  close(): Promise<void>;
}

export interface StdioOptions extends StdioStreams {
  endpoint: Endpoint;
  pipeline: ReturnType<typeof createPipeline>;
  serverInfo: { name: string; version: string };
  /** The longest line that is read. */
  maxRequestBytes: number;
}

interface Waiting extends Call {
  name: string;
  started: number;
}

const newline = 10;

export function serveEndpointOnStdio(options: StdioOptions): StdioHandle {
  const { endpoint, pipeline, serverInfo, maxRequestBytes } = options;
  const { input = process.stdin, output = process.stdout } = options;
  if (endpoint.access.mode !== 'public') {
    throw new Error(`stdio serves only a public endpoint, and ${endpoint.id} is not one`);
  }
  const permissions = [...endpoint.access.anonymousPermissions];
  const connection = new AbortController();
  // The protocol layer is given an id of our own for every request, so that a client that uses an id
  // again cannot join the arguments or the answer of one request to another.
  const open = new Map<RequestId, number>();
  const asked = new Map<number, RequestId>();
  let last = 0;
  /** Calls no handler has taken yet, and what cancels each request not yet answered. */
  const waiting = new Map<number, Waiting>();
  const cancels = new Map<number, AbortController>();

  const forget = (ours: number) => {
    open.delete(asked.get(ours)!);
    asked.delete(ours);
    cancels.delete(ours);
    const call = waiting.get(ours);
    waiting.delete(ours);
    return call;
  };

  const exchange = (requestBytes: number): Call => ({
    endpoint,
    caller: { permissions },
    correlationId: randomUUID(),
    requestBytes,
    arguments: {},
    signal: connection.signal,
    recorded: false,
  });

  const record = (call: Waiting, outcome: 'rejected' | 'canceled') =>
    pipeline.record(call, call.name, outcome, call.started);

  const write = (message: unknown) =>
    new Promise<void>((resolve, reject) => {
      if (connection.signal.aborted) return resolve();
      output.write(`${JSON.stringify(message)}\n`, (error) => (error ? reject(error) : resolve()));
    });

  const refuse = (code: number, message: string, id: RequestId | null = null) =>
    void write({ jsonrpc: '2.0', id, error: { code, message } }).catch(() => {});

  function receive(line: Buffer) {
    let parsed: unknown;
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(line);
      if (!text.trim()) return;
      parsed = JSON.parse(text);
    } catch {
      return refuse(-32700, 'Parse error');
    }
    const { message, args } = separateArguments(parsed);
    let sent: JSONRPCMessage;
    try {
      sent = deserializeMessage(JSON.stringify(message));
    } catch {
      return refuse(-32600, 'Invalid request');
    }
    const method = 'method' in sent ? sent.method : undefined;
    const id = 'id' in sent ? sent.id : undefined;
    // A cancellation is acted on here and goes no further.
    if (method === 'notifications/cancelled' && id === undefined) {
      const named = isObject(message) && isObject(message.params) ? message.params.requestId : null;
      const ours = open.get(named as RequestId);
      if (ours === undefined) return;
      cancels.get(ours)?.abort();
      const call = forget(ours);
      if (call) void record(call, 'canceled');
      return;
    }
    let call: Waiting | undefined;
    const behind = toolBehind(endpoint, method);
    if (method === 'tools/call' || behind !== undefined) {
      const params = isObject(message) && isObject(message.params) ? message.params : {};
      call = {
        ...exchange(line.length),
        arguments: args,
        name: behind ?? (typeof params.name === 'string' ? params.name : ''),
        started: performance.now(),
      };
    }
    if (method !== undefined && id !== undefined) {
      // Two requests under one id could not be told apart by whoever sent them.
      if (open.has(id)) {
        if (call) void record(call, 'rejected');
        return refuse(-32600, 'This id is already in use', id);
      }
      const ours = ++last;
      open.set(id, ours);
      asked.set(ours, id);
      cancels.set(ours, new AbortController());
      if (call) waiting.set(ours, call);
      sent = { ...sent, id: ours } as JSONRPCMessage;
    } else if (call) {
      // A call sent as a notification is never answered, so no handler runs for it.
      void record(call, 'rejected');
    }
    transport.onmessage?.(sent);
  }

  let parts: Buffer[] = [];
  let length = 0;
  let skipping = false;
  function read(chunk: Buffer) {
    for (let from = 0; !connection.signal.aborted; ) {
      const at = chunk.indexOf(newline, from);
      const piece = chunk.subarray(from, at === -1 ? chunk.length : at);
      if (!skipping) {
        length += piece.length;
        // One byte more than the limit, for the carriage return that may end the line.
        if (length > maxRequestBytes + 1) {
          skipping = true;
          parts = [];
          refuse(-32600, 'Request too large');
        } else {
          parts.push(piece);
        }
      }
      if (at === -1) return;
      if (!skipping) {
        let line = Buffer.concat(parts);
        if (line.at(-1) === 13) line = line.subarray(0, -1);
        if (line.length > maxRequestBytes) refuse(-32600, 'Request too large');
        else receive(line);
      }
      parts = [];
      length = 0;
      skipping = false;
      from = at + 1;
    }
  }

  let resolveClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  function disconnect() {
    if (connection.signal.aborted) return;
    connection.abort();
    input.off('data', read);
    input.off('end', disconnect);
    input.off('close', disconnect);
    input.pause();
    for (const call of waiting.values()) void record(call, 'canceled');
    waiting.clear();
    transport.onclose?.();
    resolveClosed();
  }

  const transport: Transport = {
    async start() {
      input.on('data', read);
      input.on('end', disconnect);
      input.on('close', disconnect);
      // Kept after the connection closes, so that a late failure of a pipe is not thrown.
      input.on('error', disconnect);
      output.on('error', disconnect);
      if (input.readableEnded || input.destroyed) setImmediate(disconnect);
    },
    async send(message) {
      if ('method' in message || typeof message.id !== 'number') return write(message);
      const id = asked.get(message.id);
      // Cancelled: nothing is answered.
      if (id === undefined) return;
      // Answered before a handler took it: the protocol layer refused the call.
      const refused = forget(message.id);
      if (refused) void record(refused, 'rejected');
      await write({ ...message, id });
    },
    async close() {
      disconnect();
    },
  };

  const served = serveStdio(
    () => {
      const { resources } = endpoint;
      const server = new Server(serverInfo, {
        capabilities: { tools: {}, ...(resources ? { resources: {} } : {}) },
      });
      /** The call a request was read as, taken once, and what cancels it. */
      const take = ({ id, signal }: { id: unknown; signal: AbortSignal }) => {
        const call = waiting.get(id as number);
        const cancelled = cancels.get(id as number);
        waiting.delete(id as number);
        if (!call || !cancelled) throw new Error('This call was cancelled');
        return { call, cancel: AbortSignal.any([signal, cancelled.signal, connection.signal]) };
      };
      if (resources) serveResources(server, pipeline, endpoint, take);
      server.setRequestHandler('tools/list', async (_, { mcpReq }) => {
        const cancelled = cancels.get(mcpReq.id as number);
        if (!cancelled) throw new Error('This request was cancelled');
        const signal = AbortSignal.any([mcpReq.signal, cancelled.signal, connection.signal]);
        return { tools: (await pipeline.visibleTools(exchange(0), signal)).map(listed) };
      });
      server.setRequestHandler('tools/call', async (request, { mcpReq }) => {
        const { call, cancel } = take(mcpReq);
        const { name } = request.params;
        return answer(await pipeline.call(call, name, call.arguments, cancel), call.correlationId);
      });
      return server;
    },
    // Nothing here changes while the server runs, so no subscription is held open.
    { transport, maxSubscriptions: 0 },
  );

  return {
    closed,
    async close() {
      await served.close();
      disconnect();
    },
  };
}
