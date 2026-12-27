// The synthetic tools that the conformance runs serve. conformance/README.md says what each does.

import { ToolError, type Provider, type ToolHandler } from '@subzerodevelopment/mcp-server';
import { setTimeout } from 'node:timers/promises';
import descriptor from './provider.json' with { type: 'json' };

export const handlers: Record<string, ToolHandler> = {
  synthetic_echo: (args) => ({ text: args.text }),
  synthetic_admin: () => ({ text: 'admin' }),
  synthetic_note: (args) => ({ text: args.text }),
  synthetic_wait: async (args, { signal }) => {
    await setTimeout(args.ms as number, undefined, { signal });
    return { waitedMs: args.ms };
  },
  synthetic_slow: (_args, { signal }) =>
    new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
  synthetic_fail: ({ mode }) => {
    if (mode === 'throw') throw new Error('private detail');
    if (mode === 'not_found') throw new ToolError('not_found');
    return { text: mode === 'bad_output' ? 1 : 'x'.repeat(2000) };
  },
};

export const syntheticProvider: Provider = {
  descriptor: descriptor as Provider['descriptor'],
  handlers,
};
