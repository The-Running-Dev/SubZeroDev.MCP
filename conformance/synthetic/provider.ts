// The synthetic read-only tool that the conformance runs serve.

import type { Provider } from '@subzerodevelopment/mcp-server';
import descriptor from './provider.json' with { type: 'json' };

export const syntheticProvider: Provider = {
  descriptor: descriptor as Provider['descriptor'],
  handlers: {
    synthetic_echo: (args) => ({ text: args.text }),
  },
};
