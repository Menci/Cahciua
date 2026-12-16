import type {
  ChatAttachment,
  ChatEvent,
  ChatLinkPreview,
  ChatProfile,
  MessageSnapshot,
  StoredChatEvent,
} from './events';
import type {
  AgentSessionRecord,
  AgentSessionTurnState,
  AgentStepLogInput,
  SessionBackendKind,
} from './records';

export interface CreateAgentSessionInput {
  backendKind: SessionBackendKind;
  modelName: string;
  systemHash: string;
  backendState?: string | null;
  lastFedCursor?: number;
  lastInputTokens?: number;
  activeImageCount?: number;
  stepCount?: number;
  turnState?: AgentSessionTurnState;
}

/** Mutable runtime fields only; changing `backendKind`/`modelName`/`systemHash` always replaces the row. */
export interface UpdateAgentSessionPatch {
  backendState?: string | null;
  lastFedCursor?: number;
  lastInputTokens?: number;
  activeImageCount?: number;
  stepCount?: number;
  turnState?: AgentSessionTurnState;
}

export interface AgentSessionStore {
  load: () => AgentSessionRecord | null;
  /** Atomically deletes any prior row for `(chatId, role)` (cascading old chunks) and inserts a fresh row. */
  replace: (input: CreateAgentSessionInput) => AgentSessionRecord;
  /** Deletes the live row for `(chatId, role)`, cascading any persisted stateless replay chunks. */
  clear: () => void;
  update: (sessionId: number, patch: UpdateAgentSessionPatch) => void;
  loadChunks: (sessionId: number) => string[];
  appendChunks: (sessionId: number, chunks: readonly string[]) => void;
  /** Appends an immutable step/turn audit row that survives session resets, compactions, and model switches. */
  recordStep: (input: AgentStepLogInput) => void;
  inTransaction: <T>(fn: () => T) => T;
}

export interface SavedToolOutput {
  id: number;
  byteLength: number;
  totalLines: number;
}

export interface ToolOutputSlice {
  id: number;
  toolName: string;
  content: string;
  totalChars: number;
  byteLength: number;
  offset: number;
  nextOffset: number;
  hasMore: boolean;
}

export interface ToolOutputStore {
  save: (toolName: string, content: string) => SavedToolOutput;
  readSlice: (id: number, offsetChars: number, limitChars: number, maxBytes?: number) => ToolOutputSlice | null;
}

export interface MemoryLimits {
  readonly maxUserChars: number;
  readonly maxChatChars: number;
}

export const DEFAULT_MEMORY_LIMITS: MemoryLimits = {
  maxUserChars: 2_000,
  maxChatChars: 8_000,
};

/** Durable plain-text memory store backed by append-only revision snapshots for causal KV-cache stability. */
export interface MemoryStore {
  readonly readUser: (userId: string) => string;
  readonly saveUser: (userId: string, content: string) => { readonly revisionId: number; readonly changed: boolean };
  readonly lookupUserRevision: (revisionId: number) => string | null;
  readonly readChat: () => string;
  readonly saveChat: (content: string) => { readonly revisionId: number; readonly changed: boolean };
  readonly loadChatBeforeEventId: (beforeEventId: number) => string | undefined;
}

export interface EventStore {
  /** Loads all events in `[fromEventId, ∞)` ordered strictly by `events.id`. */
  loadEventsFromId: (fromEventId?: number) => StoredChatEvent[];
  loadLatestEventId: () => number;
  /** Returns up to `limit` chronological message IDs strictly older than `beforeMessageId` (or `null` when `beforeMessageId` is not found). */
  loadMessageIdsBefore: (beforeMessageId?: string, limit?: number) => string[] | null;
  loadEventsByMessageIds: (messageIds: string[]) => StoredChatEvent[];
  persistEvent: (event: Omit<ChatEvent, 'chatId'>) => { id: number; deduplicatedEcho: boolean };
  loadMessageSnapshot: (messageId: string, beforeEventId?: number) => MessageSnapshot | undefined;
  loadMessageAttachments: (messageId: string) => ChatAttachment[] | undefined;
  loadMessageLinkPreviews: (messageId: string, beforeEventId?: number) => ChatLinkPreview[] | undefined;
  messageExists: (messageId: string) => boolean;
  loadChatProfileBeforeEventId: (beforeEventId: number) => ChatProfile | undefined;
}
