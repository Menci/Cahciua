export { loadAvatar, persistAvatar } from './avatars';
export {
  CHAT_DB_DEFAULT_MAX_ROWS,
  CHAT_DB_DEFAULT_TIMEOUT_MS,
  CHAT_DB_FTS_SAFETY_LIMIT,
  CHAT_DB_HARD_MAX_ROWS,
  CHAT_DB_MAX_CELL_CHARS,
  CHAT_DB_MAX_SQL_CHARS,
  CHAT_DB_MAX_TIMEOUT_MS,
  queryChatDb,
} from './chat-db-query';
export {
  ensureChatFtsReady,
  extractEventFtsText,
  extractMessageFtsText,
  resolveChatFtsDbPath,
  warmChatFts,
} from './chat-fts';
export {
  buildFts5MatchExpr,
  extractSnippetTerms,
  renderFtsSnippet,
  senderKeyToken,
  tokenizeForFtsIndex,
} from './fts-query';
export { CHAT_DB_MAX_FTS_CALLS, rewriteFtsSearchSql } from './fts-sql-rewrite';
export type { FtsSearchCall, FtsSearchScope, RewrittenFtsSql } from './fts-sql-rewrite';
export { createDatabase, runMigrations } from './client';
export type { DB } from './client';
export { loadCustomEmoji, persistCustomEmoji } from './custom-emojis';
export { loadMediaDescription, persistMediaDescription } from './media';
export { loadMediaBlob, persistMediaBlob } from './media-blobs';
export { createPlatformStore } from './platform-store';
export {
  createStickerPackStore,
  toStickerPackSummaryEntry,
} from './sticker-packs';
export type {
  SaveSyncedStickerPackInput,
  StickerPackStore,
  StoredStickerPack,
} from './sticker-packs';
export { createChatStores } from './stores';
export type {
  ChatStores,
  ChatWindowStore,
  CreateSubagentInput,
  ProbeStore,
  SubagentStore,
  UpdateSubagentPatch,
} from './stores';
