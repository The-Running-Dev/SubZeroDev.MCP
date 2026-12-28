// What every transport says in MCP: how a tool is listed, how an outcome is answered, and how the
// arguments of a call are kept from the SDK.

import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { errorCodes } from './errors.ts';
import type { Exchange, Outcome } from './pipeline.ts';
import type { ExposedTool } from './startup.ts';
import { isObject } from './validate.ts';

/** One `tools/call` or `tools/list` on its way through a transport. */
export interface Call extends Exchange {
  arguments: unknown;
  signal: AbortSignal;
  /** Set by whichever records the call first. */
  recorded: boolean;
}

export const listed = ({ descriptor }: ExposedTool) => ({
  name: descriptor.name,
  title: descriptor.title,
  description: descriptor.description,
  inputSchema: descriptor.inputSchema as { type: 'object' },
  outputSchema: descriptor.outputSchema as { type: 'object' },
  annotations: { readOnlyHint: descriptor.effect === 'read' },
  _meta: { 'subzerodev/untrusted': descriptor.output.untrusted },
});

export function answer(outcome: Outcome, correlationId: string) {
  if (outcome.kind === 'unknown_tool') {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Unknown tool', { correlationId });
  }
  if (outcome.kind === 'ok') {
    return {
      content: [{ type: 'text' as const, text: outcome.text }],
      structuredContent: outcome.structured,
    };
  }
  const { code, retryable, paths } = outcome;
  const { category } = errorCodes[code];
  const text = JSON.stringify({ error: { code, category, retryable, correlationId, paths } });
  return { content: [{ type: 'text' as const, text }], isError: true };
}

// The SDK drops a `__proto__` argument while parsing. The arguments are therefore taken from the
// message as it was received and kept from the SDK, so that validation sees what the caller sent.
export function separateArguments(message: unknown): { message: unknown; args: unknown } {
  if (!isObject(message) || message.method !== 'tools/call' || !isObject(message.params)) {
    return { message, args: {} };
  }
  const { arguments: sent, ...params } = message.params;
  return {
    message: {
      ...message,
      params: { ...params, name: typeof params.name === 'string' ? params.name : '' },
    },
    args: Object.hasOwn(message.params, 'arguments') ? sent : {},
  };
}
