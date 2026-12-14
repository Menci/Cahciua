import type { ContextPiece, ContextSegment } from './context';

export type AgentActivationAction = 'send_message' | 'any';

export interface AgentSessionRecord {
  id: number;
  chatId: string;
  role: string;
  adapterKind: string;
  modelName: string;
  systemHash: string;
  providerSessionId: string | null;
  cursorMs: number;
  seedSummary: string | null;
  lastFedEventId: number;
  lastInputTokens: number;
  activeImageCount: number;
  interrupted: boolean;
  activationAction: AgentActivationAction | null;
  needsSeed: boolean;
  active: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface AgentTurnDelta {
  pieces: ContextPiece[];
  lastFedEventId: number;
  hasExternalContent: boolean;
}

export interface AgentSeedContext {
  summary?: string;
  segments: ContextSegment[];
  lastFedEventId: number;
  cursorMs: number;
}

export interface ToolCallEventRecord {
  requestedAtMs: number;
  callId: string;
  name: string;
  args: string;
  result?: string;
}

export interface AgentTurnHooks {
  onToolStart?: (toolName: string) => void;
  onSendMessageCompleted?: (stillWorking: boolean) => void;
  checkInterrupt?: () => boolean;
  onToolCall?: (record: ToolCallEventRecord) => void;
  onProcessedEventId: (eventId: number) => void;
}

export interface AgentTurnRequest<TTool = unknown> {
  systemPrompt: string;
  tools: TTool[];
  getDelta: () => Promise<AgentTurnDelta>;
  envelopeText: string;
  cursorMs: number;
  activationAction?: AgentActivationAction;
  getSeedContext: () => Promise<AgentSeedContext>;
  hooks: AgentTurnHooks;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface AgentLiveContext<TTool = unknown> {
  systemPrompt: string;
  tools: readonly TTool[];
}

export interface AgentCompactionFallbackContext {
  /** Whether the backend holds a local transcript it can serialize into the fallback request. */
  hasTranscript: boolean;
}

export interface AgentCompactionRequest<TTool = unknown> {
  /** Compaction instruction appended to the live session to preserve its KV-cache prefix. */
  prompt: string;
  /** System prompt for the tool-less fallback and cold-start compaction path. */
  fallbackSystem: string;
  /** User instruction for fallback compaction; defaults to `prompt`. */
  fallbackPrompt?: string;
  /**
   * Lazy provider for the live session's `systemPrompt` and `tools` so live
   * compaction preserves the exact KV-cache prefix even after a restart before
   * `runTurn` has run; falls back to the last `runTurn` context when omitted.
   */
  getLiveContext?: () => Promise<AgentLiveContext<TTool>> | AgentLiveContext<TTool>;
  /**
   * Lazy builder for fallback compaction input pieces; invoked only when
   * fallback compaction runs.
   */
  getFallbackPieces?: (
    ctx: AgentCompactionFallbackContext,
  ) => Promise<readonly ContextPiece[] | null> | readonly ContextPiece[] | null;
  /**
   * Appends the backend's serialized session transcript (when available) after
   * `getFallbackPieces` during fallback compaction; when omitted or false, the
   * transcript is included only when `getFallbackPieces` returns no pieces.
   */
  includeTranscriptInFallback?: boolean;
}

export interface AgentCompactionResult {
  summary: string;
  usage: TokenUsage;
  usedFallback: boolean;
}

export interface AgentDisposeOptions {
  /** Also close any persisted remote provider session on terminal teardown; defaults to keeping it resumable. */
  closeRemote?: boolean;
}

/**
 * Stateful agent session contract; each `reset` or adapter switch archives
 * the active record and opens a fresh one.
 */
export interface AgentSession<TTool = unknown> {
  readonly adapterKind: string;
  readonly modelDisplayName: string;
  hasActiveSession: () => boolean;
  getLastFedEventId: () => number;
  getActiveImageCount: () => number;
  runTurn: (request: AgentTurnRequest<TTool>) => Promise<void>;
  compact: (request: AgentCompactionRequest<TTool>) => Promise<AgentCompactionResult>;
  notifyNewEvents?: () => void;
  reset: (next: { cursorMs: number; summary?: string }) => Promise<AgentSessionRecord>;
  dispose: (options?: AgentDisposeOptions) => Promise<void>;
}

export interface ProbeLogRecord {
  chatId: string;
  requestedAtMs: number;
  fedUpToEventId: number;
  decision: 'send_message' | 'any' | 'no_action' | 'invalid';
  reason?: string;
  modelName: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  createdAt: number;
}

export interface CompactionMeta {
  fromSessionId?: number;
  toSessionId?: number;
  oldCursorMs: number;
  newCursorMs: number;
  summary: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  createdAt: number;
}
