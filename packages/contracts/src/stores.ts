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

export interface SaveGeneratedImageInput {
  readonly model: string;
  readonly mimeType: string;
  readonly width: number;
  readonly height: number;
  readonly hasAlpha: boolean;
  readonly data: Buffer;
}

export interface StoredGeneratedImage {
  readonly id: number;
  readonly model: string;
  readonly mimeType: string;
  readonly width: number;
  readonly height: number;
  readonly hasAlpha: boolean;
  readonly data: Buffer;
  readonly byteLength: number;
  readonly createdAt: number;
}

/** Chat-scoped durable store for lossless generated images addressed via `generated:<id>` FileRefs. */
export interface GeneratedImageStore {
  readonly save: (input: SaveGeneratedImageInput) => { readonly id: number; readonly byteLength: number };
  readonly load: (id: number) => StoredGeneratedImage | null;
}

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | { readonly [key: string]: JsonValue } | readonly JsonValue[];

/** Point-in-time isolated read view opened for one codemode cell. */
export interface CodemodeKvSnapshot {
  readonly get: (key: string) => JsonValue | undefined;
  readonly close: () => void;
}

/** Durable per-scope JSON key-value store backing codemode `store()`/`load()` across compactions and restarts. */
export interface CodemodeKvStore {
  readonly openSnapshot: () => CodemodeKvSnapshot;
  readonly commit: (writes: ReadonlyMap<string, JsonValue>, accessedKeys?: ReadonlySet<string>) => void;
  readonly clear: () => void;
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

export type ChatDbQueryValue = string | number | null;

export interface ChatDbQueryOptions {
  /** User IDs excluded from `messages` and blocked-sender `events` rows. */
  readonly blockedUserIds?: ReadonlySet<string>;
  /** Maximum rows returned (clamped internally to a hard cap). */
  readonly maxRows?: number;
  /** Execution timeout in milliseconds before terminating the query worker. */
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface ChatDbQueryResult {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly ChatDbQueryValue[])[];
  readonly truncated: boolean;
  readonly durationMs: number;
}

export type ChatDbQueryErrorKind = 'invalid_sql' | 'unauthorized' | 'timeout';

/** Typed error for user-facing SQL query rejections (syntax, authorization, timeout). */
export class ChatDbQueryError extends Error {
  readonly kind: ChatDbQueryErrorKind;

  constructor(kind: ChatDbQueryErrorKind, message: string) {
    super(message);
    this.name = 'ChatDbQueryError';
    this.kind = kind;
  }
}

export interface EventStore {
  /** Loads all events in `[fromEventId, ∞)` ordered strictly by `events.id`. */
  loadEventsFromId: (fromEventId?: number) => StoredChatEvent[];
  loadLatestEventId: () => number;
  /** Runs an isolated, chat-scoped read-only SQLite SELECT query over projected `messages` and `events` views. */
  querySql: (sql: string, options?: ChatDbQueryOptions) => Promise<ChatDbQueryResult>;
  persistEvent: (event: Omit<ChatEvent, 'chatId'>) => { id: number; deduplicatedEcho: boolean };
  loadMessageSnapshot: (messageId: string, beforeEventId?: number) => MessageSnapshot | undefined;
  loadMessageAttachments: (messageId: string) => ChatAttachment[] | undefined;
  loadMessageLinkPreviews: (messageId: string, beforeEventId?: number) => ChatLinkPreview[] | undefined;
  messageExists: (messageId: string) => boolean;
  loadChatProfileBeforeEventId: (beforeEventId: number) => ChatProfile | undefined;
}
