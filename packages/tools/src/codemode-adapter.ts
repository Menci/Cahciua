import { createToolExecutor, DEFAULT_MAX_TOOL_TEXT_BYTES, toToolSchema } from '@cahciua/agent';
import type { ToolDefinition } from '@cahciua/agent';
import {
  createCodemodeSession,
  createCodexDialect,
  createQuickJsNgWasmRunner,
} from '@cahciua/codemode';
import type {
  CellExecutionLimits,
  CodemodeDialect,
  CodemodeImageDetail,
  CodemodeMediaBlob,
  CodemodeNotificationEvent,
  CodemodeOutputItem,
  CodemodeToolResult,
  CodemodeToolSpec,
  CodeRunner,
  JsonSchema,
  UnobservedCellCompletion,
} from '@cahciua/codemode';
import { estimateTextTokens } from '@cahciua/context';
import { truncateUtf8HeadTail } from '@cahciua/contracts';
import type {
  CodemodeKvStore,
  ContentPart,
  ImageDetail,
  ImageMeta,
  RunningCodeCellSummary,
  TaskCompletedPayload,
  ToolOutputStore,
} from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';
import * as v from 'valibot';

export const DEFAULT_MAX_NESTED_TOOL_TEXT_BYTES = 512_000;

/**
 * Matches Codex's MCP `CallToolResult` detector so multimodal nested tools
 * (`read_image`, `view_sticker_pack`, `generate_image`) render as
 * `Promise<CallToolResult>` in `exec` declarations and work seamlessly with
 * `content(...)` / `image(...)`.
 */
const MCP_CALL_TOOL_RESULT_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    content: { type: 'array', items: { type: 'object' } },
    isError: { type: 'boolean' },
    _meta: { type: 'object' },
  },
};

const DEFAULT_MULTIMODAL_TOOL_NAMES = new Set(['read_image', 'view_sticker_pack', 'generate_image']);

const AnyObjectSchema = v.record(v.string(), v.unknown());

export interface CreateCodemodeToolsetParams {
  readonly directTools: readonly ToolDefinition[];
  readonly nestedTools: readonly ToolDefinition[];
  readonly kvStore: CodemodeKvStore;
  readonly toolOutputStore: ToolOutputStore;
  readonly logger: Logger;
  readonly dialect?: CodemodeDialect;
  readonly runner?: CodeRunner;
  readonly limits?: CellExecutionLimits;
  readonly maxActiveCells?: number;
  readonly maxNestedToolTextBytes?: number;
  readonly multimodalToolNames?: ReadonlySet<string>;
  readonly onNotify?: (event: CodemodeNotificationEvent) => Promise<void> | void;
  readonly onUnobservedCompletion?: (event: UnobservedCellCompletion) => Promise<void> | void;
}

export interface CodemodeToolset {
  readonly tools: readonly ToolDefinition[];
  readonly listActiveCells: () => RunningCodeCellSummary[];
  readonly terminateAllCells: () => Promise<void>;
  readonly clearStore: () => Promise<void>;
  readonly dispose: () => Promise<void>;
}

const mapCodemodeImageDetail = (detail: CodemodeImageDetail | undefined): ImageDetail | undefined => {
  if (detail === 'low') return 'low';
  if (detail === 'high' || detail === 'original') return 'high';
  return undefined;
};

const toContentParts = (items: readonly CodemodeOutputItem[]): ContentPart[] => {
  if (items.length === 0) return [{ kind: 'text', text: '' }];
  return items.map((item): ContentPart => {
    if (item.kind === 'text') return { kind: 'text', text: item.text };
    if (item.kind === 'image') {
      const detail = mapCodemodeImageDetail(item.detail);
      return {
        kind: 'image',
        data: item.data,
        mimeType: item.mimeType,
        ...(detail ? { detail } : {}),
        ...(item.meta ? { meta: item.meta as ImageMeta } : {}),
      };
    }
    return { kind: 'text', text: `[audio:${item.mimeType} (${item.data.length} bytes)]` };
  });
};

const extractToolErrorMessage = (parts: readonly ContentPart[]): string => {
  const joined = parts
    .map(p => (p.kind === 'text' ? p.text : `[image:${p.mimeType}]`))
    .join('');
  try {
    const parsed: unknown = JSON.parse(joined);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const err = (parsed as Record<string, unknown>).error;
      if (typeof err === 'string' && err.length > 0) return err;
    }
  } catch {
    // Plain text error body.
  }
  return joined || 'Tool call failed';
};

const tryParseJsonContainer = (text: string): unknown => {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return text;
  try {
    return JSON.parse(trimmed);
  } catch {
    return text;
  }
};

const toCodemodeToolSpec = (
  tool: ToolDefinition,
  exposure: 'direct-only' | 'codemode-only',
  multimodalToolNames: ReadonlySet<string>,
): CodemodeToolSpec => {
  const schema = toToolSchema(tool);
  if (schema.kind === 'freeform') {
    return {
      name: schema.name,
      description: schema.description,
      kind: 'freeform',
      ...(schema.format ? { format: schema.format } : {}),
      exposure,
    };
  }
  return {
    name: schema.name,
    description: schema.description,
    kind: 'function',
    inputSchema: schema.parameters,
    ...(multimodalToolNames.has(schema.name) ? { outputSchema: MCP_CALL_TOOL_RESULT_SCHEMA } : {}),
    exposure,
  };
};

/**
 * Formats an unobserved background code cell completion into a durable
 * `task_completed` event payload, spilling oversized text to `tool_outputs`.
 */
export const formatUnobservedCellCompletion = (
  completion: UnobservedCellCompletion,
  toolOutputStore: ToolOutputStore,
  maxSummaryBytes: number = DEFAULT_MAX_TOOL_TEXT_BYTES,
): Omit<TaskCompletedPayload, 'type'> => {
  const durationSec = (completion.durationMs / 1_000).toFixed(1);
  const header = `Code cell #${completion.cellId} ${completion.status} in ${durationSec}s (${completion.preview})`;

  const textSegments: string[] = [];
  let imageCount = 0;
  let audioCount = 0;
  for (const item of completion.output) {
    if (item.kind === 'text') {
      if (item.text.length > 0) textSegments.push(item.text);
    } else if (item.kind === 'image') {
      imageCount += 1;
    } else {
      audioCount += 1;
    }
  }
  if (imageCount > 0) {
    textSegments.push(
      `[${imageCount} image${imageCount === 1 ? '' : 's'} emitted; call wait({ cell_id: "${completion.cellId}" }) to inspect]`,
    );
  }
  if (audioCount > 0) {
    textSegments.push(`[${audioCount} audio clip${audioCount === 1 ? '' : 's'} emitted]`);
  }

  const body = textSegments.join('\n').trim();
  const fullText = body.length > 0 ? `${header}\n${body}` : header;
  const numericId = Number.parseInt(completion.cellId, 10);
  const taskId = Number.isFinite(numericId) && numericId > 0 ? numericId : 0;

  if (Buffer.byteLength(fullText, 'utf8') <= maxSummaryBytes) {
    return {
      taskId,
      taskType: 'code_exec',
      finalSummary: fullText,
    };
  }

  const saved = toolOutputStore.save('exec', fullText);
  const excerpt = truncateUtf8HeadTail(fullText, Math.max(256, maxSummaryBytes - 200));
  return {
    taskId,
    taskType: 'code_exec',
    finalSummary: `${excerpt}\n\n[Output truncated: ${saved.byteLength} bytes saved as output_id=${saved.id}. Inspect via tools.read_tool_output({ output_id: ${saved.id} }).]`,
    outputId: saved.id,
  };
};

export const createCodemodeToolset = (params: CreateCodemodeToolsetParams): CodemodeToolset => {
  const log = params.logger.withContext('codemode');
  const multimodalToolNames = params.multimodalToolNames ?? DEFAULT_MULTIMODAL_TOOL_NAMES;

  const nestedByName = new Map<string, ToolDefinition>();
  for (const tool of params.nestedTools) {
    nestedByName.set(tool.name, tool);
  }

  const nestedExecutor = createToolExecutor({
    tools: params.nestedTools,
    toolOutputStore: params.toolOutputStore,
    maxToolTextBytes: params.maxNestedToolTextBytes ?? DEFAULT_MAX_NESTED_TOOL_TEXT_BYTES,
    logger: params.logger,
  });

  let nextMediaSeq = 1;
  let nextOuterCallSeq = 1;

  const toolSpecs: CodemodeToolSpec[] = [
    ...params.directTools.map(t => toCodemodeToolSpec(t, 'direct-only', multimodalToolNames)),
    ...params.nestedTools.map(t => toCodemodeToolSpec(t, 'codemode-only', multimodalToolNames)),
  ];

  const session = createCodemodeSession({
    tools: toolSpecs,
    dialect: params.dialect ?? createCodexDialect({ mode: 'mixed' }),
    runner: params.runner ?? createQuickJsNgWasmRunner(),
    kvStore: params.kvStore,
    ...(params.limits ? { limits: params.limits } : {}),
    ...(params.maxActiveCells !== undefined ? { maxActiveCells: params.maxActiveCells } : {}),
    hooks: {
      estimateTokens: estimateTextTokens,
      onNotify: async event => {
        log.withFields({ cellId: event.cellId, callId: event.callId, chars: event.text.length }).debug('Code cell notify');
        await params.onNotify?.(event);
      },
      ...(params.onUnobservedCompletion
        ? { onUnobservedCompletion: params.onUnobservedCompletion }
        : {}),
    },
    host: {
      invokeTool: async ({ nestedCallId, name, args, signal }): Promise<CodemodeToolResult> => {
        const def = nestedByName.get(name);
        const normalizedArgs: string | Record<string, unknown> = def?.kind === 'freeform'
          ? (typeof args === 'string' ? args : String(args ?? ''))
          : (args === undefined ? {} : args as Record<string, unknown>);

        const executed = await nestedExecutor.execute(
          { callId: nestedCallId, name, args: normalizedArgs },
          { signal },
        );

        if (executed.isError) {
          return {
            value: extractToolErrorMessage(executed.content),
            isError: true,
          };
        }

        const hasImage = executed.content.some(p => p.kind === 'image');
        if (hasImage || multimodalToolNames.has(name)) {
          const media = new Map<string, CodemodeMediaBlob>();
          const blocks: Record<string, unknown>[] = [];
          for (const part of executed.content) {
            if (part.kind === 'text') {
              blocks.push({ type: 'text', text: part.text });
            } else {
              const handle = `media://cm_${nextMediaSeq++}`;
              media.set(handle, {
                kind: 'image',
                mimeType: part.mimeType,
                data: part.data,
                ...(part.detail ? { detail: part.detail } : {}),
                ...(part.meta ? { meta: part.meta as Readonly<Record<string, unknown>> } : {}),
              });
              blocks.push({
                type: 'image',
                data: handle,
                mimeType: part.mimeType,
                ...(part.detail ? { _meta: { detail: part.detail } } : {}),
              });
            }
          }
          return {
            value: { content: blocks, isError: false },
            ...(media.size > 0 ? { media } : {}),
            turnControl: executed.turnControl,
          };
        }

        const text = executed.content
          .map(p => (p.kind === 'text' ? p.text : ''))
          .join('');
        return {
          value: tryParseJsonContainer(text),
          turnControl: executed.turnControl,
        };
      },
    },
  });

  const dialectTools: ToolDefinition[] = [];
  for (const exposed of session.getExposedTools()) {
    if (!session.isCodemodeTool(exposed.name)) continue;

    if (exposed.kind === 'freeform') {
      dialectTools.push({
        kind: 'freeform',
        name: exposed.name,
        description: exposed.description,
        ...(exposed.format ? { format: exposed.format } : {}),
        meta: { concurrency: 'parallel', recordEvent: true, truncateOutput: false },
        execute: async (input, ctx) => {
          ctx.signal?.throwIfAborted();
          const res = await session.handleToolCall(
            { callId: ctx.callId ?? `cm_call_${nextOuterCallSeq++}`, name: exposed.name, args: input },
            ctx.signal,
          );
          if (ctx.signal?.aborted) ctx.signal.throwIfAborted();
          return {
            content: toContentParts(res.items),
            turnControl: res.turnControl,
          };
        },
      });
    } else {
      dialectTools.push({
        name: exposed.name,
        description: exposed.description,
        schema: AnyObjectSchema,
        ...(exposed.parameters ? { rawParameters: exposed.parameters } : {}),
        meta: { concurrency: 'parallel', recordEvent: true, truncateOutput: false },
        execute: async (input, ctx) => {
          ctx.signal?.throwIfAborted();
          const res = await session.handleToolCall(
            {
              callId: ctx.callId ?? `cm_call_${nextOuterCallSeq++}`,
              name: exposed.name,
              args: input as Record<string, unknown>,
            },
            ctx.signal,
          );
          if (ctx.signal?.aborted) ctx.signal.throwIfAborted();
          return {
            content: toContentParts(res.items),
            turnControl: res.turnControl,
          };
        },
      });
    }
  }

  return {
    tools: [...params.directTools, ...dialectTools],
    listActiveCells: () => [...session.listActiveCells()],
    terminateAllCells: () => session.terminateAllCells(),
    clearStore: () => session.clearStore(),
    dispose: () => session.dispose(),
  };
};
