import type { Effect, ProviderDescriptor } from '@subzerodevelopment/mcp-contracts';
import type { ErrorCode } from './errors.ts';

/** contract/schema/v1/endpoint-config.schema.json. */
export interface ServerConfig {
  http?: {
    allowedHosts?: string[];
    allowedOrigins?: string[];
    maxRequestBytes?: number;
  };
  endpoints: EndpointConfig[];
}

export interface EndpointConfig {
  id: string;
  path: string;
  access: { mode: 'public'; anonymousPermissions: string[] } | { mode: 'authenticated' };
  providers: string[];
  expose: string[];
  allowWrites?: string[];
}

export interface Caller {
  permissions: readonly string[];
  subject?: string;
  tenant?: string;
}

export interface ToolCall {
  /** Aborted when the caller cancels or the tool's `timeoutMs` passes. */
  signal: AbortSignal;
  correlationId: string;
  endpoint: string;
  caller: Caller;
}

/**
 * Returns the structured result. It must be plain JSON: an `undefined` member, a `Date` or a
 * non-finite number makes the call fail as `internal`.
 */
export type ToolHandler = (args: Record<string, unknown>, call: ToolCall) => unknown;

export interface ResourceEntry {
  uri: string;
  name: string;
  title?: string;
  mimeType?: string;
}

/**
 * A provider's items as read-only resources (contract/spec/resources.md). Both requests are calls
 * of the provider's own read tools, and a resource holds nothing those tools do not return.
 */
export interface Resources {
  list: {
    tool: string;
    args: (cursor: string | undefined) => Record<string, unknown>;
    page: (result: Record<string, unknown>) => {
      resources: ResourceEntry[];
      nextCursor?: string;
    };
  };
  read: {
    tool: string;
    /** `undefined` for a URI that names none of these resources. */
    args: (uri: string) => Record<string, unknown> | undefined;
  };
}

/** An installed provider: its descriptor and the code bound to its tool names. */
export interface Provider {
  descriptor: ProviderDescriptor;
  handlers: Readonly<Record<string, ToolHandler>>;
  resources?: Resources;
}

export interface ToolInfo {
  name: string;
  permission: string;
  effect: Effect;
}

export type Policy = (
  caller: Caller,
  tool: ToolInfo,
  endpoint: string,
) => { visible: boolean; permitted: boolean } | Promise<{ visible: boolean; permitted: boolean }>;

export type Redact = (
  result: unknown,
  tool: ToolInfo,
  call: Pick<ToolCall, 'caller' | 'correlationId' | 'endpoint'>,
) => unknown;

/** One tool call. It never holds arguments, result content or tokens. */
export interface AuditRecord {
  correlationId: string;
  endpoint: string;
  /** Absent when the name the caller sent is not a possible tool name. */
  tool?: string;
  /** `rejected`: the protocol layer refused the call before any check of the tool. */
  outcome: 'ok' | 'unknown_tool' | 'rejected' | ErrorCode;
  durationMs: number;
  requestBytes: number;
  resultBytes: number;
}
