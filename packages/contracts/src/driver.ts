import type {
  ContentPart,
  PromptEnvelope,
  TokenUsage,
  ToolCall,
  ToolSchema,
} from './content';
import type { SessionBackendKind } from './records';

export interface DriverLiveCompactionParams {
  readonly systemPrompt: string;
  readonly prompt: string;
  readonly state: string | null;
  /** Lazily loads persisted protocol chunks for replay-based drivers; remote drivers skip reading SQLite. */
  readonly loadChunks: () => readonly string[];
  readonly toolSchemas: readonly ToolSchema[];
  /** Fires strictly right before a non-idempotent remote compaction prompt enters transport (send fence). */
  readonly onSendEntered?: () => void;
  readonly signal?: AbortSignal;
}

export type DriverLiveCompactionResult =
  | { readonly ok: true; readonly summary: string; readonly usage: TokenUsage }
  | { readonly ok: false; readonly reason: string };

/** Shared live-compaction output validator ensuring identical empty/tool-refusal semantics across LLM and ACP drivers. */
export const evaluateLiveCompactionOutput = (params: {
  readonly text: string;
  readonly usage: TokenUsage;
  readonly rejectedTools?: readonly string[];
}): DriverLiveCompactionResult => {
  const rejected = params.rejectedTools ?? [];
  const summary = params.text.trim();
  if (rejected.length === 0 && summary.length > 0)
    return { ok: true, summary, usage: params.usage };
  return {
    ok: false,
    reason: rejected.length > 0
      ? `attempted ${rejected.length} tool call(s) (${rejected.join(', ')})`
      : 'returned empty text',
  };
};

export interface DriverColdCompactionParams {
  readonly systemPrompt: string;
  readonly prompt: PromptEnvelope;
  readonly signal?: AbortSignal;
}

export interface HostStepResult {
  readonly text: string;
  readonly reasoning?: string;
  readonly toolCalls: readonly ToolCall[];
  readonly usage: TokenUsage;
}

export interface HostToolResult {
  readonly callId: string;
  readonly content: readonly ContentPart[];
}

export interface HostToolNotification {
  /** Originating tool call ID (e.g. `exec`'s `call_id`). */
  readonly callId: string;
  /** Originating tool name (e.g. `'exec'`). */
  readonly toolName: string;
  /** Optional originating execution cell identifier (e.g. `'1'`). */
  readonly cellId?: string;
  /** Notification body text (already output-budgeted). */
  readonly text: string;
}

export const formatToolNotification = (notification: HostToolNotification): string => {
  const header = notification.cellId !== undefined
    ? `[${notification.toolName} notification (cell ${notification.cellId})]`
    : `[${notification.toolName} notification]`;
  return `${header}\n${notification.text}`;
};

export interface HostStepSession {
  readonly step: (params: {
    readonly userPrompt?: PromptEnvelope;
    readonly tools: readonly ToolSchema[];
    readonly signal?: AbortSignal;
  }) => Promise<HostStepResult>;
  readonly recordToolResults: (results: readonly HostToolResult[]) => Promise<void>;
  /** Injects mid-turn tool notifications (e.g. Codex `exec` `notify(...)`) into the active conversation. */
  readonly recordToolNotifications: (notifications: readonly HostToolNotification[]) => Promise<void>;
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
  readonly text: string;
  readonly reasoning?: string;
  readonly usage: TokenUsage;
}

export interface RemoteSteerOptions {
  /** Invoked asynchronously if the remote transport rejects a dispatched mid-turn steer RPC. */
  readonly onRejected?: (error: unknown) => void;
}

export interface RemoteTurnSession {
  readonly runTurn: (prompt: PromptEnvelope, options: RemoteTurnRunOptions) => Promise<RemoteTurnResult>;
  readonly steer: (prompt: PromptEnvelope, options?: RemoteSteerOptions) => Promise<boolean>;
  readonly getState: () => string | null;
  /** False once closed, quarantined on unfenced cancel/timeout, or disconnected. */
  readonly isHealthy: () => boolean;
}

interface BaseAgentDriver {
  readonly kind: SessionBackendKind;
  readonly model: string;
  readonly maxImagesAllowed?: number;
  readonly compactLive: (params: DriverLiveCompactionParams) => Promise<DriverLiveCompactionResult>;
  readonly compactCold: (params: DriverColdCompactionParams) => Promise<{ readonly text: string; readonly usage: TokenUsage }>;
  /** Best-effort remote session teardown invoked when resetting/quarantining a continuation. */
  readonly terminateContinuation?: (state: string | null) => Promise<void>;
  /** Releases local driver resources without closing persisted remote continuations. */
  readonly dispose: () => Promise<void>;
}

/** Thin LLM driver: executes individual model steps while `@cahciua/agent` owns the turn state machine. */
export interface LlmStepDriver extends BaseAgentDriver {
  readonly mode: 'host_step';
  readonly openSession: (params: {
    readonly systemPrompt: string;
    readonly state: string | null;
    readonly initialChunks: readonly string[];
  }) => HostStepSession;
}

/** Thin ACP driver: hosts a reusable remote session while `@cahciua/agent` owns tools, budgeting, steering, and durability. */
export interface AcpTurnDriver extends BaseAgentDriver {
  readonly mode: 'remote_turn';
  readonly acquireSession: (params: {
    readonly systemPrompt: string;
    readonly state: string | null;
    readonly tools: readonly ToolSchema[];
  }) => Promise<RemoteTurnSession>;
}

/** Protocol-only driver union keeping transport SDKs outside `@cahciua/agent` and control flow outside drivers. */
export type AgentDriver = LlmStepDriver | AcpTurnDriver;
