import type {
  AgentSessionRole,
  AgentSessionTurnState,
  ChatEventPayload,
  ChatEventType,
  ProbeDecisionKind,
  SessionBackendKind,
  StickerPackSticker,
  SubagentConfigSnapshot,
  SubagentEventPayload,
  SubagentStatus,
  ToolCall,
  WindowStickerPacksSnapshot,
} from '@cahciua/contracts';
import { index, integer, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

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

/** Append-only chat timeline ordered strictly by monotonic `events.id`. */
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
  index('events_chat_id_idx').on(table.chatId, table.id),
  index('events_chat_type_id_idx').on(table.chatId, table.type, table.id),
  index('events_chat_message_idx').on(table.chatId, table.messageId),
]);

/** Sole durable owner of each chat's active window epoch, compaction frontier, completion watermark, and offline flag. */
export const chatWindows = sqliteTable('chat_windows', {
  chatId: text('chat_id').primaryKey(),
  windowEpochId: integer('window_epoch_id').notNull().default(1),
  cursorEventId: integer('cursor_event_id').notNull().default(0),
  summary: text('summary'),
  lastProcessedEventId: integer('last_processed_event_id').notNull().default(0),
  stickerPacksSnapshot: text('sticker_packs_snapshot', { mode: 'json' }).$type<WindowStickerPacksSnapshot>(),
  offline: integer('offline', { mode: 'boolean' }).notNull().default(false),
  updatedAt: integer('updated_at').notNull(),
});

/**
 * Single live session generation per `(chat_id, role)`. Absence of a row means
 * the next turn seeds fresh; deleting the row cascades `agent_session_chunks`.
 */
export const agentSessions = sqliteTable('agent_sessions', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  chatId: text('chat_id').notNull(),
  role: text('role').notNull().default('primary').$type<AgentSessionRole>(),
  backendKind: text('backend_kind').notNull().$type<SessionBackendKind>(),
  modelName: text('model_name').notNull().default(''),
  systemHash: text('system_hash').notNull().default(''),
  backendState: text('backend_state'),
  lastFedCursor: integer('last_fed_cursor').notNull().default(0),
  lastInputTokens: integer('last_input_tokens').notNull().default(0),
  activeImageCount: integer('active_image_count').notNull().default(0),
  stepCount: integer('step_count').notNull().default(0),
  turnState: text('turn_state', { mode: 'json' }).notNull().$type<AgentSessionTurnState>(),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, table => [
  uniqueIndex('agent_sessions_chat_role_idx').on(table.chatId, table.role),
]);

/** Private append-only cache chunks for stateless replay LLM drivers ordered by autoincrement `id`. */
export const agentSessionChunks = sqliteTable('agent_session_chunks', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  sessionId: integer('session_id').notNull().references(() => agentSessions.id, { onDelete: 'cascade' }),
  payload: text('payload').notNull(),
  createdAt: integer('created_at').notNull(),
}, table => [
  index('agent_session_chunks_session_id_idx').on(table.sessionId, table.id),
]);

/** Append-only durable audit log of every agent model invocation (LLM step or ACP remote turn). */
export const agentSteps = sqliteTable('agent_steps', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  chatId: text('chat_id').notNull(),
  role: text('role').notNull().default('primary').$type<AgentSessionRole>(),
  backendKind: text('backend_kind').notNull().default(''),
  modelName: text('model_name').notNull().default(''),
  requestedAtMs: integer('requested_at').notNull(),
  durationMs: integer('duration_ms').notNull().default(0),
  fedUpToCursor: integer('fed_up_to_cursor').notNull().default(0),
  text: text('text').notNull().default(''),
  reasoning: text('reasoning'),
  toolCalls: text('tool_calls', { mode: 'json' }).notNull().$type<ToolCall[]>(),
  inputTokens: integer('input_tokens').notNull().default(0),
  outputTokens: integer('output_tokens').notNull().default(0),
  cacheReadTokens: integer('cache_read_tokens').notNull().default(0),
  cacheWriteTokens: integer('cache_write_tokens').notNull().default(0),
  createdAt: integer('created_at').notNull(),
}, table => [
  index('agent_steps_chat_role_requested_idx').on(table.chatId, table.role, table.requestedAtMs),
  index('agent_steps_model_requested_idx').on(table.modelName, table.requestedAtMs),
]);

/** Audit log of real chat window compactions (written atomically by `ChatWindowStore.advanceWindow`). */
export const compactions = sqliteTable('compactions', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  chatId: text('chat_id').notNull(),
  windowEpochId: integer('window_epoch_id').notNull().default(1),
  oldCursorEventId: integer('old_cursor_event_id').notNull(),
  newCursorEventId: integer('new_cursor_event_id').notNull(),
  summary: text('summary').notNull(),
  modelName: text('model_name').notNull().default(''),
  inputTokens: integer('input_tokens').notNull().default(0),
  outputTokens: integer('output_tokens').notNull().default(0),
  cacheReadTokens: integer('cache_read_tokens').notNull().default(0),
  cacheWriteTokens: integer('cache_write_tokens').notNull().default(0),
  createdAt: integer('created_at').notNull(),
}, table => [
  index('compactions_chat_id_idx').on(table.chatId),
]);

/** Stateless Probe decision log keyed by integer `window_epoch_id` for deterministic KV-cache checkpoints. */
export const probeLogs = sqliteTable('probe_logs', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  chatId: text('chat_id').notNull(),
  windowEpochId: integer('window_epoch_id').notNull().default(1),
  requestedAtMs: integer('requested_at').notNull(),
  fedUpToEventId: integer('fed_up_to_event_id').notNull(),
  decision: text('decision').notNull().$type<ProbeDecisionKind>(),
  reason: text('reason'),
  modelName: text('model_name').notNull().default(''),
  inputTokens: integer('input_tokens').notNull().default(0),
  outputTokens: integer('output_tokens').notNull().default(0),
  cacheReadTokens: integer('cache_read_tokens').notNull().default(0),
  cacheWriteTokens: integer('cache_write_tokens').notNull().default(0),
  createdAt: integer('created_at').notNull(),
}, table => [
  index('probe_logs_chat_epoch_idx').on(table.chatId, table.windowEpochId),
]);

/** Cross-chat image-to-text cache keyed by SHA-256 of image bytes + detail + intrinsic metadata. */
export const mediaDescriptions = sqliteTable('media_descriptions', {
  hash: text('hash').primaryKey(),
  altText: text('alt_text').notNull(),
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

/** Cross-chat custom emoji thumbnail / frame-strip cache (symmetric with `avatars`). */
export const customEmojis = sqliteTable('custom_emojis', {
  customEmojiId: text('custom_emoji_id').primaryKey(),
  status: text('status').notNull().$type<'ready' | 'error'>(),
  thumbnailWebp: text('thumbnail_webp'),
  width: integer('width'),
  height: integer('height'),
  pack: text('pack'),
  packId: text('pack_id'),
  durationSec: real('duration_sec'),
  frameTimestamps: text('frame_timestamps', { mode: 'json' }).$type<number[]>(),
  error: text('error'),
  createdAt: integer('created_at').notNull(),
});

export const subagents = sqliteTable('subagents', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  chatId: text('chat_id').notNull(),
  subagentId: text('subagent_id').notNull(),
  status: text('status').notNull().$type<SubagentStatus>(),
  preset: text('preset'),
  configSnapshot: text('config_snapshot', { mode: 'json' }).notNull().$type<SubagentConfigSnapshot>(),
  task: text('task').notNull(),
  context: text('context'),
  expectedOutput: text('expected_output'),
  windowSummary: text('window_summary'),
  errorMessage: text('error_message'),
  cursorEventId: integer('cursor_event_id').notNull().default(0),
  lastProcessedEventId: integer('last_processed_event_id').notNull().default(0),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  finalizedAt: integer('finalized_at'),
}, table => [
  uniqueIndex('subagents_chat_subagent_id_idx').on(table.chatId, table.subagentId),
  index('subagents_chat_status_idx').on(table.chatId, table.status),
]);

/** Append-only, backend-independent timeline for each subagent ordered by `subagent_events.id`. */
export const subagentEvents = sqliteTable('subagent_events', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  chatId: text('chat_id').notNull(),
  subagentId: text('subagent_id').notNull(),
  payload: text('payload', { mode: 'json' }).notNull().$type<SubagentEventPayload>(),
  createdAt: integer('created_at').notNull(),
}, table => [
  index('subagent_events_chat_subagent_id_idx').on(table.chatId, table.subagentId, table.id),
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

/** Immutable cross-chat user memory revisions referenced by `ChatUser.memoryRevisionId` for causal replay stability. */
export const userMemoryRevisions = sqliteTable('user_memory_revisions', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: text('user_id').notNull(),
  content: text('content').notNull(),
  createdAt: integer('created_at').notNull(),
}, table => [
  index('user_memory_revisions_user_id_idx').on(table.userId, table.id),
]);

/** Immutable per-chat memory revisions ordered by effective event frontier so in-window edits never mutate prior `<chat-profile>` prefixes. */
export const chatMemoryRevisions = sqliteTable('chat_memory_revisions', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  chatId: text('chat_id').notNull(),
  afterEventId: integer('after_event_id').notNull(),
  content: text('content').notNull(),
  createdAt: integer('created_at').notNull(),
}, table => [
  index('chat_memory_revisions_chat_event_idx').on(table.chatId, table.afterEventId, table.id),
]);

/** Synced sticker pack catalog (favorites, group sticker packs, and viewed packs) keyed by Telegram short name. */
export const stickerPacks = sqliteTable('sticker_packs', {
  packId: text('pack_id').primaryKey(),
  title: text('title').notNull(),
  remoteHash: integer('remote_hash').notNull(),
  thumbVersion: integer('thumb_version'),
  stickers: text('stickers', { mode: 'json' }).notNull().$type<StickerPackSticker[]>(),
  animatedCount: integer('animated_count').notNull().default(0),
  pageCount: integer('page_count').notNull().default(1),
  summary: text('summary').notNull(),
  favorite: integer('favorite', { mode: 'boolean' }).notNull().default(false),
  favoritedAt: integer('favorited_at'),
  lastUsedAt: integer('last_used_at'),
  syncedAt: integer('synced_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, table => [
  index('sticker_packs_favorite_recency_idx').on(table.favorite, table.lastUsedAt),
]);

export const stickerPackSheets = sqliteTable('sticker_pack_sheets', {
  packId: text('pack_id').notNull().references(() => stickerPacks.packId, { onDelete: 'cascade' }),
  page: integer('page').notNull(),
  width: integer('width').notNull(),
  height: integer('height').notNull(),
  stickerNumbers: text('sticker_numbers', { mode: 'json' }).notNull().$type<number[]>(),
  imageWebp: text('image_webp').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, table => [
  uniqueIndex('sticker_pack_sheets_pack_page_idx').on(table.packId, table.page),
]);
