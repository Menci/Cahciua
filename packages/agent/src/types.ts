import type {
  AgentSessionRole,
  AgentSessionStore,
  ContentPart,
  ImageDescriber,
  PromptEnvelope,
  SessionBackendKind,
  TokenUsage,
  ToolCallResultPart,
  ToolOutputStore,
  ToolSchema,
} from '@cahciua/contracts';
import type { LlmStepResult, ToolResult } from '@cahciua/llm';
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

export interface DriverLiveCompactionParams {
  readonly systemPrompt: string;
  readonly prompt: string;
  readonly state: string | null;
  readonly initialChunks: readonly string[];
  readonly toolSchemas: readonly ToolSchema[];
  readonly signal?: AbortSignal;
}

export type DriverLiveCompactionResult =
  | { readonly ok: true; readonly summary: string; readonly usage: TokenUsage }
  | { readonly ok: false; readonly reason: string };

export interface DriverColdCompactionParams {
  readonly systemPrompt: string;
  readonly prompt: PromptEnvelope;
  readonly signal?: AbortSignal;
}

export interface HostStepSession {
  readonly step: (params: {
    readonly userPrompt?: PromptEnvelope;
    readonly tools: readonly ToolSchema[];
    readonly signal?: AbortSignal;
  }) => Promise<LlmStepResult>;
  readonly recordToolResults: (results: readonly ToolResult[]) => void;
  readonly getState: () => string | null;
  readonly drainPendingChunks: () => string[];
}

export interface RemoteToolCallRequest {
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly signal?: AbortSignal;
}

export interface RemoteTurnRunOptions {
  readonly onToolCall: (req: RemoteToolCallRequest) => Promise<readonly ContentPart[]>;
  /** Fires strictly right before the remote prompt enters transport (send fence). */
  readonly onSendEntered?: () => void;
  readonly signal?: AbortSignal;
}

export interface RemoteTurnResult {
  readonly stopReason: string;
  readonly text: string;
  readonly usage: TokenUsage;
}

export interface RemoteTurnSession {
  readonly runTurn: (prompt: PromptEnvelope, options: RemoteTurnRunOptions) => Promise<RemoteTurnResult>;
  readonly steer: (prompt: PromptEnvelope) => Promise<boolean>;
  readonly getState: () => string | null;
  /** False once closed, quarantined on unfenced cancel/timeout, or disconnected. */
  readonly isHealthy: () => boolean;
}

interface BaseAgentDriver {
  readonly kind: SessionBackendKind;
  readonly model: string;
  readonly maxImagesAllowed?: number;
  /** Optional protocol-specific check verifying persisted `backendState` can resume cleanly. */
  readonly isContinuationValid?: (state: string | null) => boolean;
  readonly compactLive: (params: DriverLiveCompactionParams) => Promise<DriverLiveCompactionResult>;
  readonly compactCold: (params: DriverColdCompactionParams) => Promise<{ readonly text: string; readonly usage: TokenUsage }>;
  /** Best-effort remote session teardown invoked when resetting/quarantining a continuation. */
  readonly terminateContinuation?: (state: string | null) => Promise<void>;
  readonly dispose: (options?: { readonly closeRemote?: boolean }) => Promise<void>;
}

/** Thin LLM driver: executes individual model steps while `Agent` owns the full turn state machine. */
export interface LlmStepDriver extends BaseAgentDriver {
  readonly mode: 'host_step';
  readonly openSession: (params: {
    readonly systemPrompt: string;
    readonly state: string | null;
    readonly initialChunks: readonly string[];
  }) => HostStepSession;
}

/** Thin ACP driver: hosts a reusable remote session while `Agent` owns tools, budgeting, steering, and durability. */
export interface AcpTurnDriver extends BaseAgentDriver {
  readonly mode: 'remote_turn';
  readonly acquireSession: (params: {
    readonly systemPrompt: string;
    readonly state: string | null;
    readonly tools: readonly ToolSchema[];
  }) => Promise<RemoteTurnSession>;
}

/** Thin protocol-only driver union keeping transport details outside `Agent` and control flow outside drivers. */
export type AgentDriver = LlmStepDriver | AcpTurnDriver;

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
