// Read-only resources. Each request is a call of one of the endpoint's tools, so it passes the same
// steps and gets the same audit record.

import { ProtocolError, ProtocolErrorCode, type Server } from '@modelcontextprotocol/server';
import { errorCodes, type ErrorCode } from './errors.ts';
import type { createPipeline, Outcome } from './pipeline.ts';
import type { Call } from './protocol.ts';
import type { Endpoint } from './startup.ts';

type Pipeline = ReturnType<typeof createPipeline>;

/** The tool a resource request calls, or `undefined` when the request is not one. */
export function toolBehind({ resources }: Endpoint, method: unknown): string | undefined {
  if (method === 'resources/list') return resources?.list.tool;
  if (method === 'resources/read') return resources?.read.tool;
  return undefined;
}

const notFound = (correlationId: string) =>
  new ProtocolError(ProtocolErrorCode.InvalidParams, 'Resource not found', { correlationId });

function failure(code: ErrorCode, retryable: boolean, correlationId: string) {
  return new ProtocolError(
    code.startsWith('cursor_')
      ? ProtocolErrorCode.InvalidParams
      : ProtocolErrorCode.InternalError,
    code,
    { code, category: errorCodes[code].category, retryable, correlationId },
  );
}

const untrusted = (endpoint: Endpoint, name: string) => ({
  'subzerodev/untrusted': endpoint.tools.get(name)!.descriptor.output.untrusted,
});

/**
 * Handles the resource requests of a server whose endpoint has resources. `take` gives the call a
 * request belongs to, and what cancels it.
 */
export function serveResources(
  server: Server,
  pipeline: Pipeline,
  endpoint: Endpoint,
  take: (request: { id: unknown; signal: AbortSignal }) => { call: Call; cancel: AbortSignal },
) {
  const { list, read } = endpoint.resources!;

  /** A resource function that throws is an internal error. Its text goes nowhere. */
  async function ask<T>(call: Call, tool: string, make: () => T): Promise<T> {
    try {
      return make();
    } catch {
      await pipeline.record(call, tool, 'internal', performance.now());
      throw failure('internal', false, call.correlationId);
    }
  }

  server.setRequestHandler('resources/list', async ({ params }, { mcpReq }) => {
    const { call, cancel } = take(mcpReq);
    call.recorded = true;
    const args = await ask(call, list.tool, () => list.args(params?.cursor));
    let page: ReturnType<typeof list.page> | undefined;
    const outcome: Outcome = await pipeline.call(call, list.tool, args, cancel, (result) => {
      page = list.page(result);
    });
    const { correlationId } = call;
    // Hidden as a tool is hidden from the list of tools.
    if (outcome.kind === 'unknown_tool') return { resources: [] };
    if (outcome.kind === 'error') {
      // The only argument a client chooses here is the cursor.
      const code = outcome.code === 'invalid_arguments' ? 'cursor_invalid' : outcome.code;
      throw failure(code, outcome.retryable, correlationId);
    }
    const { resources, nextCursor } = page!;
    const _meta = untrusted(endpoint, list.tool);
    return {
      resources: resources.map((resource) => ({ ...resource, _meta })),
      ...(nextCursor === undefined ? {} : { nextCursor }),
    };
  });

  server.setRequestHandler('resources/templates/list', async () => ({ resourceTemplates: [] }));

  server.setRequestHandler('resources/read', async ({ params }, { mcpReq }) => {
    const { call, cancel } = take(mcpReq);
    call.recorded = true;
    const { correlationId } = call;
    const { uri } = params;
    const args = await ask(call, read.tool, () => read.args(uri));
    if (args === undefined) {
      await pipeline.record(call, read.tool, 'rejected', performance.now());
      throw notFound(correlationId);
    }
    const outcome = await pipeline.call(call, read.tool, args, cancel);
    if (outcome.kind === 'ok') {
      const _meta = untrusted(endpoint, read.tool);
      return { contents: [{ uri, mimeType: 'application/json', text: outcome.text, _meta }] };
    }
    // A hidden resource, a missing one and a name that cannot be one are answered alike.
    if (
      outcome.kind === 'unknown_tool' ||
      outcome.code === 'not_found' ||
      outcome.code === 'invalid_arguments'
    ) {
      throw notFound(correlationId);
    }
    throw failure(outcome.code, outcome.retryable, correlationId);
  });
}
