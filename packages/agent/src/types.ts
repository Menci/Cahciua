import type {
  AgentSessionRecord,
  AgentSessionRole,
  AgentSessionStore,
  ImageDescriber,
  PromptEnvelope,
  SessionBackendKind,
  TokenUsage,
  ToolCallResultPart,
  ToolOutputStore,
  ToolSchema,
} from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';

import type { BackgroundTaskScope } from './background-task';
import type { CompactionMode, CompactionTrigger } from './compaction';
import type { SessionLedger } from './session-ledger';
import type { ToolExecutor } from './tool-executor';
import type { ExecutedToolCall, ToolDefinition } from './tool-types';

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
  readonly loadFullWindow: (reason: 'turn_start' | 'reseed') => Promise<ContextWindowSnapshot> | ContextWindowSnapshot;
  readonly loadDelta: (afterCursor: number, reason: 'turn_start' | 'steer') => Promise<ContextDeltaSnapshot> | ContextDeltaSnapshot;
}

export interface FallbackSliceOptions {
  readonly range?: { readonly start: number; readonly end: number };
  /** Replaces the pre-compaction window summary when binary-halving chunks an oversized backlog. */
  readonly summaryOverride?: string;
}

export type AgentTurnOutcome =
  | {
    readonly status: 'completed';
    readonly usage: TokenUsage;
    readonly lastFedCursor: number;
    readonly terminated: boolean;
  }
  | { readonly status: 'aborted' };

export interface BackendTurnHooks {
  readonly onToolStart?: (callId: string, name: string) => void;
  readonly onToolEnd?: (executed: ExecutedToolCall) => Promise<void> | void;
  readonly onAssistantText?: (text: string) => Promise<void> | void;
}

export interface BackendTurnParams {
  readonly systemPrompt: string;
  readonly ledger: SessionLedger;
  readonly toolExecutor: ToolExecutor;
  readonly context: ContextSource;
  readonly resetSession: () => Promise<void>;
  readonly signal?: AbortSignal;
  readonly hooks?: BackendTurnHooks;
}

export interface BackendLiveCompactionParams {
  readonly row: AgentSessionRecord;
  readonly systemPrompt: string;
  readonly prompt: string;
  readonly toolSchemas: readonly ToolSchema[];
  readonly sessionStore: AgentSessionStore;
  readonly signal?: AbortSignal;
}

export type BackendLiveCompactionResult =
  | { readonly ok: true; readonly summary: string; readonly usage: TokenUsage }
  | { readonly ok: false; readonly reason: string };

export interface BackendColdCompactionParams {
  readonly systemPrompt: string;
  readonly prompt: PromptEnvelope;
  readonly signal?: AbortSignal;
}

/**
 * Polymorphic backend driver encapsulating either native LLM protocols or ACP
 * remote sessions. Keeps transport/protocol specifics and runtime handles
 * (`AcpRuntime`, SDK conversations) completely outside `Agent`.
 */
export interface AgentBackend {
  readonly kind: SessionBackendKind;
  readonly model: string;
  readonly maxImagesAllowed?: number;
  readonly runTurn: (params: BackendTurnParams) => Promise<AgentTurnOutcome>;
  readonly compactLive: (params: BackendLiveCompactionParams) => Promise<BackendLiveCompactionResult>;
  readonly compactCold: (params: BackendColdCompactionParams) => Promise<{ readonly text: string; readonly usage: TokenUsage }>;
  readonly notifyNewEvents: () => void;
  readonly reset: (persistedState: string | null) => Promise<void>;
  readonly dispose: (options?: { readonly closeRemote?: boolean }) => Promise<void>;
}

export interface AgentToolCallRecord {
  readonly callId: string;
  readonly name: string;
  readonly args: string;
  readonly requestedAtMs: number;
  /** Omitted for crash-interrupted tool calls whose execution outcome is unknown. */
  readonly result?: readonly ToolCallResultPart[];
}

export interface CompactionSelection {
  readonly nextCursor: number;
  readonly allowLive: boolean;
  readonly livePrompt: string;
  readonly buildFallbackSlice: (options?: FallbackSliceOptions) => {
    readonly prompt: PromptEnvelope;
    readonly itemCount: number;
  };
}

/**
 * Durable event log and compaction window port for an `Agent` (Primary backed
 * by `chat_windows` + `events`; Subagent backed by `subagents` + `subagent_events`).
 */
export interface AgentHistory {
  readonly advanceCursor: (cursor: number) => void;
  readonly appendToolCall: (record: AgentToolCallRecord) => void;
  readonly appendAssistantText?: (text: string) => void;
  readonly selectCompaction: (ctx: {
    readonly mode: CompactionMode;
    readonly lastFedCursor: number;
  }) => Promise<CompactionSelection | null> | CompactionSelection | null;
  readonly commitCompaction: (commit: {
    readonly nextCursor: number;
    readonly summary: string;
    readonly usage: TokenUsage;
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
}

/** Scoped runtime collaborators injected into `createAgent`. */
export interface AgentDeps {
  readonly backend: AgentBackend;
  readonly sessionStore: AgentSessionStore;
  readonly toolOutputStore: ToolOutputStore;
  readonly history: AgentHistory;
  readonly backgroundTasks?: BackgroundTaskScope;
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
  readonly startedAt?: number;
  readonly currentTool?: string;
  readonly lastTool?: string;
  readonly toolCallCount: number;
}

export interface RunAgentTurnOptions {
  readonly context: ContextSource;
  readonly triggerLabel?: string;
  readonly signal?: AbortSignal;
  /** Fires `true` when the agent is actively working/thinking and `false` when yielding or done. */
  readonly onWorkingChange?: (working: boolean) => void;
}

/**
 * Unified role-agnostic agent runtime shared identically by Primary and
 * Subagents. Owns `SessionLedger`, `ToolExecutor`, crash-interrupted tool
 * recovery, overflow recovery, pre-turn (+ optional eager post-turn)
 * compaction, live activity state, and structured lifecycle logging.
 */
export interface Agent {
  readonly role: AgentSessionRole;
  readonly backendKind: SessionBackendKind;
  readonly model: string;
  readonly hasWarmSession: () => boolean;
  /** True on startup when the persisted session crashed mid-turn (`turnState.status === 'running'`). */
  readonly hasUnfinishedTurn: () => boolean;
  readonly getStats: () => AgentStats;
  readonly getActivity: () => AgentActivity;
  readonly runTurn: (options: RunAgentTurnOptions) => Promise<AgentTurnOutcome>;
  readonly compact: (trigger: CompactionTrigger, signal?: AbortSignal) => Promise<boolean>;
  readonly notifyNewEvents: () => void;
  readonly reset: () => Promise<void>;
  readonly dispose: (options?: { readonly closeRemote?: boolean }) => Promise<void>;
}
