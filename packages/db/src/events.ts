import { mergeLinkPreviews } from '@cahciua/contracts';
import type {
  ChatAttachment,
  ChatEditPayload,
  ChatEvent,
  ChatEventPayload,
  ChatLinkPreview,
  ChatMessagePayload,
  ChatPinnedMessage,
  ChatProfile,
  MessageSnapshot,
  RichTextNode,
  StoredChatEvent,
} from '@cahciua/contracts';
import { and, desc, eq, gt, gte, inArray, lt, or, sql } from 'drizzle-orm';

import type { DB } from './client';
import { events } from './schema';

const toStoredChatEvent = (row: typeof events.$inferSelect): StoredChatEvent => ({
  id: row.id,
  event: {
    chatId: row.chatId,
    receivedAtMs: row.receivedAtMs,
    timestampSec: row.timestampSec,
    utcOffsetMin: row.utcOffsetMin,
    payload: row.payload,
  },
});

const expectPayloadType = <T extends ChatEventPayload['type']>(
  payload: ChatEventPayload,
  expected: readonly T[],
): Extract<ChatEventPayload, { type: T }> => {
  if ((expected as readonly string[]).includes(payload.type))
    return payload as Extract<ChatEventPayload, { type: T }>;
  throw new Error(`Expected event payload type ${expected.join(' | ')}, got ${payload.type}`);
};

const loadLatestMessageOrEditRow = (
  db: DB,
  chatId: string,
  messageId: string,
): { payload: ChatMessagePayload | ChatEditPayload; timestampSec: number } | undefined => {
  const row = db.select({ payload: events.payload, timestampSec: events.timestampSec })
    .from(events)
    .where(and(
      eq(events.chatId, chatId),
      eq(events.messageId, messageId),
      inArray(events.type, ['message', 'edit']),
    ))
    .orderBy(desc(events.id))
    .limit(1)
    .get();
  if (!row) return undefined;
  return {
    payload: expectPayloadType(row.payload, ['message', 'edit'] as const),
    timestampSec: row.timestampSec,
  };
};

const loadOriginalMessageRow = (
  db: DB,
  chatId: string,
  messageId: string,
): { payload: ChatMessagePayload; timestampSec: number } | undefined => {
  const row = db.select({ payload: events.payload, timestampSec: events.timestampSec })
    .from(events)
    .where(and(
      eq(events.chatId, chatId),
      eq(events.messageId, messageId),
      eq(events.type, 'message'),
    ))
    .orderBy(events.id)
    .limit(1)
    .get();
  if (!row) return undefined;
  return {
    payload: expectPayloadType(row.payload, ['message'] as const),
    timestampSec: row.timestampSec,
  };
};

const extractIndexedFields = (
  event: ChatEvent,
): { messageId: string | null; senderId: string | null; isSelfSent: boolean } => {
  const p = event.payload;
  switch (p.type) {
  case 'message':
    return { messageId: p.messageId, senderId: p.sender?.id ?? null, isSelfSent: !!p.isSelfSent };
  case 'edit':
    return { messageId: p.messageId, senderId: p.sender?.id ?? null, isSelfSent: false };
  case 'message_enrich':
    return { messageId: p.messageId, senderId: null, isSelfSent: false };
  case 'service':
  case 'chat_profile':
    return { messageId: null, senderId: p.actor?.id ?? null, isSelfSent: false };
  case 'delete':
  case 'task_completed':
  case 'tool_call':
  case 'agent_message':
    return { messageId: null, senderId: null, isSelfSent: false };
  }
};

export const loadKnownChatIds = (db: DB): string[] =>
  db.selectDistinct({ chatId: events.chatId })
    .from(events)
    .all()
    .map(r => r.chatId);

export const loadLatestEventContent = (
  db: DB,
  chatId: string,
  messageId: string,
): { content: RichTextNode[]; attachments: ChatAttachment[] } | undefined => {
  const row = loadLatestMessageOrEditRow(db, chatId, messageId);
  if (!row) return undefined;
  return { content: row.payload.content, attachments: row.payload.attachments };
};

export const loadMessageLinkPreviews = (
  db: DB,
  chatId: string,
  messageId: string,
): ChatLinkPreview[] | undefined => {
  const rows = db.select({ payload: events.payload })
    .from(events)
    .where(and(
      eq(events.chatId, chatId),
      eq(events.messageId, messageId),
      inArray(events.type, ['message', 'edit', 'message_enrich']),
    ))
    .orderBy(events.id)
    .all();
  if (rows.length === 0) return undefined;

  let previews: ChatLinkPreview[] = [];
  for (const row of rows) {
    const p = expectPayloadType(row.payload, ['message', 'edit', 'message_enrich'] as const);
    if (p.type === 'message' || p.type === 'edit') {
      previews = p.linkPreviews ? p.linkPreviews.map(lp => ({ ...lp })) : [];
    } else if (p.linkPreviews) {
      previews = mergeLinkPreviews(previews, p.linkPreviews).previews;
    }
  }
  return previews;
};

export const persistEvent = (
  db: DB,
  event: ChatEvent,
): { id: number; deduplicatedEcho: boolean } => {
  const indexed = extractIndexedFields(event);

  // Bidirectional deduplication between synthetic bot sends (`isSelfSent = true`)
  // and authoritative userbot echoes (`!isSelfSent`):
  // - Synthetic first, echo second: update existing row with authoritative content
  //   while keeping `isSelfSent = true` and original `receivedAtMs`.
  // - Echo first, synthetic second: mark existing authoritative row `isSelfSent = true`
  //   without overwriting its parsed content/attachments.
  if (event.payload.type === 'message') {
    if (!event.payload.isSelfSent) {
      const existingSelf = db.select({ id: events.id })
        .from(events)
        .where(and(
          eq(events.chatId, event.chatId),
          eq(events.type, 'message'),
          eq(events.messageId, event.payload.messageId),
          eq(events.isSelfSent, true),
        ))
        .orderBy(desc(events.id))
        .limit(1)
        .get();
      if (existingSelf) {
        const mergedPayload = { ...event.payload, isSelfSent: true };
        db.update(events)
          .set({
            timestampSec: event.timestampSec,
            utcOffsetMin: event.utcOffsetMin,
            senderId: indexed.senderId,
            payload: mergedPayload,
          })
          .where(eq(events.id, existingSelf.id))
          .run();
        return { id: existingSelf.id, deduplicatedEcho: true };
      }
    } else {
      const existingEcho = db.select({ id: events.id, payload: events.payload })
        .from(events)
        .where(and(
          eq(events.chatId, event.chatId),
          eq(events.type, 'message'),
          eq(events.messageId, event.payload.messageId),
        ))
        .orderBy(desc(events.id))
        .limit(1)
        .get();
      if (existingEcho) {
        const existingPayload = expectPayloadType(existingEcho.payload, ['message'] as const);
        const mergedPayload = { ...existingPayload, isSelfSent: true };
        db.update(events)
          .set({
            isSelfSent: true,
            payload: mergedPayload,
          })
          .where(eq(events.id, existingEcho.id))
          .run();
        return { id: existingEcho.id, deduplicatedEcho: true };
      }
    }
  }

  const res = db.insert(events).values({
    chatId: event.chatId,
    type: event.payload.type,
    receivedAtMs: event.receivedAtMs,
    timestampSec: event.timestampSec,
    utcOffsetMin: event.utcOffsetMin,
    messageId: indexed.messageId,
    senderId: indexed.senderId,
    isSelfSent: indexed.isSelfSent,
    payload: event.payload,
  }).run();

  return { id: Number(res.lastInsertRowid), deduplicatedEcho: false };
};

export const loadEvents = (db: DB, chatId: string, sinceMs?: number): StoredChatEvent[] => {
  const cond = sinceMs != null
    ? and(eq(events.chatId, chatId), gte(events.receivedAtMs, sinceMs))
    : eq(events.chatId, chatId);
  return db.select().from(events)
    .where(cond)
    .orderBy(events.receivedAtMs, events.id)
    .all()
    .map(toStoredChatEvent);
};

export const loadLatestEventId = (db: DB, chatId: string): number => {
  const row = db.select({ latestId: sql<number | null>`max(${events.id})` })
    .from(events)
    .where(eq(events.chatId, chatId))
    .get();
  return row?.latestId ?? 0;
};

export const loadEventsAfterId = (db: DB, chatId: string, afterId: number): StoredChatEvent[] =>
  db.select().from(events)
    .where(and(eq(events.chatId, chatId), gt(events.id, afterId)))
    .orderBy(events.id)
    .all()
    .map(toStoredChatEvent);

export const loadEventsByMessageIds = (db: DB, chatId: string, messageIds: string[]): StoredChatEvent[] => {
  if (messageIds.length === 0) return [];
  const idList = sql.join(messageIds.map(id => sql`${id}`), sql`, `);
  return db.select().from(events)
    .where(and(
      eq(events.chatId, chatId),
      or(
        and(inArray(events.type, ['message', 'edit', 'message_enrich']), inArray(events.messageId, messageIds)),
        and(
          eq(events.type, 'delete'),
          sql`exists (select 1 from json_each(json_extract(${events.payload}, '$.messageIds')) where json_each.value in (${idList}))`,
        ),
      ),
    ))
    .orderBy(events.receivedAtMs, events.id)
    .all()
    .map(toStoredChatEvent);
};

export const loadMessageSnapshot = (db: DB, chatId: string, messageId: string): MessageSnapshot | undefined => {
  const row = loadLatestMessageOrEditRow(db, chatId, messageId);
  if (!row) return undefined;
  const { payload } = row;
  const sender = payload.sender ?? (payload.type === 'edit' ? loadOriginalMessageRow(db, chatId, messageId)?.payload.sender : undefined);
  return {
    ...(sender ? { sender } : {}),
    content: payload.content,
    plainText: payload.plainText,
  };
};

export const loadPinnedMessage = (
  db: DB,
  chatId: string,
  messageId: string,
): ChatPinnedMessage | undefined => {
  const row = loadLatestMessageOrEditRow(db, chatId, messageId);
  if (!row) return undefined;
  const { payload } = row;
  let sender = payload.sender;
  let timestampSec = row.timestampSec;
  if (payload.type === 'edit') {
    const orig = loadOriginalMessageRow(db, chatId, messageId);
    if (orig) {
      timestampSec = orig.timestampSec;
      sender ??= orig.payload.sender;
    }
  }
  return {
    messageId,
    ...(sender ? { sender } : {}),
    plainText: payload.plainText,
    timestampSec,
  };
};

export const loadChatProfileBefore = (
  db: DB,
  chatId: string,
  beforeMs: number,
): ChatProfile | undefined => {
  const row = db.select({ payload: events.payload })
    .from(events)
    .where(and(
      eq(events.chatId, chatId),
      eq(events.type, 'chat_profile'),
      lt(events.receivedAtMs, beforeMs),
    ))
    .orderBy(desc(events.receivedAtMs), desc(events.id))
    .limit(1)
    .get();
  if (!row) return undefined;
  return expectPayloadType(row.payload, ['chat_profile'] as const).profile;
};

export const loadLatestChatProfile = (
  db: DB,
  chatId: string,
): ChatProfile | undefined => {
  const row = db.select({ payload: events.payload })
    .from(events)
    .where(and(
      eq(events.chatId, chatId),
      eq(events.type, 'chat_profile'),
    ))
    .orderBy(desc(events.receivedAtMs), desc(events.id))
    .limit(1)
    .get();
  if (!row) return undefined;
  return expectPayloadType(row.payload, ['chat_profile'] as const).profile;
};
