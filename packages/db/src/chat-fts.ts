import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { mergeLinkPreviews } from '@cahciua/contracts';
import type {
  ChatAttachment,
  ChatEventPayload,
  ChatLinkPreview,
} from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';
import Database from 'better-sqlite3';

import type { DB } from './client';
import { senderKeyToken, tokenizeForFtsIndex } from './fts-query';

const CHAT_FTS_SCHEMA_VERSION = '1';
const SYNC_BATCH_SIZE = 5_000;

export interface ReadyChatFts {
  readonly ftsDbPath: string | null;
  readonly serializedFtsDb: Uint8Array | null;
  readonly indexedEvents: number;
}

const formatLinkPreviewsText = (previews: readonly ChatLinkPreview[] | undefined): string => {
  if (!previews || previews.length === 0) return '';
  const parts: string[] = [];
  for (const p of previews) {
    if (p.siteName) parts.push(p.siteName);
    if (p.title) parts.push(p.title);
    if (p.description) parts.push(p.description);
    if (p.url) parts.push(p.url);
    if (p.resolvedUrl && p.resolvedUrl !== p.url) parts.push(p.resolvedUrl);
  }
  return parts.join('\n');
};

const formatAttachmentsText = (attachments: readonly ChatAttachment[] | undefined): string => {
  if (!attachments || attachments.length === 0) return '';
  const parts: string[] = [];
  for (const att of attachments) {
    if (att.fileName) parts.push(att.fileName);
  }
  return parts.join('\n');
};

export const extractMessageFtsText = (
  plainText: string,
  previews: readonly ChatLinkPreview[] | undefined,
  attachmentsText: string,
): string => {
  const parts: string[] = [];
  if (plainText) parts.push(plainText);
  const previewText = formatLinkPreviewsText(previews);
  if (previewText) parts.push(previewText);
  if (attachmentsText) parts.push(attachmentsText);
  return parts.join('\n');
};

/**
 * Extracts searchable plain text for `events_fts`.
 * Uses an exhaustive switch over `ChatEventPayload` so adding a new event
 * payload variant fails TypeScript compilation until indexed here.
 */
export const extractEventFtsText = (payload: ChatEventPayload): string => {
  switch (payload.type) {
  case 'message':
  case 'edit':
    return extractMessageFtsText(
      payload.plainText,
      payload.linkPreviews,
      formatAttachmentsText(payload.attachments),
    );
  case 'message_enrich':
    return formatLinkPreviewsText(payload.linkPreviews);
  case 'delete':
  case 'reaction':
    return '';
  case 'service': {
    const parts: string[] = [payload.action.action];
    if (payload.actor?.displayName) parts.push(payload.actor.displayName);
    if (payload.action.action === 'members_joined') {
      for (const m of payload.action.members) {
        if (m.displayName) parts.push(m.displayName);
        if (m.username) parts.push(m.username);
      }
    } else {
      if (payload.action.member.displayName) parts.push(payload.action.member.displayName);
      if (payload.action.member.username) parts.push(payload.action.member.username);
    }
    return parts.join('\n');
  }
  case 'chat_profile': {
    const parts: string[] = [];
    if (payload.profile.title) parts.push(payload.profile.title);
    if (payload.profile.pinnedMessage?.plainText) parts.push(payload.profile.pinnedMessage.plainText);
    if (payload.profile.pinnedMessage?.sender?.displayName) parts.push(payload.profile.pinnedMessage.sender.displayName);
    return parts.join('\n');
  }
  case 'task_completed': {
    const parts: string[] = [payload.taskType];
    if (payload.intention) parts.push(payload.intention);
    if (payload.finalSummary) parts.push(payload.finalSummary);
    return parts.join('\n');
  }
  case 'tool_call': {
    const parts: string[] = [payload.name, payload.args];
    if (payload.result) {
      for (const part of payload.result) {
        if (part.type === 'text' && part.text) parts.push(part.text);
      }
    }
    return parts.join('\n');
  }
  case 'agent_message':
    return [payload.fromAgentPath, payload.content].filter(Boolean).join('\n');
  case 'sticker_pack_updated': {
    const parts: string[] = [payload.packId, payload.title, payload.changes];
    if ('summary' in payload && payload.summary) parts.push(payload.summary);
    return parts.join('\n');
  }
  default: {
    const _exhaustive: never = payload;
    throw new Error(`Unhandled ChatEventPayload type: ${JSON.stringify(_exhaustive)}`);
  }
  }
};

export const resolveChatFtsDbPath = (mainDbPath: string, chatId: string): string | null => {
  if (mainDbPath === '' || mainDbPath === ':memory:') return null;
  const ftsDir = join(dirname(mainDbPath), 'fts');
  const fileName = /^-?\d+$/.test(chatId)
    ? `chat_${chatId}.db`
    : `chat_h_${createHash('sha256').update(chatId).digest('hex').slice(0, 16)}.db`;
  return join(ftsDir, fileName);
};

const createFtsSchema = (ftsDb: Database.Database): void => {
  ftsDb.exec(`
    CREATE TABLE IF NOT EXISTS fts_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS message_state (
      event_id INTEGER PRIMARY KEY,
      message_id TEXT NOT NULL,
      sender_key TEXT NOT NULL,
      text TEXT NOT NULL,
      attachments_text TEXT NOT NULL DEFAULT '',
      previews_json TEXT NOT NULL DEFAULT '[]',
      is_edited INTEGER NOT NULL DEFAULT 0,
      is_deleted INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS message_state_msg_id_idx ON message_state(message_id);
    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
      sender_key,
      content,
      content='',
      contentless_delete=1,
      tokenize='unicode61',
      detail='full'
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
      sender_key,
      content,
      content='',
      contentless_delete=1,
      tokenize='unicode61',
      detail='full'
    );
  `);
};

const resetFtsSchema = (ftsDb: Database.Database): void => {
  ftsDb.exec(`
    DROP TABLE IF EXISTS messages_fts;
    DROP TABLE IF EXISTS events_fts;
    DROP TABLE IF EXISTS message_state;
    DROP TABLE IF EXISTS fts_meta;
  `);
  createFtsSchema(ftsDb);
  ftsDb.prepare("INSERT OR REPLACE INTO fts_meta (key, value) VALUES ('schema_version', ?)").run(CHAT_FTS_SCHEMA_VERSION);
  ftsDb.prepare("INSERT OR REPLACE INTO fts_meta (key, value) VALUES ('last_event_id', '0')").run();
};

const readMeta = (ftsDb: Database.Database, key: string): string | undefined => {
  const row = ftsDb.prepare('SELECT value FROM fts_meta WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value;
};

interface RawEventRow {
  id: number;
  type: string;
  message_id: string | null;
  sender_id: string | null;
  payload: string;
}

interface MessageStateLookup {
  event_id: number;
  sender_key: string;
  text: string;
  attachments_text: string;
  previews_json: string;
}

const syncFtsDatabase = (
  mainClient: Database.Database,
  ftsDb: Database.Database,
  chatId: string,
): number => {
  createFtsSchema(ftsDb);

  const maxRow = mainClient.prepare(
    'SELECT COALESCE(MAX(id), 0) AS max_id FROM events WHERE chat_id = ?',
  ).get(chatId) as { max_id: number };
  const maxEventId = maxRow.max_id;

  const schemaVersion = readMeta(ftsDb, 'schema_version');
  const rawLastEventId = readMeta(ftsDb, 'last_event_id');
  let lastEventId = rawLastEventId !== undefined ? Number(rawLastEventId) : -1;

  if (
    schemaVersion !== CHAT_FTS_SCHEMA_VERSION
    || !Number.isInteger(lastEventId)
    || lastEventId < 0
    || lastEventId > maxEventId
  ) {
    resetFtsSchema(ftsDb);
    lastEventId = 0;
  }

  if (lastEventId >= maxEventId) {
    return 0;
  }

  const selectBatch = mainClient.prepare(
    'SELECT id, type, message_id, sender_id, payload FROM events WHERE chat_id = ? AND id > ? ORDER BY id ASC LIMIT ?',
  );

  const upsertMsgState = ftsDb.prepare(
    `INSERT OR REPLACE INTO message_state
       (event_id, message_id, sender_key, text, attachments_text, previews_json, is_edited, is_deleted)
     VALUES (?, ?, ?, ?, ?, ?, 0, 0)`,
  );
  const findOrigMsg = ftsDb.prepare(
    'SELECT event_id, sender_key, text, attachments_text, previews_json FROM message_state WHERE message_id = ? ORDER BY event_id ASC LIMIT 1',
  );
  const updateMsgEdit = ftsDb.prepare(
    'UPDATE message_state SET text = ?, attachments_text = ?, previews_json = ?, is_edited = 1 WHERE event_id = ?',
  );
  const updateMsgPreviews = ftsDb.prepare(
    'UPDATE message_state SET previews_json = ? WHERE event_id = ?',
  );
  const markMsgDeleted = ftsDb.prepare(
    'UPDATE message_state SET is_deleted = 1 WHERE message_id = ?',
  );
  const delMsgFts = ftsDb.prepare('DELETE FROM messages_fts WHERE rowid = ?');
  const insMsgFts = ftsDb.prepare('INSERT INTO messages_fts (rowid, sender_key, content) VALUES (?, ?, ?)');
  const delEvFts = ftsDb.prepare('DELETE FROM events_fts WHERE rowid = ?');
  const insEvFts = ftsDb.prepare('INSERT INTO events_fts (rowid, sender_key, content) VALUES (?, ?, ?)');
  const setMeta = ftsDb.prepare("INSERT OR REPLACE INTO fts_meta (key, value) VALUES ('last_event_id', ?)");

  const applyBatch = ftsDb.transaction((rows: readonly RawEventRow[]) => {
    let batchLastId = lastEventId;
    for (const row of rows) {
      const payload = JSON.parse(row.payload) as ChatEventPayload;
      const senderKey = row.sender_id ? senderKeyToken(row.sender_id) : 'none';

      if (payload.type === 'message') {
        const attachmentsText = formatAttachmentsText(payload.attachments);
        const previews = payload.linkPreviews ?? [];
        upsertMsgState.run(
          row.id,
          payload.messageId,
          senderKey,
          payload.plainText,
          attachmentsText,
          JSON.stringify(previews),
        );
        const msgFtsText = extractMessageFtsText(payload.plainText, previews, attachmentsText);
        delMsgFts.run(row.id);
        if (msgFtsText.length > 0) {
          insMsgFts.run(row.id, senderKey, tokenizeForFtsIndex(msgFtsText));
        }
      } else if (payload.type === 'edit') {
        const orig = findOrigMsg.get(payload.messageId) as MessageStateLookup | undefined;
        if (orig) {
          const attachmentsText = formatAttachmentsText(payload.attachments);
          const previews = payload.linkPreviews ?? [];
          updateMsgEdit.run(
            payload.plainText,
            attachmentsText,
            JSON.stringify(previews),
            orig.event_id,
          );
          const msgFtsText = extractMessageFtsText(payload.plainText, previews, attachmentsText);
          delMsgFts.run(orig.event_id);
          if (msgFtsText.length > 0) {
            insMsgFts.run(orig.event_id, orig.sender_key, tokenizeForFtsIndex(msgFtsText));
          }
        }
      } else if (payload.type === 'message_enrich') {
        if (payload.linkPreviews && payload.linkPreviews.length > 0) {
          const orig = findOrigMsg.get(payload.messageId) as MessageStateLookup | undefined;
          if (orig) {
            const existingPreviews = JSON.parse(orig.previews_json) as ChatLinkPreview[];
            const merged = mergeLinkPreviews(existingPreviews, payload.linkPreviews).previews;
            updateMsgPreviews.run(JSON.stringify(merged), orig.event_id);
            const msgFtsText = extractMessageFtsText(orig.text, merged, orig.attachments_text);
            delMsgFts.run(orig.event_id);
            if (msgFtsText.length > 0) {
              insMsgFts.run(orig.event_id, orig.sender_key, tokenizeForFtsIndex(msgFtsText));
            }
          }
        }
      } else if (payload.type === 'delete') {
        for (const deletedId of payload.messageIds) {
          markMsgDeleted.run(deletedId);
        }
      }

      // Mirror `events` view blocking rules: only `message` and `edit` rows are
      // subject to `blockedUserIds`, so other event types carry `sender_key = 'none'`.
      const evSenderKey = (payload.type === 'message' || payload.type === 'edit') ? senderKey : 'none';
      const evFtsText = extractEventFtsText(payload);
      delEvFts.run(row.id);
      if (evFtsText.length > 0) {
        insEvFts.run(row.id, evSenderKey, tokenizeForFtsIndex(evFtsText));
      }

      batchLastId = row.id;
    }
    setMeta.run(String(batchLastId));
    lastEventId = batchLastId;
  });

  let indexedEvents = 0;
  while (lastEventId < maxEventId) {
    const batch = selectBatch.all(chatId, lastEventId, SYNC_BATCH_SIZE) as RawEventRow[];
    if (batch.length === 0) break;
    applyBatch(batch);
    indexedEvents += batch.length;
  }

  return indexedEvents;
};

/**
 * Ensures the per-chat derived FTS & message-state database is caught up with
 * `main.events` and returns either its on-disk path or serialized bytes (for
 * `:memory:` test databases).
 */
export const ensureChatFtsReady = (db: DB, chatId: string): ReadyChatFts => {
  const ftsDbPath = resolveChatFtsDbPath(db.$client.name, chatId);
  if (ftsDbPath === null) {
    const memFts = new Database(':memory:');
    try {
      const indexedEvents = syncFtsDatabase(db.$client, memFts, chatId);
      const serializedFtsDb = memFts.serialize();
      return { ftsDbPath: null, serializedFtsDb, indexedEvents };
    } finally {
      memFts.close();
    }
  }

  mkdirSync(dirname(ftsDbPath), { recursive: true });
  const ftsDb = new Database(ftsDbPath);
  try {
    ftsDb.pragma('busy_timeout = 5000');
    ftsDb.pragma('journal_mode = WAL');
    ftsDb.pragma('synchronous = NORMAL');
    const indexedEvents = syncFtsDatabase(db.$client, ftsDb, chatId);
    return { ftsDbPath, serializedFtsDb: null, indexedEvents };
  } finally {
    ftsDb.close();
  }
};

/**
 * Rewinds `last_event_id` in an existing on-disk per-chat FTS index when an
 * unfrozen message row in `main.events` is updated in place (echo merge).
 */
export const markChatFtsStaleFrom = (db: DB, chatId: string, eventId: number): void => {
  const ftsDbPath = resolveChatFtsDbPath(db.$client.name, chatId);
  if (ftsDbPath === null || !existsSync(ftsDbPath)) return;

  const ftsDb = new Database(ftsDbPath);
  try {
    ftsDb.pragma('busy_timeout = 5000');
    createFtsSchema(ftsDb);
    const target = String(Math.max(0, eventId - 1));
    ftsDb.prepare(
      "UPDATE fts_meta SET value = ? WHERE key = 'last_event_id' AND CAST(value AS INTEGER) >= ?",
    ).run(target, eventId);
  } finally {
    ftsDb.close();
  }
};

/** Warms per-chat derived FTS indexes at startup so the first `query_chat_db` call is fast. */
export const warmChatFts = (db: DB, chatIds: readonly string[], logger: Logger): void => {
  const log = logger.withContext('db-fts');
  const startedAt = Date.now();
  let totalIndexed = 0;
  for (const chatId of chatIds) {
    const res = ensureChatFtsReady(db, chatId);
    totalIndexed += res.indexedEvents;
  }
  if (totalIndexed > 0) {
    log.withFields({
      chats: chatIds.length,
      indexedEvents: totalIndexed,
      durationMs: Date.now() - startedAt,
    }).log('Per-chat FTS indexes synchronized');
  }
};
