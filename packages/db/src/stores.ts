import type {
  AgentSessionRole,
  AgentSessionStore,
  CodemodeKvStore,
  CreateAgentSessionInput,
  CustomEmojiAsset,
  EventStore,
  GeneratedImageStore,
  MediaBlobLookup,
  MediaBlobPersister,
  MemoryStore,
  ProfileAvatar,
  ToolOutputStore,
  UpdateAgentSessionPatch,
} from '@cahciua/contracts';

import { createAgentSessionStore } from './agent-sessions';
import { loadAvatar } from './avatars';
import { queryChatDb } from './chat-db-query';
import { createChatWindowStore } from './chat-windows';
import type { ChatWindowStore } from './chat-windows';
import { inTransaction } from './client';
import type { DB } from './client';
import { createSqliteCodemodeStore } from './codemode-store';
import { loadCustomEmoji } from './custom-emojis';
import {
  loadChatProfileBeforeEventId,
  loadEventsFromId,
  loadLatestEventContent,
  loadLatestEventId,
  loadMessageLinkPreviews,
  loadMessageSnapshot,
  messageExists,
  persistEvent,
} from './events';
import { createGeneratedImageStore } from './generated-images';
import { loadMediaBlob, persistMediaBlob } from './media-blobs';
import { createMemoryStore } from './memories';
import { createProbeStore } from './probe-logs';
import type { ProbeStore } from './probe-logs';
import { createSubagentStore } from './subagents';
import type { CreateSubagentInput, SubagentStore, UpdateSubagentPatch } from './subagents';
import { readToolOutputSlice, saveToolOutput } from './tool-outputs';

/** Cohesive per-chat persistence facade sharing one SQLite `inTransaction` boundary. */
export interface ChatStores {
  readonly events: EventStore;
  readonly window: ChatWindowStore;
  readonly probe: ProbeStore;
  readonly subagents: SubagentStore;
  readonly toolOutputs: ToolOutputStore;
  readonly generatedImages: GeneratedImageStore;
  readonly memories: MemoryStore;
  readonly session: (role?: AgentSessionRole) => AgentSessionStore;
  readonly codemodeStore: (scopeKey: string) => CodemodeKvStore;
  readonly lookupAvatar: (photoId: string) => ProfileAvatar | null;
  readonly lookupCustomEmoji: (customEmojiId: string) => CustomEmojiAsset | null;
  readonly lookupMediaBlob: MediaBlobLookup;
  readonly persistMediaBlob: MediaBlobPersister;
  readonly inTransaction: <T>(fn: () => T) => T;
}

export const createEventStore = (db: DB, chatId: string): EventStore => ({
  loadEventsFromId: fromEventId => loadEventsFromId(db, chatId, fromEventId),
  loadLatestEventId: () => loadLatestEventId(db, chatId),
  querySql: (sql, options) => queryChatDb(db, chatId, sql, options),
  persistEvent: event => persistEvent(db, { ...event, chatId }),
  loadMessageSnapshot: (messageId, beforeEventId) => loadMessageSnapshot(db, chatId, messageId, beforeEventId),
  loadMessageAttachments: messageId => loadLatestEventContent(db, chatId, messageId)?.attachments,
  loadMessageLinkPreviews: (messageId, beforeEventId) => loadMessageLinkPreviews(db, chatId, messageId, beforeEventId),
  messageExists: messageId => messageExists(db, chatId, messageId),
  loadChatProfileBeforeEventId: beforeEventId => loadChatProfileBeforeEventId(db, chatId, beforeEventId),
});

export const createToolOutputStore = (db: DB, chatId: string): ToolOutputStore => ({
  save: (toolName, content) => saveToolOutput(db, chatId, toolName, content),
  readSlice: (id, offsetChars, limitChars, maxBytes) => readToolOutputSlice(db, chatId, id, offsetChars, limitChars, maxBytes),
});

export const createChatStores = (db: DB, chatId: string): ChatStores => ({
  events: createEventStore(db, chatId),
  window: createChatWindowStore(db, chatId),
  probe: createProbeStore(db, chatId),
  subagents: createSubagentStore(db, chatId),
  toolOutputs: createToolOutputStore(db, chatId),
  generatedImages: createGeneratedImageStore(db, chatId),
  memories: createMemoryStore(db, chatId),
  session: (role = 'primary') => createAgentSessionStore(db, chatId, role),
  codemodeStore: scopeKey => createSqliteCodemodeStore(db, chatId, scopeKey),
  lookupAvatar: photoId => loadAvatar(db, photoId),
  lookupCustomEmoji: customEmojiId => loadCustomEmoji(db, customEmojiId),
  lookupMediaBlob: hash => loadMediaBlob(db, hash),
  persistMediaBlob: data => persistMediaBlob(db, data),
  inTransaction: fn => inTransaction(db, fn),
});

export {
  createAgentSessionStore,
  createChatWindowStore,
  createMemoryStore,
  createProbeStore,
  createSqliteCodemodeStore,
  createSubagentStore,
};
export type {
  AgentSessionStore,
  ChatWindowStore,
  CreateAgentSessionInput,
  CreateSubagentInput,
  EventStore,
  GeneratedImageStore,
  MemoryStore,
  ProbeStore,
  SubagentStore,
  ToolOutputStore,
  UpdateAgentSessionPatch,
  UpdateSubagentPatch,
};
