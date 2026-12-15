import type { ContentPart, ToolSchema } from '@cahciua/contracts';
import { toJsonSchema } from '@valibot/to-json-schema';
import type * as v from 'valibot';

export type ToolConcurrency = 'parallel' | 'exclusive';

/**
 * Post-tool turn continuation control:
 *
 * - `continue` (default): feed result back to the model for another step.
 * - `yield`: early-stop the turn when every tool in the batch yields (e.g. `send_message`/`react`/`message_main` with `still_working: false`), saving a round-trip.
 * - `terminate`: hard-stop the turn regardless of sibling calls (e.g. `finalize_subagent`).
 */
export type ToolTurnControl = 'continue' | 'yield' | 'terminate';

export interface ToolProgressHandle {
  /** Appends incremental live output inspectable via `peekLiveOutput` while running. */
  readonly appendOutput: (chunk: string | Buffer) => void;
  /** Updates the human-readable preview displayed in task lists and volatile tails. */
  readonly setPreview: (preview: string) => void;
}

export interface ToolBackgroundOptions {
  /** Foreground wait budget in ms before promoting to background (`0` promotes immediately). */
  readonly waitMs: number;
  /** Optional hard timeout in ms enforced across foreground and background execution. */
  readonly maxTimeoutMs?: number;
  /** Human-readable preview shown in task lists and volatile tails. */
  readonly preview: string;
  /** Optional intent label carried into `<task-completed>`. */
  readonly intention?: string;
}

export interface ToolMeta {
  /** `exclusive` tools serialize against sibling calls via a FIFO readers-writer gate. */
  readonly concurrency: ToolConcurrency;
  /** Whether completed calls persist as `tool_call` events (`false` for `send_message`, whose echo is the event). Any tool returning image parts must set `true`. */
  readonly recordEvent: boolean;
  /** Whether text outputs exceeding `maxToolTextBytes` persist to `tool_outputs` and truncate (`false` for `read_tool_output`). */
  readonly truncateOutput: boolean;
  /** Optional declarative backgrounding policy: when set and a `BackgroundTaskScope` is attached, slow executions promote to background transparently after `waitMs`. */
  readonly background?: (input: unknown) => ToolBackgroundOptions | null;
}

export interface ToolOutput {
  content: string | ContentPart[];
  /** Defaults to `'continue'`. */
  turnControl?: ToolTurnControl;
}

export interface ToolExecutionContext {
  readonly signal?: AbortSignal;
  readonly progress?: ToolProgressHandle;
}

export interface ToolDefinition<
  TSchema extends v.BaseSchema<unknown, unknown, v.BaseIssue<unknown>> = v.BaseSchema<unknown, unknown, v.BaseIssue<unknown>>,
> {
  readonly name: string;
  readonly description: string;
  readonly schema: TSchema;
  readonly meta: ToolMeta;
  execute: (
    input: v.InferOutput<TSchema>,
    ctx: ToolExecutionContext,
  ) => Promise<ToolOutput> | ToolOutput;
}

export interface ExecutedToolCall {
  readonly callId: string;
  readonly name: string;
  readonly args: string;
  readonly requestedAtMs: number;
  readonly content: readonly ContentPart[];
  readonly turnControl: ToolTurnControl;
  readonly recordEvent: boolean;
}

export const toToolSchema = (tool: ToolDefinition): ToolSchema => {
  const jsonSchema = toJsonSchema(tool.schema, { errorMode: 'ignore' }) as Record<string, unknown>;
  const parameters = { ...jsonSchema };
  delete parameters.$schema;
  return {
    name: tool.name,
    description: tool.description,
    parameters,
  };
};
