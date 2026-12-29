// A thin wrapper over the SDK client. It settles the protocol version, gives every failure one
// shape, limits how long a call takes and how much it returns, and never sends a call twice.

import {
  Client,
  StreamableHTTPClientTransport,
  type jsonSchemaValidator,
  type JsonSchemaValidator,
} from '@modelcontextprotocol/client';
import { contractDigest, type VisibleTool } from '@subzerodevelopment/mcp-contracts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { contentClient, type ContentClient } from './content.ts';
import { known, McpClientError, mayHaveRun, sentError, thrownError } from './errors.ts';

const versions = ['auto', '2025-06-18', '2025-11-25', '2026-07-28'] as const;

export type ProtocolVersion = (typeof versions)[number];

export interface McpClientOptions {
  /** The Streamable HTTP endpoint. */
  url: string | URL;
  /** A bearer token, or what answers one before each request. Server side only. */
  token?: string | (() => string | Promise<string>);
  name?: string;
  version?: string;
  /** `auto`, the default, probes for the newest. A dated version is used or the connect fails. */
  protocolVersion?: ProtocolVersion;
  /** The longest a connect or a call may take. 30 seconds unless set. */
  timeoutMs?: number;
  /** The largest result accepted, in UTF-8 bytes of its JSON. 1 MiB unless set. */
  maxResultBytes?: number;
  /** Refuses the connection unless the tools this caller sees have this digest. */
  expectedContractDigest?: string;
}

export interface CallOptions {
  signal?: AbortSignal | undefined;
  timeoutMs?: number | undefined;
}

export interface ContentBlock {
  type: string;
  text?: string;
  [field: string]: unknown;
}

export interface ToolResult<T = unknown> {
  /** The structured result, as the server sent it. The server, not the client, validates it. */
  data: T;
  content: ContentBlock[];
  /** False only when the server says the tool's results can be trusted. */
  untrusted: boolean;
}

/** A tool as `tools/list` shows it. A contract server sends every field. */
export interface ListedTool {
  name: string;
  title?: string | undefined;
  description?: string | undefined;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown> | undefined;
  effect: 'read' | 'write';
  untrusted: boolean;
}

export interface McpClient {
  /** The protocol version the connection settled on. */
  readonly protocolVersion: string;
  /** Asks the server again for the tools this caller sees. */
  listTools(options?: CallOptions): Promise<ListedTool[]>;
  /** The contract digest of the tools last listed. */
  contractDigest(): string;
  /** Sends the call once. A failure is a `McpClientError`, whether the tool or the way to it failed. */
  callTool<T = unknown>(
    name: string,
    args?: object,
    options?: CallOptions,
  ): Promise<ToolResult<T>>;
  readonly content: ContentClient;
  close(): Promise<void>;
}

/** The request in hand: what ends it, and whether its call has gone to the server. */
interface Running {
  signal: AbortSignal;
  sent: boolean;
}

const running = new AsyncLocalStorage<Running>();

/** What `value` answers, unless the signal ends the wait first. */
function within<T>(value: T | Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return Promise.resolve(value);
  return new Promise<T>((resolve, reject) => {
    const give = () => reject(signal.reason);
    if (signal.aborted) give();
    else signal.addEventListener('abort', give, { once: true });
    Promise.resolve(value)
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', give));
  });
}

/**
 * Adds the token, ends a request when its time is up or it is canceled, and sends each call once.
 *
 * Before 2026-07-28 a client cancels with a notification, which a stateless server cannot match to
 * the call. Closing the connection of the call is what cancels it there.
 */
function sender(token: string | (() => string | Promise<string>) | undefined): typeof fetch {
  return async (input, init) => {
    const current = running.getStore();
    const method: unknown =
      typeof init?.body === 'string' ? JSON.parse(init.body).method : undefined;
    const call = method === 'tools/call' ? current : undefined;
    // The SDK sends a call again after some answers, and a write sent twice may be done twice.
    if (call?.sent) throw new McpClientError(known('internal'));
    // The stream a server may talk on outlives the request, and the cancel notice outlives it too.
    const signal =
      init?.method === 'POST' && method !== 'notifications/cancelled' ? current?.signal : undefined;
    const headers = new Headers(init?.headers);
    if (token !== undefined) {
      const value = typeof token === 'string' ? token : await within(token(), signal);
      headers.set('authorization', `Bearer ${value}`);
    }
    if (call) {
      call.signal.throwIfAborted();
      call.sent = true;
    }
    return fetch(input, {
      ...init,
      headers,
      ...(signal
        ? { signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal }
        : {}),
    });
  };
}

/** The server validates results. A schema this client cannot read must not stop it. */
const unchecked: jsonSchemaValidator = {
  getValidator<T>(): JsonSchemaValidator<T> {
    return (input) => ({ valid: true, data: input as T, errorMessage: undefined });
  },
};

/** Refuses what JSON cannot carry, where `JSON.stringify` would send `null` in its place. */
function sendable(args: object): void {
  try {
    JSON.stringify(args, (_, value: unknown) => {
      if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError();
      return value;
    });
  } catch {
    throw new McpClientError(known('invalid_arguments'));
  }
}

function digestOf(tools: ListedTool[]): string {
  const complete = tools.every(
    (tool) =>
      tool.title !== undefined &&
      tool.description !== undefined &&
      tool.outputSchema !== undefined,
  );
  // A tool without all seven fields is not a contract tool, and such a set has no digest.
  if (!complete) throw new McpClientError(known('precondition_failed'));
  return contractDigest(tools as VisibleTool[]);
}

export async function connectMcpClient(options: McpClientOptions): Promise<McpClient> {
  const protocolVersion = options.protocolVersion ?? 'auto';
  if (!versions.includes(protocolVersion)) {
    throw new TypeError(`protocolVersion is not one of ${versions.join(', ')}`);
  }
  const timeoutMs = options.timeoutMs ?? 30_000;
  const maxResultBytes = options.maxResultBytes ?? 1_048_576;

  const client = new Client(
    { name: options.name ?? 'mcp-client', version: options.version ?? '0.0.0' },
    {
      ...(protocolVersion === 'auto'
        ? { versionNegotiation: { mode: 'auto' as const } }
        : protocolVersion === '2026-07-28'
          ? { versionNegotiation: { mode: { pin: protocolVersion } } }
          : // The usual handshake, offering only this version.
            { supportedProtocolVersions: [protocolVersion] }),
      // A server asking for the call again with more input is not answered: a call is sent once.
      inputRequired: { autoFulfill: false },
      jsonSchemaValidator: unchecked,
    },
  );
  const transport = new StreamableHTTPClientTransport(new URL(options.url), {
    fetch: sender(options.token),
  });

  /** Runs one request under the caller's signal and the time limit, and normalizes its failure. */
  async function request<T>(
    write: boolean,
    { signal, timeoutMs: limit = timeoutMs }: CallOptions,
    send: (options: { signal: AbortSignal; timeout: number }) => Promise<T>,
  ): Promise<T> {
    if (signal?.aborted) throw new McpClientError(known('canceled'));
    const deadline = AbortSignal.timeout(limit);
    const ended = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const current: Running = { signal: ended, sent: false };
    try {
      // The SDK's own timeout would not close the connection, so ours comes first.
      return await running.run(current, () => send({ signal: ended, timeout: limit + 1000 }));
    } catch (error) {
      const fields = signal?.aborted
        ? known('canceled')
        : deadline.aborted
          ? known('timeout')
          : thrownError(error);
      throw new McpClientError(fields, write && current.sent && mayHaveRun(fields));
    }
  }

  let tools: ListedTool[] = [];

  async function listTools(callOptions: CallOptions = {}): Promise<ListedTool[]> {
    const listed = await request(false, callOptions, (sent) =>
      client.listTools(undefined, { ...sent, cacheMode: 'refresh' }),
    );
    tools = listed.tools.map((tool) => ({
      name: tool.name,
      title: tool.title,
      description: tool.description,
      inputSchema: tool.inputSchema,
      outputSchema: tool.outputSchema,
      effect: tool.annotations?.readOnlyHint === true ? 'read' : 'write',
      untrusted: tool._meta?.['subzerodev/untrusted'] !== false,
    }));
    return tools;
  }

  async function callTool<T>(
    name: string,
    args: object = {},
    callOptions: CallOptions = {},
  ): Promise<ToolResult<T>> {
    // A tool that was not listed is taken to write, and to return what cannot be trusted.
    const tool = tools.find((entry) => entry.name === name);
    const write = tool?.effect !== 'read';
    sendable(args);
    const result = await request(write, callOptions, (sent) =>
      client.callTool({ name, arguments: args as Record<string, unknown> }, sent),
    );
    const content = (result.content ?? []) as ContentBlock[];
    const size = Buffer.byteLength(JSON.stringify(result));
    if (size > maxResultBytes) {
      throw new McpClientError(known('result_too_large'), write);
    }
    if (result.isError) {
      let sent;
      try {
        sent = sentError(JSON.parse(content[0]?.text ?? '').error);
      } catch {
        // Not the contract's error text.
      }
      const fields = sent ?? known('internal');
      throw new McpClientError(fields, write && mayHaveRun(fields));
    }
    return { data: result.structuredContent as T, content, untrusted: tool?.untrusted !== false };
  }

  // Connecting and listing share one time limit.
  const started = Date.now();
  const deadline = AbortSignal.timeout(timeoutMs);
  try {
    await running.run({ signal: deadline, sent: false }, () =>
      client.connect(transport, { signal: deadline, timeout: timeoutMs + 1000 }),
    );
  } catch (error) {
    await client.close().catch(() => {});
    throw new McpClientError(deadline.aborted ? known('timeout') : thrownError(error));
  }
  try {
    const negotiated = client.getNegotiatedProtocolVersion()!;
    if (protocolVersion !== 'auto' && negotiated !== protocolVersion) {
      throw new McpClientError(known('precondition_failed'));
    }
    await listTools({ timeoutMs: Math.max(0, timeoutMs - (Date.now() - started)) });
    if (
      options.expectedContractDigest !== undefined &&
      digestOf(tools) !== options.expectedContractDigest
    ) {
      throw new McpClientError(known('precondition_failed'));
    }
    return {
      protocolVersion: negotiated,
      listTools,
      contractDigest: () => digestOf(tools),
      callTool,
      content: contentClient(callTool),
      close: () => client.close(),
    };
  } catch (error) {
    await client.close().catch(() => {});
    throw error;
  }
}
