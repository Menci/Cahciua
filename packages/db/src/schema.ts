import type { ChatEventPayload, ChatEventType } from '@cahciua/contracts';
import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  firstName: text('first_name').notNull(),
  lastName: text('last_name'),
  username: text('username'),
  isBot: integer('is_bot', { mode: 'boolean' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
});

/** Raw platform message archive for attachment downloads, existence checks, and offline gap recovery. */
export const messages = sqliteTable('messages', {
  chatId: text('chat_id').notNull(),
  messageId: text('message_id').notNull(),
  senderId: text('sender_id').references(() => users.id),
  date: integer('date').notNull(),
  editDate: integer('edit_date'),
  text: text('text'),
  replyToMessageId: text('reply_to_message_id'),
  attachments: text('attachments', { mode: 'json' }).$type<unknown[]>(),
  raw: text('raw', { mode: 'json' }).notNull().$type<unknown>(),
  deletedAt: integer('deleted_at', { mode: 'timestamp' }),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
}, table => [
  uniqueIndex('messages_chat_message_idx').on(table.chatId, table.messageId),
]);

export const events = sqliteTable('events', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  chatId: text('chat_id').notNull(),
  type: text('type').notNull().$type<ChatEventType>(),
  receivedAtMs: integer('received_at').notNull(),
  timestampSec: integer('timestamp').notNull(),
  utcOffsetMin: integer('utc_offset_min').notNull(),
  messageId: text('message_id'),
  senderId: text('sender_id'),
  isSelfSent: integer('is_self_sent', { mode: 'boolean' }).notNull().default(false),
  payload: text('payload', { mode: 'json' }).notNull().$type<ChatEventPayload>(),
}, table => [
  index('events_chat_received_id_idx').on(table.chatId, table.receivedAtMs, table.id),
  index('events_chat_message_idx').on(table.chatId, table.messageId),
]);

/** Every compaction or cross-adapter switch archives the previous row (`active = false`) and opens a fresh session row. */
export const agentSessions = sqliteTable('agent_sessions', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  chatId: text('chat_id').notNull(),
  role: text('role').notNull().default('primary'),
  adapterKind: text('adapter_kind').notNull(),
  modelName: text('model_name').notNull().default(''),
  systemHash: text('system_hash').notNull().default(''),
  providerSessionId: text('provider_session_id'),
  cursorMs: integer('cursor_ms').notNull().default(0),
  seedSummary: text('seed_summary'),
  lastFedEventId: integer('last_fed_event_id').notNull().default(0),
  lastInputTokens: integer('last_input_tokens').notNull().default(0),
  interrupted: integer('interrupted', { mode: 'boolean' }).notNull().default(false),
  needsSeed: integer('needs_seed', { mode: 'boolean' }).notNull().default(true),
  active: integer('active', { mode: 'boolean' }).notNull().default(true),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, table => [
  index('agent_sessions_chat_role_active_idx').on(table.chatId, table.role, table.active),
]);

/** Append-only native ConversationEntry ledger for Builtin LLM agent sessions. */
export const agentSessionEntries = sqliteTable('agent_session_entries', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  sessionId: integer('session_id').notNull().references(() => agentSessions.id, { onDelete: 'cascade' }),
  seq: integer('seq').notNull(),
  modelName: text('model_name').notNull().default(''),
  entry: text('entry').notNull(),
  createdAt: integer('created_at').notNull(),
}, table => [
  index('agent_session_entries_session_seq_idx').on(table.sessionId, table.seq),
]);

export const compactions = sqliteTable('compactions', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  chatId: text('chat_id').notNull(),
  fromSessionId: integer('from_session_id'),
  toSessionId: integer('to_session_id'),
  oldCursorMs: integer('old_cursor_ms').notNull(),
  newCursorMs: integer('new_cursor_ms').notNull(),
  summary: text('summary').notNull(),
  inputTokens: integer('input_tokens').notNull().default(0),
  outputTokens: integer('output_tokens').notNull().default(0),
  cacheReadTokens: integer('cache_read_tokens').notNull().default(0),
  cacheWriteTokens: integer('cache_write_tokens').notNull().default(0),
  createdAt: integer('created_at').notNull(),
}, table => [
  index('compactions_chat_id_idx').on(table.chatId),
]);

/** Probe decision log; distinct `fed_up_to_event_id` values supply KV-cache checkpoints. */
export const probeLogs = sqliteTable('probe_logs', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  chatId: text('chat_id').notNull(),
  requestedAtMs: integer('requested_at').notNull(),
  fedUpToEventId: integer('fed_up_to_event_id').notNull(),
  decision: text('decision').notNull().$type<'send_message' | 'any' | 'no_action' | 'invalid'>(),
  reason: text('reason'),
  modelName: text('model_name').notNull().default(''),
  inputTokens: integer('input_tokens').notNull().default(0),
  outputTokens: integer('output_tokens').notNull().default(0),
  cacheReadTokens: integer('cache_read_tokens').notNull().default(0),
  cacheWriteTokens: integer('cache_write_tokens').notNull().default(0),
  createdAt: integer('created_at').notNull(),
}, table => [
  index('probe_logs_chat_id_idx').on(table.chatId),
]);

/** Cross-chat media-to-text cache keyed by SHA-256 content hash or `emojiCacheKey`. */
export const mediaDescriptions = sqliteTable('media_descriptions', {
  hash: text('hash').primaryKey(),
  altText: text('alt_text').notNull(),
  stickerSetName: text('sticker_set_name'),
  createdAt: integer('created_at').notNull(),
});

export const backgroundTasks = sqliteTable('background_tasks', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  sessionId: text('session_id').notNull(),
  typeName: text('type_name').notNull(),
  intention: text('intention'),
  timeoutMs: integer('timeout_ms').notNull(),
  completed: integer('completed', { mode: 'boolean' }).notNull().default(false),
  params: text('params', { mode: 'json' }).notNull().$type<unknown>(),
  checkpoint: text('checkpoint', { mode: 'json' }).$type<unknown>(),
  startedMs: integer('started_ms').notNull(),
  lastUpdatedMs: integer('last_updated_ms').notNull(),
  finalSummary: text('final_summary'),
  fullOutputPath: text('full_output_path'),
}, table => [
  index('background_tasks_session_idx').on(table.sessionId),
  index('background_tasks_completed_idx').on(table.completed),
]);
