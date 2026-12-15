import { previewForLog, truncateUtf8HeadTail } from '@cahciua/contracts';
import type { ContentPart, ToolOutputStore, ToolSchema } from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';
import * as v from 'valibot';

import type { BackgroundTaskScope } from './background-task';
import { toToolSchema } from './tool-types';
import type { ExecutedToolCall, ToolConcurrency, ToolDefinition, ToolOutput, ToolTurnControl } from './tool-types';

/** Unified single ceiling for DB-backed tool output truncation (below AGY's 10,163-byte MCP middle-truncation threshold). */
export const DEFAULT_MAX_TOOL_TEXT_BYTES = 9_000;

export interface ToolCallRequest {
  readonly callId: string;
  readonly name: string;
  /** Raw JSON string (LLM) or pre-parsed argument object (ACP MCP). */
  readonly args: string | Record<string, unknown>;
}

export interface ToolExecuteOptions {
  readonly signal?: AbortSignal;
  readonly onToolStart?: (callId: string, name: string) => void;
  readonly onToolEnd?: (result: ExecutedToolCall) => Promise<void> | void;
}

export interface CreateToolExecutorParams {
  readonly tools: readonly ToolDefinition[];
  readonly toolOutputStore: ToolOutputStore;
  /** Single DB-backed output truncation ceiling in UTF-8 bytes. */
  readonly maxToolTextBytes: number;
  /** Optional task scope enabling transparent foreground-to-background promotion for tools declaring `meta.background`. */
  readonly backgroundTasks?: BackgroundTaskScope;
  readonly logger: Logger;
}

/**
 * Single tool execution boundary shared by LLM and ACP MCP backends.
 * Owns JSON parsing, Valibot validation, a single FIFO readers-writer gate
 * (`parallel` / `exclusive`), abort propagation, and single DB-backed output
 * truncation (including multimodal fallback to `tool_outputs` when text bytes
 * exceed `maxToolTextBytes`).
 */
export interface ToolExecutor {
  readonly schemas: readonly ToolSchema[];
  execute: (call: ToolCallRequest, options?: ToolExecuteOptions) => Promise<ExecutedToolCall>;
  executeBatch: (calls: readonly ToolCallRequest[], options?: ToolExecuteOptions) => Promise<ExecutedToolCall[]>;
}

const TRUNCATION_NOTICE_OVERHEAD_BYTES = 400;

interface GateWaiter {
  readonly mode: ToolConcurrency;
  readonly grant: () => void;
}

/** Fair FIFO readers-writer gate: adjacent `parallel` calls share concurrency, `exclusive` calls serialize in order. */
const createFifoRwGate = () => {
  let activeReaders = 0;
  let activeWriter = false;
  const queue: GateWaiter[] = [];

  const drain = (): void => {
    while (queue.length > 0) {
      const head = queue[0]!;
      if (head.mode === 'parallel') {
        if (activeWriter) return;
        queue.shift();
        activeReaders++;
        head.grant();
      } else {
        if (activeWriter || activeReaders > 0) return;
        queue.shift();
        activeWriter = true;
        head.grant();
        return;
      }
    }
  };

  const acquire = (mode: ToolConcurrency): Promise<() => void> => {
    if (mode === 'parallel' && !activeWriter && queue.length === 0) {
      activeReaders++;
      return Promise.resolve(() => {
        activeReaders--;
        drain();
      });
    }
    if (mode === 'exclusive' && !activeWriter && activeReaders === 0 && queue.length === 0) {
      activeWriter = true;
      return Promise.resolve(() => {
        activeWriter = false;
        drain();
      });
    }
    return new Promise<() => void>(resolve => {
      queue.push({
        mode,
        grant: () => {
          resolve(() => {
            if (mode === 'parallel') activeReaders--;
            else activeWriter = false;
            drain();
          });
        },
      });
    });
  };

  return { acquire };
};

const normalizeParts = (content: string | ContentPart[]): ContentPart[] =>
  typeof content === 'string' ? [{ kind: 'text', text: content }] : content;

const truncateIfNeeded = (
  toolName: string,
  parts: readonly ContentPart[],
  maxBytes: number,
  store: ToolOutputStore,
): readonly ContentPart[] => {
  let totalTextBytes = 0;
  for (const part of parts) {
    if (part.kind === 'text')
      totalTextBytes += Buffer.byteLength(part.text, 'utf8');
  }
  if (totalTextBytes <= maxBytes) return parts;

  // Persist the full text representation (replacing any inline images with `[image]`)
  // and return a single truncated excerpt referencing `read_tool_output` so we never slice
  // through an inline `<image>` element.
  const fullText = parts.map(part => (part.kind === 'text' ? part.text : '[image]')).join('');
  const saved = store.save(toolName, fullText);
  const excerptLimit = Math.max(256, maxBytes - TRUNCATION_NOTICE_OVERHEAD_BYTES);
  const excerpt = truncateUtf8HeadTail(fullText, excerptLimit);
  const notice = `\n\n[Output truncated: ${saved.byteLength} bytes (${fullText.length} chars) saved as output_id=${saved.id}. Use read_tool_output(output_id=${saved.id}, offset_chars=..., limit_chars=...) to inspect the full output.]`;
  return [{ kind: 'text', text: `${excerpt}${notice}` }];
};

const formatValidationIssues = (issues: readonly v.BaseIssue<unknown>[]): string =>
  issues.map(issue => {
    const path = issue.path?.map(p => String(p.key)).join('.');
    return path ? `${path}: ${issue.message}` : issue.message;
  }).join('; ');

const previewToolContent = (parts: readonly ContentPart[]): string => {
  const rendered = parts.map(p => (p.kind === 'text' ? p.text : `[image:${p.mimeType}]`)).join('');
  return previewForLog(rendered, 240);
};

export const createToolExecutor = (params: CreateToolExecutorParams): ToolExecutor => {
  const log = params.logger.withContext('tools');
  const toolMap = new Map<string, ToolDefinition>();
  for (const tool of params.tools) {
    if (toolMap.has(tool.name))
      throw new Error(`Duplicate tool registration: ${tool.name}`);
    toolMap.set(tool.name, tool);
  }
  const schemas: readonly ToolSchema[] = params.tools.map(toToolSchema);
  const gate = createFifoRwGate();

  const execute = async (
    call: ToolCallRequest,
    options?: ToolExecuteOptions,
  ): Promise<ExecutedToolCall> => {
    const requestedAtMs = Date.now();
    const argsStr = typeof call.args === 'string' ? call.args : JSON.stringify(call.args);
    options?.onToolStart?.(call.callId, call.name);

    const finalize = async (
      content: readonly ContentPart[],
      turnControl: ToolTurnControl,
      recordEvent: boolean,
    ): Promise<ExecutedToolCall> => {
      const executed: ExecutedToolCall = {
        callId: call.callId,
        name: call.name,
        args: argsStr,
        requestedAtMs,
        content,
        turnControl,
        recordEvent,
      };
      await options?.onToolEnd?.(executed);
      return executed;
    };

    const tool = toolMap.get(call.name);
    if (!tool) {
      const error = `Unknown tool "${call.name}"`;
      log.withFields({ tool: call.name, args: previewForLog(argsStr, 160), error }).warn('Tool call rejected');
      return await finalize(
        [{ kind: 'text', text: JSON.stringify({ error }) }],
        'continue',
        true,
      );
    }

    let rawInput: unknown;
    if (typeof call.args === 'string') {
      try {
        rawInput = call.args.trim() === '' ? {} : JSON.parse(call.args);
      } catch (error) {
        const msg = `Invalid JSON arguments: ${error instanceof Error ? error.message : String(error)}`;
        log.withFields({ tool: call.name, args: previewForLog(argsStr, 160), error: msg }).warn('Tool call rejected');
        return await finalize(
          [{ kind: 'text', text: JSON.stringify({ error: msg }) }],
          'continue',
          true,
        );
      }
    } else {
      rawInput = call.args;
    }

    const parsed = v.safeParse(tool.schema, rawInput);
    if (!parsed.success) {
      const msg = `Invalid arguments: ${formatValidationIssues(parsed.issues)}`;
      log.withFields({ tool: call.name, args: previewForLog(argsStr, 160), error: msg }).warn('Tool call rejected');
      return await finalize(
        [{ kind: 'text', text: JSON.stringify({ error: msg }) }],
        'continue',
        true,
      );
    }

    const release = await gate.acquire(tool.meta.concurrency);
    try {
      options?.signal?.throwIfAborted();
      const bgOpts = tool.meta.background?.(parsed.output) ?? null;
      let output: ToolOutput;
      if (bgOpts && params.backgroundTasks) {
        const res = await params.backgroundTasks.runOrBackground({
          toolName: tool.name,
          preview: bgOpts.preview,
          ...(bgOpts.intention ? { intention: bgOpts.intention } : {}),
          waitMs: bgOpts.waitMs,
          ...(bgOpts.maxTimeoutMs !== undefined ? { maxTimeoutMs: bgOpts.maxTimeoutMs } : {}),
          foregroundSignal: options?.signal,
          run: ctx => tool.execute(parsed.output, ctx),
        });
        output = res.backgrounded
          ? {
              content: JSON.stringify({
                status: 'running_in_background',
                task_id: res.taskId,
                tool: res.toolName,
                ...(res.partialOutput ? { partial_output: res.partialOutput } : {}),
              }),
            }
          : res.output;
      } else {
        const signal = bgOpts?.maxTimeoutMs !== undefined
          ? (options?.signal
              ? AbortSignal.any([options.signal, AbortSignal.timeout(bgOpts.maxTimeoutMs)])
              : AbortSignal.timeout(bgOpts.maxTimeoutMs))
          : options?.signal;
        output = await tool.execute(parsed.output, { signal });
      }
      const rawParts = normalizeParts(output.content);
      const finalParts = tool.meta.truncateOutput
        ? truncateIfNeeded(tool.name, rawParts, params.maxToolTextBytes, params.toolOutputStore)
        : rawParts;
      const turnControl: ToolTurnControl = output.turnControl ?? 'continue';
      log.withFields({
        tool: call.name,
        ms: Date.now() - requestedAtMs,
        args: previewForLog(argsStr, 160),
        result: previewToolContent(finalParts),
        ...(turnControl !== 'continue' ? { turnControl } : {}),
      }).log('Tool call');
      return await finalize(finalParts, turnControl, tool.meta.recordEvent);
    } catch (error) {
      if (options?.signal?.aborted) throw error;
      const message = error instanceof Error ? error.message : String(error);
      log.withError(error).withFields({
        tool: call.name,
        ms: Date.now() - requestedAtMs,
        args: previewForLog(argsStr, 160),
      }).warn('Tool execution failed');
      return await finalize(
        [{ kind: 'text', text: JSON.stringify({ error: message }) }],
        'continue',
        tool.meta.recordEvent,
      );
    } finally {
      release();
    }
  };

  const executeBatch = (
    calls: readonly ToolCallRequest[],
    options?: ToolExecuteOptions,
  ): Promise<ExecutedToolCall[]> =>
    Promise.all(calls.map(call => execute(call, options)));

  return {
    schemas,
    execute,
    executeBatch,
  };
};
