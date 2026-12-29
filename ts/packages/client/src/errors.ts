// One error shape for everything that can go wrong with a call, whichever layer it came from.

import {
  InsufficientScopeError,
  ProtocolError,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
} from '@modelcontextprotocol/client';
import { errorCodes, type ErrorCode } from '@subzerodevelopment/mcp-contracts';

export type ErrorCategory = (typeof errorCodes)[ErrorCode]['category'];

const categories: ReadonlySet<string> = new Set(
  Object.values(errorCodes).map((entry) => entry.category),
);

/**
 * `code` is one of the contract's codes, or one a newer server added: decide by `category` and
 * `retryable`. The message is the code, and never carries text from the server.
 */
export class McpClientError extends Error {
  readonly code: string;
  readonly category: ErrorCategory;
  /** Never true when `outcomeUnknown` is. */
  readonly retryable: boolean;
  readonly correlationId: string | undefined;
  /** Where the arguments fail the tool's input schema. Only on `invalid_arguments`. */
  readonly paths: readonly string[] | undefined;
  /** The tool may write, and nothing says whether it did. */
  readonly outcomeUnknown: boolean;

  constructor(fields: Fields, outcomeUnknown = false) {
    super(fields.code);
    this.name = 'McpClientError';
    this.code = fields.code;
    this.category = fields.category;
    this.retryable = fields.retryable && !outcomeUnknown;
    this.correlationId = fields.correlationId;
    this.paths = fields.paths;
    this.outcomeUnknown = outcomeUnknown;
  }
}

export interface Fields {
  code: string;
  category: ErrorCategory;
  retryable: boolean;
  correlationId?: string | undefined;
  paths?: readonly string[] | undefined;
}

export const known = (code: ErrorCode, correlationId?: string): Fields => ({
  code,
  ...errorCodes[code],
  correlationId,
});

/** Whether a call that failed like this may still have run. */
export const mayHaveRun = ({ code, category }: Fields): boolean =>
  category === 'timeout' ||
  category === 'upstream' ||
  category === 'infrastructure' ||
  code === 'result_too_large';

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const text = (value: unknown) => (typeof value === 'string' ? value : undefined);

/** Reads the error a server sent, or answers `undefined` when it is not the contract's. */
export function sentError(value: unknown): Fields | undefined {
  if (!isObject(value)) return undefined;
  const { code, category, retryable, correlationId, paths } = value;
  if (typeof code !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(code)) return undefined;
  if (typeof category !== 'string' || !categories.has(category)) return undefined;
  if (typeof retryable !== 'boolean') return undefined;
  return {
    code,
    category: category as ErrorCategory,
    retryable,
    correlationId: text(correlationId),
    paths:
      Array.isArray(paths) && paths.every((path) => typeof path === 'string') ? paths : undefined,
  };
}

const httpCodes: Record<number, ErrorCode> = {
  401: 'authentication_required',
  403: 'insufficient_scope',
  404: 'not_found',
  413: 'invalid_arguments',
  429: 'rate_limited',
};

/** What the SDK threw, in the contract's terms. A timeout or cancel of ours is told apart first. */
export function thrownError(error: unknown): Fields {
  if (error instanceof McpClientError) return error;
  if (error instanceof ProtocolError) {
    const data = isObject(error.data) ? error.data : {};
    const correlationId = text(data.correlationId);
    const sent = sentError(data);
    if (sent) return sent;
    // A tool that does not exist and one the caller may not see are answered alike.
    if (error.code === -32602 && error.message.endsWith('Unknown tool')) {
      return known('not_found', correlationId);
    }
    return known(error.code === -32602 ? 'invalid_arguments' : 'internal', correlationId);
  }
  // A 403 that names the scope it wants.
  if (error instanceof InsufficientScopeError) return known('insufficient_scope');
  if (error instanceof SdkHttpError && error.status !== undefined) {
    const code = httpCodes[error.status];
    return known(code ?? (error.status >= 500 ? 'upstream_unavailable' : 'internal'));
  }
  if (error instanceof SdkError) {
    if (error.code === SdkErrorCode.RequestTimeout) return known('timeout');
    if (error.code === SdkErrorCode.InvalidResult) return known('internal');
    if (error.code === SdkErrorCode.UnsupportedResultType) return known('internal');
  }
  return known('upstream_unavailable');
}
