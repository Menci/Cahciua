import type { ToolCall } from './content';
import type { TaskCompletedPayload, ToolCallPayload } from './events';
import type { WindowStickerPacksSnapshot } from './sticker-packs';

/** Sole durable owner of a chat's active window epoch, compaction frontier, completion watermark, and offline flag. */
export interface ChatWindowRecord {
  chatId: string;
  windowEpochId: number;
  /** Inclusive `events.id` where the current verbatim window starts (`0` = start of chat). */
  cursorEventId: number;
  summary: string | null;
  /** Monotonic completion watermark (advances only when Probe returns `no_action`, Primary finishes a turn, or `/clear`/`/online` skips past events). */
  lastProcessedEventId: number;
  /** Lazily pinned once per window epoch on first prompt build; reset to `null` on compaction or `/clear`. */
  stickerPacksSnapshot: WindowStickerPacksSnapshot | null;
  offline: boolean;
  updatedAt: number;
}

/** Unique opaque backend identity string (`llm:...` or `acp:...`) so switching wire modes or endpoints always starts a fresh session. */
export type SessionBackendKind = `llm:${string}` | `acp:${string}`;

export type SubagentRole = `subagent:${string}`;

export type AgentSessionRole = 'primary' | SubagentRole;

/** Discriminated turn execution state blocking invalid `{ idle, pendingTools }` combinations. */
export type AgentSessionTurnState =
  | { readonly status: 'idle' }
  | { readonly status: 'running'; readonly pendingTools: readonly ToolCall[] };

/**
 * Single live session generation per `(chatId, role)`. Absence of a row means
 * the next turn seeds fresh; every reset, compaction, model/backend switch, or
 * image-watermark re-seed deletes the row (cascading any stateless chunks).
 */
export interface AgentSessionRecord {
  id: number;
  chatId: string;
  role: AgentSessionRole;
  backendKind: SessionBackendKind;
  modelName: string;
  systemHash: string;
  /** Opaque backend-private continuation state (`previous_response_id`, buffered tool results, ACP remote session ID); never inspected by core or db. */
  backendState: string | null;
  lastFedCursor: number;
  lastInputTokens: number;
  activeImageCount: number;
  /** Incremented per model step / ACP tool call; `stepCount > 1` marks a session eligible for bloat reset. */
  stepCount: number;
  /** Active turn & in-flight tools marker; never cleared on graceful abort so restart recovers cleanly. */
  turnState: AgentSessionTurnState;
  createdAt: number;
  updatedAt: number;
}

/** Append-only durable audit record for one agent model step (`host_step`) or remote turn (`remote_turn`). */
export interface AgentStepLogInput {
  readonly backendKind: SessionBackendKind;
  readonly modelName: string;
  readonly requestedAtMs: number;
  readonly durationMs: number;
  readonly fedUpToCursor: number;
  readonly text: string;
  readonly reasoning?: string;
  readonly toolCalls: readonly ToolCall[];
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly createdAt: number;
}

export type ProbeDecisionKind = 'act' | 'no_action' | 'invalid';

export interface ProbeLogRecord {
  chatId: string;
  windowEpochId: number;
  requestedAtMs: number;
  fedUpToEventId: number;
  decision: ProbeDecisionKind;
  reason?: string;
  modelName: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  createdAt: number;
}

/** Durable lifecycle state; live `'running' | 'idle'` is projected from in-memory runner state while `'active'`. */
export type SubagentStatus = 'active' | 'finalized' | 'killed' | 'failed';

export type SubagentToMainMessageType = 'update' | 'question' | 'result' | 'error';

export const SUBAGENT_INTERNAL_TOOL_NAMES = [
  'bash',
  'web_search',
  'web_fetch',
  'download_file',
  'read_image',
  'generate_image',
  'query_chat_db',
  'list_chat_members',
  'get_user_profile',
  'get_chat_info',
  'read_tool_output',
] as const;

export type SubagentInternalToolName = (typeof SUBAGENT_INTERNAL_TOOL_NAMES)[number];

export type BackendRef =
  | { readonly kind: 'llm'; readonly key: string }
  | { readonly kind: 'acp'; readonly key: string };

/** Symbolic backend and tool allowlist snapshot persisted per subagent (credentials stay in live config). */
export interface SubagentConfigSnapshot {
  backendRef: BackendRef;
  toolNames: SubagentInternalToolName[];
}

interface SubagentRecordBase {
  chatId: string;
  subagentId: string;
  preset: string | null;
  configSnapshot: SubagentConfigSnapshot;
  /** Pinned immutable mission brief rendered as window header across compactions. */
  task: string;
  context: string | null;
  expectedOutput: string | null;
  /** Compaction window summary (never written by `finalize_subagent`). */
  windowSummary: string | null;
  /** Inclusive `subagent_events.id` where the current active window starts (`0` = start of subagent). */
  cursorEventId: number;
  /** Monotonic completion watermark mirroring `chat_windows.lastProcessedEventId`. */
  lastProcessedEventId: number;
  createdAt: number;
  updatedAt: number;
}

export type SubagentRecord =
  | (SubagentRecordBase & {
    status: 'active';
    errorMessage: null;
    finalizedAt: null;
  })
  | (SubagentRecordBase & {
    status: 'finalized' | 'killed';
    errorMessage: null;
    finalizedAt: number;
  })
  | (SubagentRecordBase & {
    status: 'failed';
    errorMessage: string;
    finalizedAt: number;
  });

/**
 * Append-only, backend-independent timeline payload for a subagent.
 * The immutable mission brief lives on `SubagentRecord` (`task`/`context`/`expectedOutput`).
 */
export type SubagentEventPayload =
  | { type: 'start' }
  | { type: 'instruction'; message: string }
  | { type: 'status_request'; message?: string }
  | TaskCompletedPayload
  | ToolCallPayload
  | { type: 'assistant'; text: string };

export interface SubagentEventRecord {
  id: number;
  chatId: string;
  subagentId: string;
  payload: SubagentEventPayload;
  createdAt: number;
}
