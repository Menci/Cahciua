import type { ContextPiece, ContextSegment } from './context';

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
  interrupted: boolean;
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
  onToolStart: (toolName: string) => void;
  onSendMessageCompleted: (stillWorking: boolean) => void;
  checkInterrupt?: () => boolean;
  onToolCall: (record: ToolCallEventRecord) => void;
  onProcessedEventId: (eventId: number) => void;
}

export interface AgentTurnRequest<TTool = unknown> {
  systemPrompt: string;
  tools: TTool[];
  getDelta: () => Promise<AgentTurnDelta>;
  envelopeText: string;
  cursorMs: number;
  getSeedContext: () => Promise<AgentSeedContext>;
  hooks: AgentTurnHooks;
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
  notifyNewEvents?: () => void;
  reset: (next: { cursorMs: number; summary?: string }) => Promise<AgentSessionRecord>;
  dispose: () => Promise<void>;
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
