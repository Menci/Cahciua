import type {
  AgentDriver,
  AgentSessionRole,
  AgentSessionStore,
  ContentPart,
  HostToolNotification,
  ImageDescriber,
  PromptEnvelope,
  RetryPolicy,
  SessionBackendKind,
  TokenUsage,
  ToolOutputStore,
} from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';

import type { CompactionMode, CompactionTrigger } from './compaction';
import type { ToolDefinition, ToolTurnControl } from './tool-types';

export interface ContextWindowSnapshot {
  readonly cursor: number;
  readonly prompt: PromptEnvelope;
}

export interface ContextDeltaSnapshot {
  readonly cursor: number;
  readonly prompt: PromptEnvelope;
  /** True when the delta contains new external input (excluding self-generated `tool_call` / self-sent echoes). */
  readonly hasExternalContent: boolean;
}

/** Per-turn prompt provider passed to `Agent.runTurn`. */
export interface ContextSource {
  readonly loadFullWindow: () => Promise<ContextWindowSnapshot> | ContextWindowSnapshot;
  readonly loadDelta: (afterCursor: number, reason: 'turn_start' | 'steer') => Promise<ContextDeltaSnapshot> | ContextDeltaSnapshot;
}

export interface WindowTokenEstimateContext {
  /** Estimated static token cost of `systemPrompt` and serialized tool schemas. */
  readonly staticOverheadTokens: number;
  readonly maxImagesAllowed?: number;
  /** Present when a compatible warm session exists; anchors estimate on real server `lastInputTokens`. */
  readonly warmSession?: {
    readonly lastFedCursor: number;
    readonly lastInputTokens: number;
    readonly activeImageCount: number;
  };
}

export interface CompactionBatchSlice {
  /** Inclusive cursor where the next window starts when this slice is committed. */
  readonly nextCursor: number;
  readonly prompt: PromptEnvelope;
  /** Number of source events covered by this cold slice (`<= 1` cannot be halved further). */
  readonly eventCount: number;
  /** When set, no renderable items existed in this slice; advance cursor directly while keeping this summary. */
  readonly skipSummary?: string;
}

export type AgentTurnOutcome =
  | {
    readonly status: 'completed';
    readonly usage: TokenUsage;
    readonly lastFedCursor: number;
    readonly finalText: string;
  }
  | { readonly status: 'aborted' };

/** Role-agnostic execution phase exposed for external observers (e.g. status views). */
export type AgentPhase = 'idle' | 'compacting' | 'thinking' | 'running_tools' | 'yielding';

/** Role-agnostic lifecycle events emitted during `Agent.runTurn`. */
export type AgentTurnEvent =
  | { readonly type: 'step_completed'; readonly stepNumber: number; readonly willContinue: boolean }
  | { readonly type: 'tool_started'; readonly callId: string; readonly name: string }
  | { readonly type: 'tool_ended'; readonly callId: string; readonly name: string; readonly turnControl: ToolTurnControl }
  | { readonly type: 'turn_ended' };

export interface AgentToolCallRecord {
  readonly callId: string;
  readonly name: string;
  readonly args: string;
  readonly requestedAtMs: number;
  /** Omitted for crash-interrupted tool calls whose execution outcome is unknown. */
  readonly result?: readonly ContentPart[];
}

export interface CompactionSelection {
  /** Target cursor for cache-friendly live compaction (`allowLive: true`). */
  readonly nextCursor: number;
  readonly allowLive: boolean;
  readonly livePrompt: string;
  /** True when more evicted events remain beyond this cold batch's cursor (backlog catch-up). */
  readonly hasMoreColdBatches?: boolean;
  /**
   * Builds a cold compaction prompt for this batch. Passing `maxEvents` narrows
   * the batch to a smaller prefix so overflow recovery commits every completed
   * prefix directly to durable storage.
   */
  readonly buildColdBatch: (maxEvents?: number) => CompactionBatchSlice | null;
}

/**
 * Durable event log and compaction window port for an `Agent` (Primary backed
 * by `chat_windows` + `events`; Subagent backed by `subagents` + `subagent_events`).
 */
export interface AgentHistory {
  /** Optional monotonic window epoch (e.g. `chat_windows.windowEpochId`) fencing stale compaction commits. */
  readonly getEpoch?: () => number;
  readonly advanceCursor: (cursor: number) => void;
  readonly appendToolCall: (record: AgentToolCallRecord) => void;
  readonly appendAssistantText?: (text: string) => void;
  /** Fast local estimate of the active window's token count (warm-anchored when warm, full-window when cold). */
  readonly estimateWindowTokens?: (ctx: WindowTokenEstimateContext) => number;
  readonly selectCompaction: (ctx: {
    readonly mode: CompactionMode;
    readonly lastFedCursor: number;
    readonly coldBatchTokenBudget: number;
    readonly maxImagesAllowed?: number;
  }) => Promise<CompactionSelection | null> | CompactionSelection | null;
  readonly commitCompaction: (commit: {
    readonly nextCursor: number;
    readonly summary: string;
    readonly usage: TokenUsage;
    readonly modelName: string;
  }) => void;
}

export interface AgentCompactionConfig {
  readonly maxContextTokens: number;
  /** When `true`, also checks threshold compaction right after a completed turn. Defaults to `false`. */
  readonly eager?: boolean;
  readonly fallbackSystemPrompt: string;
  readonly fallbackInstruction: string;
}

/** Immutable static specification and policy for an `Agent`. */
export interface AgentConfig {
  readonly role: AgentSessionRole;
  readonly systemPrompt: string;
  readonly tools: readonly ToolDefinition[];
  readonly compaction: AgentCompactionConfig;
  readonly maxToolTextBytes?: number;
  readonly retry?: RetryPolicy;
}

/** Scoped runtime collaborators injected into `createAgent`. */
export interface AgentDeps {
  readonly driver: AgentDriver;
  readonly sessionStore: AgentSessionStore;
  readonly toolOutputStore: ToolOutputStore;
  readonly history: AgentHistory;
  readonly describeImage?: ImageDescriber;
  readonly logger: Logger;
}

export interface AgentStats {
  readonly warm: boolean;
  readonly lastFedCursor: number;
  readonly lastInputTokens: number;
  readonly activeImageCount: number;
  readonly stepCount: number;
}

export interface AgentActivity {
  readonly running: boolean;
  readonly phase: AgentPhase;
  readonly startedAt?: number;
  /** First active tool name when one or more tools are executing concurrently. */
  readonly currentTool?: string;
  readonly lastTool?: string;
  readonly toolCallCount: number;
}

export interface RunAgentTurnOptions {
  readonly context: ContextSource;
  readonly triggerLabel?: string;
  readonly signal?: AbortSignal;
  /** Invoked for turn lifecycle events (step completion, tool start/end, turn end). */
  readonly onEvent?: (event: AgentTurnEvent) => void;
}

/**
 * Unified role-agnostic agent runtime shared identically by Primary and
 * Subagents across LLM and ACP drivers. Owns the single turn state machine,
 * `SessionLedger`, `ToolExecutor`, atomic SQLite crash-recovery and completion
 * commits, bounded retry, dirty-failure quarantine, two-phase compaction,
 * overflow recovery, and live phase/activity tracking.
 */
export interface Agent {
  readonly role: AgentSessionRole;
  readonly backendKind: SessionBackendKind;
  readonly model: string;
  /** True on startup when the persisted session crashed mid-turn (`turnState.status === 'running'`). */
  readonly hasUnfinishedTurn: () => boolean;
  /** True when the active window's estimated or last-reported token count meets or exceeds `maxContextTokens`. */
  readonly needsCompaction: () => boolean;
  readonly getStats: () => AgentStats;
  readonly getActivity: () => AgentActivity;
  readonly runTurn: (options: RunAgentTurnOptions) => Promise<AgentTurnOutcome>;
  readonly compact: (trigger: CompactionTrigger, signal?: AbortSignal) => Promise<boolean>;
  readonly notifyNewEvents: () => void;
  /**
   * Injects a mid-turn tool notification (e.g. Codex `exec` `notify(...)`) into
   * the active turn, matching Codex `inject_if_running`. Returns `false` when
   * no turn is currently active.
   */
  readonly injectToolNotification: (notification: HostToolNotification) => boolean;
  readonly reset: () => Promise<void>;
  readonly dispose: (options?: { readonly closeRemote?: boolean }) => Promise<void>;
}
