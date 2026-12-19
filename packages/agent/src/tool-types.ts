import type { ContentPart, CustomToolFormatSpec, ToolSchema } from '@cahciua/contracts';
import { toJsonSchema } from '@valibot/to-json-schema';
import type * as v from 'valibot';

export type ToolConcurrency = 'parallel' | 'exclusive';

/**
 * Post-tool turn continuation control:
 *
 * - `continue` (default): feed result back to the model for another step.
 * - `yield`: on `host_step`, early-stop when every tool in the batch succeeds with `yield` and no tool notifications arrived (e.g. `send_message` / `react`), saving a round-trip; ignored on `remote_turn`.
 * - `stop_batch`: on `host_step`, early-stop after this batch when no sibling tool errored, no new external input steered, and no tool notifications arrived (e.g. `stop_agent` targeting self); ignored on `remote_turn`.
 */
export type ToolTurnControl = 'continue' | 'yield' | 'stop_batch';

export interface ToolMeta {
  /** `exclusive` tools serialize against sibling calls via a FIFO readers-writer gate. */
  readonly concurrency: ToolConcurrency;
  /** Whether completed calls persist as `tool_call` events (`false` for `send_message`, whose echo is the event). Any tool returning image parts must set `true`. */
  readonly recordEvent: boolean;
  /** Whether text outputs exceeding `maxToolTextBytes` persist to `tool_outputs` and truncate (`false` for `read_tool_output`). */
  readonly truncateOutput: boolean;
}

export interface ToolOutput {
  content: string | ContentPart[];
  /** Defaults to `'continue'`. */
  turnControl?: ToolTurnControl;
  /** Marks a domain-level tool failure propagated to `ExecutedToolCall.isError`, suppressing `host_step` batch early-stop (`yield` / `stop_batch`). */
  isError?: boolean;
}

export interface ToolExecutionContext {
  readonly callId?: string;
  readonly signal?: AbortSignal;
}

export interface FunctionToolDefinition<
  TSchema extends v.BaseSchema<unknown, unknown, v.BaseIssue<unknown>> = v.BaseSchema<unknown, unknown, v.BaseIssue<unknown>>,
> {
  readonly kind?: 'function';
  readonly name: string;
  readonly description: string;
  readonly schema: TSchema;
  /** Optional pre-built JSON Schema overriding `toJsonSchema(schema)` (used by externally specified dialect tools). */
  readonly rawParameters?: Readonly<Record<string, unknown>>;
  readonly meta: ToolMeta;
  execute: (
    input: v.InferOutput<TSchema>,
    ctx: ToolExecutionContext,
  ) => Promise<ToolOutput> | ToolOutput;
}

export interface FreeformToolDefinition {
  readonly kind: 'freeform';
  readonly name: string;
  readonly description: string;
  readonly format?: CustomToolFormatSpec;
  readonly meta: ToolMeta;
  execute: (
    input: string,
    ctx: ToolExecutionContext,
  ) => Promise<ToolOutput> | ToolOutput;
}

export type ToolDefinition<
  TSchema extends v.BaseSchema<unknown, unknown, v.BaseIssue<unknown>> = v.BaseSchema<unknown, unknown, v.BaseIssue<unknown>>,
> = FunctionToolDefinition<TSchema> | FreeformToolDefinition;

export interface ExecutedToolCall {
  readonly callId: string;
  readonly name: string;
  readonly args: string;
  readonly requestedAtMs: number;
  readonly content: readonly ContentPart[];
  readonly turnControl: ToolTurnControl;
  readonly recordEvent: boolean;
  /** True when the tool call was rejected (unknown tool / invalid arguments), returned `ToolOutput.isError`, or threw an execution error. */
  readonly isError?: boolean;
}

export const toToolSchema = (tool: ToolDefinition): ToolSchema => {
  if (tool.kind === 'freeform') {
    return {
      kind: 'freeform',
      name: tool.name,
      description: tool.description,
      ...(tool.format ? { format: tool.format } : {}),
    };
  }
  if (tool.rawParameters) {
    return {
      name: tool.name,
      description: tool.description,
      parameters: { ...tool.rawParameters },
    };
  }
  const jsonSchema = toJsonSchema(tool.schema, { errorMode: 'ignore' }) as Record<string, unknown>;
  const parameters = { ...jsonSchema };
  delete parameters.$schema;
  return {
    name: tool.name,
    description: tool.description,
    parameters,
  };
};
