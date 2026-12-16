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
import { and, desc, eq, gte, inArray, isNotNull, lt, or, sql } from 'drizzle-orm';

import type { DB } from './client';
import { loadLatestUserMemoryRevisionId } from './memories';
import { agentSessions, chatWindows, events, probeLogs } from './schema';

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
  beforeEventId?: number,
): { payload: ChatMessagePayload | ChatEditPayload; timestampSec: number } | undefined => {
  const row = db.select({ payload: events.payload, timestampSec: events.timestampSec })
    .from(events)
    .where(and(
      eq(events.chatId, chatId),
      eq(events.messageId, messageId),
      inArray(events.type, ['message', 'edit']),
      ...(beforeEventId !== undefined ? [lt(events.id, beforeEventId)] : []),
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
  beforeEventId?: number,
): { payload: ChatMessagePayload; timestampSec: number } | undefined => {
  const row = db.select({ payload: events.payload, timestampSec: events.timestampSec })
    .from(events)
    .where(and(
      eq(events.chatId, chatId),
      eq(events.messageId, messageId),
      eq(events.type, 'message'),
      ...(beforeEventId !== undefined ? [lt(events.id, beforeEventId)] : []),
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

const loadMaxFrozenEventId = (db: DB, chatId: string): number => {
  const win = db.select({
    lastProcessedEventId: chatWindows.lastProcessedEventId,
    windowEpochId: chatWindows.windowEpochId,
  })
    .from(chatWindows)
    .where(eq(chatWindows.chatId, chatId))
    .get();
  const primaryFed = db.select({ lastFedCursor: agentSessions.lastFedCursor })
    .from(agentSessions)
    .where(and(eq(agentSessions.chatId, chatId), eq(agentSessions.role, 'primary')))
    .get();
  const windowEpochId = win?.windowEpochId ?? 1;
  const probeFed = db.select({ maxId: sql<number | null>`max(${probeLogs.fedUpToEventId})` })
    .from(probeLogs)
    .where(and(eq(probeLogs.chatId, chatId), eq(probeLogs.windowEpochId, windowEpochId)))
    .get();
  return Math.max(
    win?.lastProcessedEventId ?? 0,
    primaryFed?.lastFedCursor ?? 0,
    probeFed?.maxId ?? 0,
  );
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
  case 'reaction':
    return { messageId: p.messageId, senderId: null, isSelfSent: false };
  case 'service':
  case 'chat_profile':
    return { messageId: null, senderId: p.actor?.id ?? null, isSelfSent: false };
  case 'delete':
  case 'task_completed':
  case 'tool_call':
  case 'agent_message':
  case 'sticker_pack_updated':
    return { messageId: null, senderId: null, isSelfSent: false };
  }
};

export const loadKnownChatIds = (db: DB): string[] =>
  db.selectDistinct({ chatId: events.chatId })
    .from(events)
    .all()
    .map(r => r.chatId);

export const messageExists = (db: DB, chatId: string, messageId: string): boolean =>
  db.select({ id: events.id })
    .from(events)
    .where(and(
      eq(events.chatId, chatId),
      eq(events.messageId, messageId),
      inArray(events.type, ['message', 'edit']),
    ))
    .limit(1)
    .get() != null;

export const loadTopMessageId = (db: DB, chatId: string): number | undefined => {
  const row = db.select({ top: sql<number | null>`max(CAST(${events.messageId} AS INTEGER))` })
    .from(events)
    .where(and(
      eq(events.chatId, chatId),
      isNotNull(events.messageId),
    ))
    .get();
  return row?.top ?? undefined;
};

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
  beforeEventId?: number,
): ChatLinkPreview[] | undefined => {
  const rows = db.select({ payload: events.payload })
    .from(events)
    .where(and(
      eq(events.chatId, chatId),
      eq(events.messageId, messageId),
      inArray(events.type, ['message', 'edit', 'message_enrich']),
      ...(beforeEventId !== undefined ? [lt(events.id, beforeEventId)] : []),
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
  // - Synthetic first, echo second:
  //   - If already observed/frozen by Probe or an active primary AgentSession,
  //     keep the existing row byte-immutable for KV prompt caching and persist
  //     any new or enriched echo link previews as an append-only `message_enrich`
  //     event ordered after all existing events in strict `events.id` order.
  //   - Otherwise, update the unfrozen row in place while keeping `isSelfSent = true`
  //     and the original `receivedAtMs`.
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
        if (existingSelf.id <= loadMaxFrozenEventId(db, event.chatId)) {
          if (event.payload.linkPreviews && event.payload.linkPreviews.length > 0) {
            const currentPreviews = loadMessageLinkPreviews(db, event.chatId, event.payload.messageId);
            const merged = mergeLinkPreviews(currentPreviews, event.payload.linkPreviews);
            if (merged.changed) {
              db.insert(events).values({
                chatId: event.chatId,
                type: 'message_enrich',
                receivedAtMs: event.receivedAtMs,
                timestampSec: event.timestampSec,
                utcOffsetMin: event.utcOffsetMin,
                messageId: event.payload.messageId,
                senderId: null,
                isSelfSent: false,
                payload: {
                  type: 'message_enrich',
                  messageId: event.payload.messageId,
                  linkPreviews: event.payload.linkPreviews,
                },
              }).run();
            }
          }
          return { id: existingSelf.id, deduplicatedEcho: true };
        }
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
        if (existingEcho.id <= loadMaxFrozenEventId(db, event.chatId))
          return { id: existingEcho.id, deduplicatedEcho: true };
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

  let payloadToPersist = event.payload;
  if (
    payloadToPersist.type === 'message'
    && !payloadToPersist.isSelfSent
    && payloadToPersist.sender
    && payloadToPersist.sender.memoryRevisionId === undefined
  ) {
    const latestMemoryRev = loadLatestUserMemoryRevisionId(db, payloadToPersist.sender.id);
    if (latestMemoryRev !== null) {
      payloadToPersist = {
        ...payloadToPersist,
        sender: { ...payloadToPersist.sender, memoryRevisionId: latestMemoryRev },
      };
    }
  }

  const res = db.insert(events).values({
    chatId: event.chatId,
    type: payloadToPersist.type,
    receivedAtMs: event.receivedAtMs,
    timestampSec: event.timestampSec,
    utcOffsetMin: event.utcOffsetMin,
    messageId: indexed.messageId,
    senderId: indexed.senderId,
    isSelfSent: indexed.isSelfSent,
    payload: payloadToPersist,
  }).run();

  return { id: Number(res.lastInsertRowid), deduplicatedEcho: false };
};

export const loadEventsFromId = (db: DB, chatId: string, fromEventId = 0): StoredChatEvent[] => {
  const cond = fromEventId > 0
    ? and(eq(events.chatId, chatId), gte(events.id, fromEventId))
    : eq(events.chatId, chatId);
  return db.select().from(events)
    .where(cond)
    .orderBy(events.id)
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

export const loadMessageIdsBefore = (
  db: DB,
  chatId: string,
  beforeMessageId?: string,
  limit = 20,
): string[] | null => {
  let cutoffEventId: number | undefined;
  if (beforeMessageId !== undefined) {
    const anchor = db.select({ id: events.id })
      .from(events)
      .where(and(
        eq(events.chatId, chatId),
        eq(events.type, 'message'),
        eq(events.messageId, beforeMessageId),
      ))
      .orderBy(events.id)
      .limit(1)
      .get();
    if (!anchor) return null;
    cutoffEventId = anchor.id;
  }

  const rows = db.select({ messageId: events.messageId })
    .from(events)
    .where(and(
      eq(events.chatId, chatId),
      eq(events.type, 'message'),
      isNotNull(events.messageId),
      ...(cutoffEventId !== undefined ? [lt(events.id, cutoffEventId)] : []),
    ))
    .orderBy(desc(events.id))
    .limit(limit)
    .all();

  return rows.map(r => r.messageId!).reverse();
};

export const loadEventsByMessageIds = (db: DB, chatId: string, messageIds: string[]): StoredChatEvent[] => {
  if (messageIds.length === 0) return [];
  const idList = sql.join(messageIds.map(id => sql`${id}`), sql`, `);
  return db.select().from(events)
    .where(and(
      eq(events.chatId, chatId),
      or(
        and(inArray(events.type, ['message', 'edit', 'message_enrich', 'reaction']), inArray(events.messageId, messageIds)),
        and(
          eq(events.type, 'delete'),
          sql`exists (select 1 from json_each(json_extract(${events.payload}, '$.messageIds')) where json_each.value in (${idList}))`,
        ),
      ),
    ))
    .orderBy(events.id)
    .all()
    .map(toStoredChatEvent);
};

export const loadMessageSnapshot = (
  db: DB,
  chatId: string,
  messageId: string,
  beforeEventId?: number,
): MessageSnapshot | undefined => {
  const row = loadLatestMessageOrEditRow(db, chatId, messageId, beforeEventId);
  if (!row) return undefined;
  const { payload } = row;
  const sender = payload.sender
    ?? (payload.type === 'edit' ? loadOriginalMessageRow(db, chatId, messageId, beforeEventId)?.payload.sender : undefined);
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

export const loadChatProfileBeforeEventId = (
  db: DB,
  chatId: string,
  beforeEventId: number,
): ChatProfile | undefined => {
  if (beforeEventId <= 0) return undefined;
  const row = db.select({ payload: events.payload })
    .from(events)
    .where(and(
      eq(events.chatId, chatId),
      eq(events.type, 'chat_profile'),
      lt(events.id, beforeEventId),
    ))
    .orderBy(desc(events.id))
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
    .orderBy(desc(events.id))
    .limit(1)
    .get();
  if (!row) return undefined;
  return expectPayloadType(row.payload, ['chat_profile'] as const).profile;
};
