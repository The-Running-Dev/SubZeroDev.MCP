// The steps of contract/spec/requests.md from visibility to audit. It knows nothing of MCP or
// HTTP, so every transport runs the same checks.

import { canonicalize } from '@subzerodevelopment/mcp-contracts';
import { errorCodes, ToolError, type ErrorCode } from './errors.ts';
import type { Endpoint, ExposedTool } from './startup.ts';
import type { AuditRecord, Caller, Policy, Redact, ToolInfo } from './types.ts';

export interface Exchange {
  endpoint: Endpoint;
  caller: Caller;
  correlationId: string;
  requestBytes: number;
}

export interface Hooks {
  policy?: Policy;
  redact?: Redact;
  audit?: (record: AuditRecord) => void | Promise<void>;
}

export type Outcome =
  | { kind: 'ok'; text: string; structured: Record<string, unknown> }
  | { kind: 'error'; code: ErrorCode; retryable: boolean; paths?: string[] }
  | { kind: 'unknown_tool' };

const hidden = { visible: false, permitted: false };
const longestTimer = 2 ** 31 - 1;
const possibleName = /^(?!.*__)[a-z][a-z0-9_]{0,63}$/;

const info = ({ descriptor }: ExposedTool): ToolInfo => ({
  name: descriptor.name,
  permission: descriptor.permission,
  effect: descriptor.effect,
});

const writeToStderr = (record: AuditRecord) => {
  process.stderr.write(`${JSON.stringify(record)}\n`);
};

type Stop = 'timeout' | 'canceled';

/** Waits for `work` until `timeoutMs` passes or the caller cancels. */
async function bounded<T>(
  timeoutMs: number,
  cancel: AbortSignal,
  work: (signal: AbortSignal) => T | Promise<T>,
): Promise<{ value: T } | { stopped: Stop }> {
  if (cancel.aborted) return { stopped: 'canceled' };
  const controller = new AbortController();
  let stopped: Stop | undefined;
  let interrupt: () => void = () => {};
  const interrupted = new Promise<never>((_, reject) => {
    interrupt = () => reject(new Error(stopped));
  });
  const stop = (reason: Stop) => {
    stopped ??= reason;
    interrupt();
    controller.abort();
  };
  const onCancel = () => stop('canceled');
  cancel.addEventListener('abort', onCancel);
  const timer = setTimeout(() => stop('timeout'), Math.min(timeoutMs, longestTimer));
  const started = performance.now();
  try {
    const value = await Promise.race([
      Promise.resolve().then(() => work(controller.signal)),
      interrupted,
    ]);
    // Work that blocks the thread finishes before the timer can fire.
    if (performance.now() - started > timeoutMs) return { stopped: 'timeout' };
    return { value };
  } catch (error) {
    if (stopped) return { stopped };
    throw error;
  } finally {
    clearTimeout(timer);
    cancel.removeEventListener('abort', onCancel);
  }
}

export function createPipeline({ policy, redact, audit = writeToStderr }: Hooks) {
  /** A policy that fails, takes too long or answers anything but `true` denies. */
  async function judge(exchange: Exchange, tool: ExposedTool, cancel: AbortSignal) {
    try {
      const answer = await bounded(tool.descriptor.limits.timeoutMs, cancel, () => {
        if (policy) return policy(exchange.caller, info(tool), exchange.endpoint.id);
        const permitted = exchange.caller.permissions.includes(tool.descriptor.permission);
        return { visible: permitted, permitted };
      });
      if ('stopped' in answer) return hidden;
      const visible = answer.value.visible === true;
      return { visible, permitted: visible && answer.value.permitted === true };
    } catch {
      return hidden;
    }
  }

  /** The canonical form of a result that is well-formed and matches `outputSchema`. */
  function accept(tool: ExposedTool, value: unknown): string | undefined {
    const text = canonicalize(value);
    return tool.checkOutput(JSON.parse(text)) ? undefined : text;
  }

  /** The handler's result as it will be sent, or `undefined` when it cannot be. */
  async function produce(
    exchange: Exchange,
    tool: ExposedTool,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    const { caller, correlationId } = exchange;
    const endpoint = exchange.endpoint.id;
    const result = await tool.handler(args, { signal, correlationId, endpoint, caller });
    if (signal.aborted) return undefined;
    const text = accept(tool, result);
    if (text === undefined || !redact) return text;
    try {
      const call = { caller, correlationId, endpoint };
      return accept(tool, await redact(JSON.parse(text), info(tool), call));
    } catch {
      // Only the handler chooses the code a caller sees.
      return undefined;
    }
  }

  /** Runs the handler and redaction within the tool's `timeoutMs`. */
  async function run(
    exchange: Exchange,
    tool: ExposedTool,
    args: Record<string, unknown>,
    cancel: AbortSignal,
  ): Promise<{ code: ErrorCode } | { text: string | undefined }> {
    try {
      const answer = await bounded(tool.descriptor.limits.timeoutMs, cancel, (signal) =>
        produce(exchange, tool, args, signal),
      );
      return 'stopped' in answer ? { code: answer.stopped } : { text: answer.value };
    } catch (error) {
      const reported = error instanceof ToolError && Object.hasOwn(errorCodes, error.code);
      return { code: reported ? error.code : 'internal' };
    }
  }

  async function steps(
    exchange: Exchange,
    tool: ExposedTool | undefined,
    args: unknown,
    cancel: AbortSignal,
  ): Promise<Outcome> {
    const verdict = tool ? await judge(exchange, tool, cancel) : hidden;

    // A write whose outcome is unknown is never marked safe to repeat.
    const error = (code: ErrorCode, paths: string[] = []): Outcome => ({
      kind: 'error',
      code,
      ...(paths.length > 0 ? { paths } : {}),
      retryable:
        errorCodes[code].retryable &&
        (tool?.descriptor.effect === 'read' || code === 'rate_limited'),
    });

    // Nothing answers a cancelled call, so this says nothing about whether the tool exists.
    if (cancel.aborted) return error('canceled');
    if (!tool || !verdict.visible) return { kind: 'unknown_tool' };
    if (!verdict.permitted) return error('insufficient_scope');
    const paths = tool.checkInput(args);
    if (paths) return error('invalid_arguments', paths);

    const answer = await run(exchange, tool, args as Record<string, unknown>, cancel);
    if ('code' in answer) return error(answer.code);

    const { text } = answer;
    if (text === undefined) return error('internal');
    if (Buffer.byteLength(text) > tool.descriptor.limits.maxResultBytes) {
      return error('result_too_large');
    }
    return { kind: 'ok', text, structured: JSON.parse(text) as Record<string, unknown> };
  }

  async function record(
    exchange: Exchange,
    name: string,
    outcome: AuditRecord['outcome'],
    started: number,
    resultBytes = 0,
  ) {
    const entry: AuditRecord = {
      correlationId: exchange.correlationId,
      endpoint: exchange.endpoint.id,
      ...(possibleName.test(name) ? { tool: name } : {}),
      outcome,
      durationMs: Math.round(performance.now() - started),
      requestBytes: exchange.requestBytes,
      resultBytes,
    };
    try {
      await audit(entry);
    } catch {
      process.stderr.write(`Audit failed for ${exchange.correlationId}\n`);
    }
  }

  return {
    /** Records a call that never got as far as `call`. */
    record,

    async visibleTools(exchange: Exchange, cancel: AbortSignal): Promise<ExposedTool[]> {
      const tools = [...exchange.endpoint.tools.values()];
      const verdicts = await Promise.all(tools.map((tool) => judge(exchange, tool, cancel)));
      return tools.filter((_, index) => verdicts[index]?.visible);
    },

    async call(
      exchange: Exchange,
      name: string,
      args: unknown,
      cancel: AbortSignal,
      finish?: (result: Record<string, unknown>) => void,
    ): Promise<Outcome> {
      const started = performance.now();
      const tool = exchange.endpoint.tools.get(name);
      let outcome: Outcome;
      try {
        outcome = await steps(exchange, tool, args, cancel);
        // Run before the record is written, so that a failure here is what it says.
        if (outcome.kind === 'ok') finish?.(outcome.structured);
      } catch {
        outcome = { kind: 'error', code: 'internal', retryable: false };
      }
      await record(
        exchange,
        name,
        outcome.kind === 'error' ? outcome.code : outcome.kind,
        started,
        outcome.kind === 'ok' ? Buffer.byteLength(outcome.text) : 0,
      );
      return outcome;
    },
  };
}
