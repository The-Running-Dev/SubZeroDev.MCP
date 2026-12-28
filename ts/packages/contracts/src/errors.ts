// The error codes of contract/vectors/errors.json.

export const errorCodes = {
  invalid_arguments: { category: 'validation', retryable: false },
  cursor_invalid: { category: 'validation', retryable: false },
  authentication_required: { category: 'authorization', retryable: false },
  insufficient_scope: { category: 'authorization', retryable: false },
  not_found: { category: 'not_found', retryable: false },
  revision_unavailable: { category: 'precondition', retryable: false },
  cursor_expired: { category: 'precondition', retryable: false },
  precondition_failed: { category: 'precondition', retryable: false },
  conflict: { category: 'conflict', retryable: false },
  idempotency_mismatch: { category: 'conflict', retryable: false },
  rate_limited: { category: 'limit', retryable: true },
  result_too_large: { category: 'limit', retryable: false },
  upstream_unavailable: { category: 'upstream', retryable: true },
  timeout: { category: 'timeout', retryable: true },
  canceled: { category: 'timeout', retryable: false },
  source_unverified: { category: 'infrastructure', retryable: true },
  internal: { category: 'infrastructure', retryable: false },
} as const;

export type ErrorCode = keyof typeof errorCodes;

/** What a handler throws to report one of the contract's codes. Its message is never sent. */
export class ToolError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode) {
    super(code);
    this.name = 'ToolError';
    this.code = code;
  }
}
