import type {
  AcpTurnDriver,
  AgentDriver,
  AgentSessionRole,
  AgentSessionStore,
  DriverColdCompactionParams,
  DriverLiveCompactionParams,
  DriverLiveCompactionResult,
  HostStepResult,
  HostStepSession,
  HostToolResult,
  ImageDescriber,
  LlmStepDriver,
  PromptEnvelope,
  RemoteToolCallRequest,
  RemoteTurnResult,
  RemoteTurnRunOptions,
  RemoteTurnSession,
  SessionBackendKind,
  TokenUsage,
  ToolCallResultPart,
  ToolOutputStore,
} from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';

import type { BackgroundTaskScope } from './background-task';
import type { CompactionMode, CompactionTrigger } from './compaction';
import type { RetryPolicy } from './retry';
import type { ToolDefinition } from './tool-types';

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

/** Role-agnostic execution phase exposed for external observers (e.g. typing indicator, status views). */
export type AgentPhase = 'idle' | 'compacting' | 'thinking' | 'running_tools' | 'yielding';

export type {
  AcpTurnDriver,
  AgentDriver,
  DriverColdCompactionParams,
  DriverLiveCompactionParams,
  DriverLiveCompactionResult,
  HostStepResult,
  HostStepSession,
  HostToolResult,
  LlmStepDriver,
  RemoteToolCallRequest,
  RemoteTurnResult,
  RemoteTurnRunOptions,
  RemoteTurnSession,
};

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
  /** Optional monotonic window epoch (e.g. `chat_windows.windowEpochId`) fencing stale compaction commits. */
  readonly getEpoch?: () => number;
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

/**
 * Optional policy evaluated when a turn finishes without terminating.
 * Returning a non-empty reminder string injects a follow-up prompt within the
 * same turn; returning `null` accepts completion.
 */
export interface AgentCompletionGuard {
  readonly check: (ctx: {
    readonly remindersSent: number;
    readonly toolCallsInTurn: number;
  }) => string | null;
}

/** Immutable static specification and policy for an `Agent`. */
export interface AgentConfig {
  readonly role: AgentSessionRole;
  readonly systemPrompt: string;
  readonly tools: readonly ToolDefinition[];
  readonly compaction: AgentCompactionConfig;
  readonly maxToolTextBytes?: number;
  readonly retry?: RetryPolicy;
  readonly completionGuard?: AgentCompletionGuard;
}

/** Scoped runtime collaborators injected into `createAgent`. */
export interface AgentDeps {
  readonly driver: AgentDriver;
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
  readonly phase: AgentPhase;
  readonly startedAt?: number;
  /** Snapshot of all concurrently executing tool names. */
  readonly activeTools: readonly string[];
  /** First active tool name (convenience projection for single-field status displays). */
  readonly currentTool?: string;
  readonly lastTool?: string;
  readonly toolCallCount: number;
}

export interface RunAgentTurnOptions {
  readonly context: ContextSource;
  readonly triggerLabel?: string;
  readonly signal?: AbortSignal;
  /** Invoked whenever the agent transitions between `idle`, `compacting`, `thinking`, `running_tools`, and `yielding`. */
  readonly onPhaseChange?: (phase: AgentPhase) => void;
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
