import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

import type { CanonicalAttachment, CanonicalExternalReply, CanonicalForwardInfo, CanonicalUser, ContentNode, ServiceAction } from '../adaptation/types';
import type { RuntimeEventData } from '../runtime-event';
import type { Attachment, ExternalReplyInfo, ForwardInfo, MessageEntity, ReplyQuote } from '../telegram/message/types';

type AnyMsg = Record<string, any>;

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  firstName: text('first_name').notNull(),
  lastName: text('last_name'),
  username: text('username'),
  isBot: integer('is_bot', { mode: 'boolean' }).notNull(),
  isPremium: integer('is_premium', { mode: 'boolean' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
});

export const messages = sqliteTable('messages', {
  // Composite natural key: (chatId, messageId)
  chatId: text('chat_id').notNull(),
  messageId: integer('message_id').notNull(),

  senderId: text('sender_id').references(() => users.id),
  date: integer('date').notNull(),
  editDate: integer('edit_date'),
  text: text('text'),

  // Formatted text entities (bold, links, mentions, etc.) — stored as JSON
  entities: text('entities', { mode: 'json' }).$type<MessageEntity[]>(),

  // Reply & thread context
  replyToMessageId: integer('reply_to_message_id'),
  replyToTopId: integer('reply_to_top_id'),
  replyQuote: text('reply_quote', { mode: 'json' }).$type<ReplyQuote>(),
  externalReply: text('external_reply', { mode: 'json' }).$type<ExternalReplyInfo>(),

  // Forward info — stored as JSON since the shape varies
  // (forwarded from user vs channel vs hidden, etc.)
  forwardInfo: text('forward_info', { mode: 'json' }).$type<ForwardInfo>(),

  // Media group (multiple photos/videos sent as album)
  mediaGroupId: text('media_group_id'),

  // Sent via inline bot
  viaBotId: text('via_bot_id'),

  // Media attachments — JSON array
  attachments: text('attachments', { mode: 'json' }).$type<Attachment[]>(),

  deletedAt: integer('deleted_at', { mode: 'timestamp' }),

  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
}, table => [
  uniqueIndex('messages_chat_message_idx').on(table.chatId, table.messageId),
]);

export const events = sqliteTable('events', {
  id: integer('id').primaryKey({ autoIncrement: true }),

  chatId: text('chat_id').notNull(),
  type: text('type').notNull().$type<'message' | 'edit' | 'delete' | 'service' | 'runtime'>(),
  receivedAtMs: integer('received_at').notNull(),
  timestampSec: integer('timestamp').notNull(),
  utcOffsetMin: integer('utc_offset_min').notNull().default(480),

  // message/edit only (canonical string IDs)
  messageId: text('message_id'),
  senderId: text('sender_id'),
  // Denormalized plain text for SQL search — derived from content at persist time
  text: text('text'),

  // delete only (canonical string IDs)
  messageIds: text('message_ids', { mode: 'json' }).$type<string[]>(),

  // JSON fields
  sender: text('sender', { mode: 'json' }).$type<CanonicalUser>(),
  content: text('content', { mode: 'json' }).$type<ContentNode[]>(),
  attachments: text('attachments', { mode: 'json' }).$type<CanonicalAttachment[]>(),

  // message only (canonical string ID)
  replyToMessageId: text('reply_to_message_id'),
  replyQuoteContent: text('reply_quote_content', { mode: 'json' }).$type<ContentNode[]>(),
  externalReply: text('external_reply', { mode: 'json' }).$type<CanonicalExternalReply>(),
  forwardInfo: text('forward_info', { mode: 'json' }).$type<CanonicalForwardInfo>(),

  // Bot's own sent messages — marked at creation time, not derived from sender ID
  isSelfSent: integer('is_self_sent', { mode: 'boolean' }),

  // Service event action — JSON discriminated union
  serviceAction: text('service_action', { mode: 'json' }).$type<ServiceAction>(),

  // Runtime event data — JSON for runtime-originated events
  runtimeData: text('runtime_data', { mode: 'json' }).$type<RuntimeEventData>(),
}, table => [
  index('events_chat_id_idx').on(table.chatId),
]);

export const turnResponses = sqliteTable('turn_responses', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  chatId: text('chat_id').notNull(),
  requestedAt: integer('requested_at').notNull(),
  provider: text('provider').notNull(),
  data: text('data', { mode: 'json' }).notNull().$type<unknown[]>(),
  sessionMeta: text('session_meta', { mode: 'json' }),
  inputTokens: integer('input_tokens').notNull(),
  outputTokens: integer('output_tokens').notNull(),
  reasoningSignatureCompat: text('reasoning_signature_compat').default(''),
}, table => [
  index('turn_responses_chat_requested_idx').on(table.chatId, table.requestedAt),
]);

export const turnResponsesV2 = sqliteTable('turn_responses_v2', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  chatId: text('chat_id').notNull(),
  requestedAt: integer('requested_at').notNull(),
  entries: text('entries').notNull(),
  // inputTokens / outputTokens are TOTALS as billed — for Anthropic this means
  // we add cache_creation_input_tokens + cache_read_input_tokens to the API's
  // input_tokens (which only counts uncached input). cacheRead/cacheWriteTokens
  // are the cache-hit / cache-write components inside inputTokens.
  inputTokens: integer('input_tokens').notNull(),
  outputTokens: integer('output_tokens').notNull(),
  cacheReadTokens: integer('cache_read_tokens').notNull().default(0),
  cacheWriteTokens: integer('cache_write_tokens').notNull().default(0),
  modelName: text('model_name').notNull().default(''),
}, table => [
  index('turn_responses_v2_chat_requested_idx').on(table.chatId, table.requestedAt),
]);

export const probeResponsesV2 = sqliteTable('probe_responses_v2', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  chatId: text('chat_id').notNull(),
  requestedAt: integer('requested_at').notNull(),
  entries: text('entries').notNull(),
  inputTokens: integer('input_tokens').notNull(),
  outputTokens: integer('output_tokens').notNull(),
  cacheReadTokens: integer('cache_read_tokens').notNull().default(0),
  cacheWriteTokens: integer('cache_write_tokens').notNull().default(0),
  modelName: text('model_name').notNull().default(''),
  isActivated: integer('is_activated', { mode: 'boolean' }).notNull().default(false),
  createdAt: integer('created_at').notNull(),
}, table => [
  index('probe_responses_v2_chat_idx').on(table.chatId),
]);

export const compactions = sqliteTable('compactions', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  chatId: text('chat_id').notNull(),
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

export const probeResponses = sqliteTable('probe_responses', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  chatId: text('chat_id').notNull(),
  requestedAt: integer('requested_at').notNull(),
  provider: text('provider').notNull(),
  data: text('data', { mode: 'json' }).notNull().$type<AnyMsg[]>(),
  inputTokens: integer('input_tokens').notNull(),
  outputTokens: integer('output_tokens').notNull(),
  reasoningSignatureCompat: text('reasoning_signature_compat').default(''),
  isActivated: integer('is_activated', { mode: 'boolean' }).notNull().default(false),
  createdAt: integer('created_at').notNull(),
}, table => [
  index('probe_responses_chat_idx').on(table.chatId),
]);

export const imageAltTexts = sqliteTable('image_alt_texts', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  imageHash: text('image_hash').notNull(),
  altText: text('alt_text').notNull(),
  altTextTokens: integer('alt_text_tokens').notNull(),
  stickerSetName: text('sticker_set_name'),
  createdAt: integer('created_at').notNull(),
}, table => [
  uniqueIndex('image_alt_texts_hash_idx').on(table.imageHash),
]);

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

export const primarySessions = sqliteTable('primary_sessions', {
  chatId: text('chat_id').primaryKey(),
  generation: integer('generation').notNull().default(1),
  adapterKind: text('adapter_kind').notNull(),
  modelName: text('model_name').notNull().default(''),
  systemHash: text('system_hash').notNull().default(''),
  providerSessionId: text('provider_session_id'),
  compactionCursorMs: integer('compaction_cursor_ms'),
  lastFedEventId: integer('last_fed_event_id').notNull().default(0),
  lastFedEventMs: integer('last_fed_event_ms').notNull().default(0),
  needsSeed: integer('needs_seed', { mode: 'boolean' }).notNull().default(true),
  updatedAt: integer('updated_at').notNull(),
});

export const primarySessionEntries = sqliteTable('primary_session_entries', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  chatId: text('chat_id').notNull(),
  generation: integer('generation').notNull(),
  seq: integer('seq').notNull(),
  modelName: text('model_name').notNull().default(''),
  entry: text('entry').notNull(),
  createdAt: integer('created_at').notNull(),
}, table => [
  index('primary_session_entries_chat_gen_seq_idx').on(table.chatId, table.generation, table.seq),
]);
