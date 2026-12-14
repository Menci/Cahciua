import type {
  AgentActivationAction,
  ChatEventPayload,
  ChatEventType,
  SubagentConfigSnapshot,
  SubagentInboxMessageType,
  SubagentStatus,
} from '@cahciua/contracts';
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
  index('events_chat_id_idx').on(table.chatId, table.id),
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
  activeImageCount: integer('active_image_count').notNull().default(0),
  interrupted: integer('interrupted', { mode: 'boolean' }).notNull().default(false),
  activationAction: text('activation_action').$type<AgentActivationAction>(),
  needsSeed: integer('needs_seed', { mode: 'boolean' }).notNull().default(true),
  active: integer('active', { mode: 'boolean' }).notNull().default(true),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, table => [
  index('agent_sessions_chat_role_active_idx').on(table.chatId, table.role, table.active),
]);

/** Append-only provider-native JSON entry ledger for LLM agent sessions. */
export const agentSessionEntries = sqliteTable('agent_session_entries', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  sessionId: integer('session_id').notNull().references(() => agentSessions.id, { onDelete: 'cascade' }),
  seq: integer('seq').notNull(),
  modelName: text('model_name').notNull().default(''),
  entry: text('entry', { mode: 'json' }).notNull().$type<Record<string, unknown>>(),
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

/** Immutable cross-chat avatar cache keyed by platform `photoId` (shared by users and chats). */
export const avatars = sqliteTable('avatars', {
  photoId: text('photo_id').primaryKey(),
  thumbnailWebp: text('thumbnail_webp').notNull(),
  width: integer('width').notNull(),
  height: integer('height').notNull(),
  createdAt: integer('created_at').notNull(),
});

export const subagents = sqliteTable('subagents', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  chatId: text('chat_id').notNull(),
  subagentId: text('subagent_id').notNull(),
  status: text('status').notNull().$type<SubagentStatus>(),
  preset: text('preset'),
  backend: text('backend').notNull(),
  configSnapshot: text('config_snapshot', { mode: 'json' }).notNull().$type<SubagentConfigSnapshot>(),
  task: text('task').notNull(),
  context: text('context'),
  expectedOutput: text('expected_output'),
  errorMessage: text('error_message'),
  compactedUpToMessageId: integer('compacted_up_to_message_id'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  finalizedAt: integer('finalized_at'),
}, table => [
  uniqueIndex('subagents_chat_subagent_id_idx').on(table.chatId, table.subagentId),
  index('subagents_chat_status_idx').on(table.chatId, table.status),
]);

/** Durable main -> subagent inbox queue; subagent -> main reports live in `events` as `agent_message`. */
export const subagentMessages = sqliteTable('subagent_messages', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  chatId: text('chat_id').notNull(),
  subagentId: text('subagent_id').notNull(),
  messageType: text('message_type').notNull().$type<SubagentInboxMessageType>(),
  content: text('content').notNull(),
  createdAt: integer('created_at').notNull(),
  deliveredAt: integer('delivered_at'),
}, table => [
  index('subagent_messages_chat_subagent_id_idx').on(table.chatId, table.subagentId, table.id),
  index('subagent_messages_chat_subagent_delivered_idx').on(table.chatId, table.subagentId, table.deliveredAt),
]);

/** Full text of truncated tool outputs stored per chat for paginated `read_tool_output` access. */
export const toolOutputs = sqliteTable('tool_outputs', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  chatId: text('chat_id').notNull(),
  toolName: text('tool_name').notNull(),
  content: text('content').notNull(),
  byteLength: integer('byte_length').notNull(),
  createdAt: integer('created_at').notNull(),
}, table => [
  index('tool_outputs_chat_id_idx').on(table.chatId, table.id),
]);

export const chatSettings = sqliteTable('chat_settings', {
  chatId: text('chat_id').primaryKey(),
  offline: integer('offline', { mode: 'boolean' }).notNull().default(false),
  lastProcessedEventId: integer('last_processed_event_id').notNull().default(0),
  updatedAt: integer('updated_at').notNull(),
});
