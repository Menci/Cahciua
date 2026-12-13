import { and, desc, eq, gte, inArray, lt, or, sql } from 'drizzle-orm';

import type { DB } from './client';
import { codec } from './codec';
import { backgroundTasks, compactions, events, imageAltTexts, messages, primarySessionEntries, primarySessions, probeResponsesV2, turnResponsesV2, users } from './schema';
import { contentToPlainText } from '../adaptation';
import type {
  CanonicalAttachment,
  CanonicalDeleteEvent,
  CanonicalEditEvent,
  CanonicalMessageEvent,
  CanonicalServiceEvent,
} from '../adaptation/types';
import type { CompactionSessionMeta, ProbeResponseV2, TurnResponseV2 } from '../driver/types';
import type { ImageAltTextRecord } from '../media/image-to-text';
import type { PipelineEvent } from '../projection/reduce';
import type { RuntimeEvent, RuntimeEventData } from '../runtime-event';
import type { IngressTelegramMessageDelete } from '../telegram/ingress-meta';
import type { TelegramMessage, TelegramMessageEdit, TelegramUser } from '../telegram/message';
import type { Attachment } from '../telegram/message/types';
import type { ConversationEntry } from '../unified-api/types';

export const upsertUser = (db: DB, user: TelegramUser) => {
  db.insert(users)
    .values({
      id: user.id,
      firstName: user.firstName,
      lastName: user.lastName,
      username: user.username,
      isBot: user.isBot,
      isPremium: user.isPremium,
      updatedAt: new Date(),
    })
    .onConflictDoUpdate({
      target: users.id,
      set: {
        firstName: user.firstName,
        lastName: user.lastName,
        username: user.username,
        isBot: user.isBot,
        isPremium: user.isPremium,
        updatedAt: new Date(),
      },
    })
    .run();
};

export const persistMessage = (db: DB, msg: TelegramMessage) => {
  if (msg.sender) upsertUser(db, msg.sender);

  db.insert(messages)
    .values({
      chatId: msg.chatId,
      messageId: msg.messageId,
      senderId: msg.sender?.id,
      date: msg.date,
      editDate: msg.editDate,
      text: msg.text,
      entities: msg.entities,
      replyToMessageId: msg.replyToMessageId,
      replyToTopId: msg.replyToTopId,
      replyQuote: msg.replyQuote,
      externalReply: msg.externalReply,
      forwardInfo: msg.forwardInfo,
      mediaGroupId: msg.mediaGroupId,
      viaBotId: msg.viaBotId,
      attachments: msg.attachments,
      createdAt: new Date(),
    })
    .onConflictDoUpdate({
      target: [messages.chatId, messages.messageId],
      set: {
        senderId: msg.sender?.id,
        text: msg.text,
        entities: msg.entities,
        editDate: msg.editDate,
        attachments: msg.attachments,
        // Converge fields that may arrive from different sources (bot vs userbot).
        // COALESCE(new, existing) ensures a non-null value is never overwritten by null.
        replyToMessageId: sql`coalesce(${msg.replyToMessageId ?? null}, ${messages.replyToMessageId})`,
        replyToTopId: sql`coalesce(${msg.replyToTopId ?? null}, ${messages.replyToTopId})`,
        replyQuote: sql`coalesce(${msg.replyQuote ? JSON.stringify(msg.replyQuote) : null}, ${messages.replyQuote})`,
        externalReply: sql`coalesce(${msg.externalReply ? JSON.stringify(msg.externalReply) : null}, ${messages.externalReply})`,
        forwardInfo: sql`coalesce(${msg.forwardInfo ? JSON.stringify(msg.forwardInfo) : null}, ${messages.forwardInfo})`,
        mediaGroupId: sql`coalesce(${msg.mediaGroupId ?? null}, ${messages.mediaGroupId})`,
        viaBotId: sql`coalesce(${msg.viaBotId ?? null}, ${messages.viaBotId})`,
      },
    })
    .run();
};

export const persistMessageEdit = (db: DB, edit: TelegramMessageEdit) => {
  if (edit.sender) upsertUser(db, edit.sender);

  const updated = db.update(messages)
    .set({
      text: edit.text,
      editDate: edit.editDate,
      entities: edit.entities,
      attachments: edit.attachments,
    })
    .where(and(
      eq(messages.chatId, edit.chatId),
      eq(messages.messageId, edit.messageId),
    ))
    .run();

  if (updated.changes === 0) {
    db.insert(messages)
      .values({
        chatId: edit.chatId,
        messageId: edit.messageId,
        senderId: edit.sender?.id,
        date: edit.date,
        editDate: edit.editDate,
        text: edit.text,
        entities: edit.entities,
        replyToMessageId: edit.replyToMessageId,
        attachments: edit.attachments,
        createdAt: new Date(),
      })
      .run();
  }
};

export const persistMessageDelete = (db: DB, del: IngressTelegramMessageDelete) => {
  db.update(messages)
    .set({ deletedAt: new Date() })
    .where(and(
      eq(messages.chatId, del.chatId),
      inArray(messages.messageId, del.messageIds),
    ))
    .run();
};

export const persistEvent = (db: DB, event: PipelineEvent): number => {
  const base = {
    chatId: event.chatId,
    type: event.type,
    receivedAtMs: event.receivedAtMs,
    timestampSec: event.timestampSec,
    utcOffsetMin: event.utcOffsetMin,
  };

  if (event.type === 'runtime') {
    const runtimeData: RuntimeEventData = {
      kind: event.kind,
      taskId: event.taskId,
      taskType: event.taskType,
      intention: event.intention,
      finalSummary: event.finalSummary,
      hasFullOutput: event.hasFullOutput,
    };
    const result = db.insert(events).values({ ...base, runtimeData }).run();
    return Number(result.lastInsertRowid);
  }
  if (event.type === 'delete') {
    const result = db.insert(events).values({
      ...base,
      messageIds: event.messageIds,
    }).run();
    return Number(result.lastInsertRowid);
  }
  if (event.type === 'service') {
    const result = db.insert(events).values({
      ...base,
      sender: event.actor ?? null,
      senderId: event.actor?.id ?? null,
      serviceAction: event.action,
    }).run();
    return Number(result.lastInsertRowid);
  }
  const plainText = contentToPlainText(event.content);
  const result = db.insert(events).values({
    ...base,
    messageId: event.messageId,
    senderId: event.sender?.id ?? null,
    text: plainText || null,
    sender: event.sender ?? null,
    content: event.content.length > 0 ? event.content : null,
    attachments: event.attachments.length > 0 ? event.attachments : null,
    replyToMessageId: event.type === 'message' ? (event.replyToMessageId ?? null) : null,
    replyQuoteContent: event.type === 'message' && event.replyQuoteContent && event.replyQuoteContent.length > 0 ? event.replyQuoteContent : null,
    externalReply: event.type === 'message' ? (event.externalReply ?? null) : null,
    forwardInfo: event.type === 'message' ? (event.forwardInfo ?? null) : null,
    isSelfSent: event.type === 'message' ? (event.isSelfSent ?? null) : null,
  }).run();
  return Number(result.lastInsertRowid);
};

type EventRow = typeof events.$inferSelect;

// Load the most recent message/edit event for a given message to detect phantom edits.
export const loadLatestMessageContent = (db: DB, chatId: string, messageId: string) =>
  db.select({ text: events.text, content: events.content, attachments: events.attachments })
    .from(events)
    .where(and(
      eq(events.chatId, chatId),
      eq(events.messageId, messageId),
    ))
    .orderBy(desc(events.id))
    .limit(1)
    .get();

const reconstructMessageEvent = (row: EventRow): CanonicalMessageEvent => {
  const event: CanonicalMessageEvent = {
    type: 'message',
    chatId: row.chatId,
    messageId: row.messageId!,
    receivedAtMs: row.receivedAtMs,
    timestampSec: row.timestampSec,
    utcOffsetMin: row.utcOffsetMin,
    content: row.content ?? [],
    attachments: row.attachments ?? [],
  };
  if (row.sender) event.sender = row.sender;
  if (row.replyToMessageId != null) event.replyToMessageId = row.replyToMessageId;
  if (row.replyQuoteContent && row.replyQuoteContent.length > 0) event.replyQuoteContent = row.replyQuoteContent;
  if (row.externalReply) event.externalReply = row.externalReply;
  if (row.forwardInfo) event.forwardInfo = row.forwardInfo;
  if (row.isSelfSent) event.isSelfSent = true;
  return event;
};

const reconstructEditEvent = (row: EventRow): CanonicalEditEvent => {
  const event: CanonicalEditEvent = {
    type: 'edit',
    chatId: row.chatId,
    messageId: row.messageId!,
    receivedAtMs: row.receivedAtMs,
    timestampSec: row.timestampSec,
    utcOffsetMin: row.utcOffsetMin,
    content: row.content ?? [],
    attachments: row.attachments ?? [],
  };
  if (row.sender) event.sender = row.sender;
  return event;
};

const reconstructDeleteEvent = (row: EventRow): CanonicalDeleteEvent => {
  if (!row.messageIds) throw new Error(`Delete event ${row.id} has no message IDs`);
  return {
    type: 'delete',
    chatId: row.chatId,
    messageIds: row.messageIds,
    receivedAtMs: row.receivedAtMs,
    timestampSec: row.timestampSec,
    utcOffsetMin: row.utcOffsetMin,
  };
};

const reconstructServiceEvent = (row: EventRow): CanonicalServiceEvent => {
  const event: CanonicalServiceEvent = {
    type: 'service',
    chatId: row.chatId,
    receivedAtMs: row.receivedAtMs,
    timestampSec: row.timestampSec,
    utcOffsetMin: row.utcOffsetMin,
    action: row.serviceAction!,
  };
  if (row.sender) event.actor = row.sender;
  return event;
};

const reconstructRuntimeEvent = (row: EventRow): RuntimeEvent => {
  const data = row.runtimeData!;
  return {
    type: 'runtime',
    kind: data.kind,
    chatId: row.chatId,
    receivedAtMs: row.receivedAtMs,
    timestampSec: row.timestampSec,
    utcOffsetMin: row.utcOffsetMin,
    taskId: data.taskId,
    taskType: data.taskType,
    intention: data.intention,
    finalSummary: data.finalSummary,
    hasFullOutput: data.hasFullOutput,
  };
};

const reconstructEvent = (row: EventRow): PipelineEvent => {
  switch (row.type) {
  case 'message': return reconstructMessageEvent(row);
  case 'edit': return reconstructEditEvent(row);
  case 'delete': return reconstructDeleteEvent(row);
  case 'service': return reconstructServiceEvent(row);
  case 'runtime': return reconstructRuntimeEvent(row);
  default: throw new Error(`Unknown event type: ${row.type}`);
  }
};

const loadEventRows = (db: DB, chatId: string, afterMs?: number) => {
  const cond = afterMs != null
    ? and(eq(events.chatId, chatId), gte(events.receivedAtMs, afterMs))
    : eq(events.chatId, chatId);
  return db.select().from(events)
    .where(cond)
    .orderBy(events.receivedAtMs, events.id)
    .all();
};

export const loadEvents = (db: DB, chatId: string, afterMs?: number): PipelineEvent[] =>
  loadEventRows(db, chatId, afterMs).map(reconstructEvent);

export const loadKnownChatIds = (db: DB): string[] => {
  const rows = db.selectDistinct({ chatId: events.chatId })
    .from(events)
    .all();
  return rows.map(r => r.chatId);
};

export const persistTurnResponse = async (db: DB, chatId: string, tr: TurnResponseV2): Promise<void> => {
  const entriesJson = await codec.stringify(tr.entries);
  db.insert(turnResponsesV2).values({
    chatId,
    requestedAt: tr.requestedAtMs,
    entries: entriesJson,
    inputTokens: tr.inputTokens,
    outputTokens: tr.outputTokens,
    cacheReadTokens: tr.cacheReadTokens,
    cacheWriteTokens: tr.cacheWriteTokens,
    modelName: tr.modelName,
  }).run();
};

type TurnResponseV2Row = typeof turnResponsesV2.$inferSelect;

const reconstructTurnResponseV2 = async (row: TurnResponseV2Row): Promise<TurnResponseV2> => {
  const entries = await codec.parse(row.entries) as ConversationEntry[];
  return {
    requestedAtMs: row.requestedAt,
    entries,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    cacheReadTokens: row.cacheReadTokens,
    cacheWriteTokens: row.cacheWriteTokens,
    modelName: row.modelName,
  };
};

export const loadTurnResponses = async (db: DB, chatId: string, afterMs?: number): Promise<TurnResponseV2[]> => {
  const query = afterMs != null
    ? db.select().from(turnResponsesV2)
        .where(and(eq(turnResponsesV2.chatId, chatId), gte(turnResponsesV2.requestedAt, afterMs)))
    : db.select().from(turnResponsesV2)
        .where(eq(turnResponsesV2.chatId, chatId));

  const rows = query.orderBy(turnResponsesV2.requestedAt, turnResponsesV2.id).all();
  return await Promise.all(rows.map(reconstructTurnResponseV2));
};

// --- Compaction storage (append-only) ---

export const persistCompaction = (db: DB, chatId: string, meta: CompactionSessionMeta) => {
  db.insert(compactions)
    .values({
      chatId,
      oldCursorMs: meta.oldCursorMs,
      newCursorMs: meta.newCursorMs,
      summary: meta.summary,
      inputTokens: meta.inputTokens,
      outputTokens: meta.outputTokens,
      cacheReadTokens: meta.cacheReadTokens,
      cacheWriteTokens: meta.cacheWriteTokens,
      createdAt: Date.now(),
    })
    .run();
};

export const loadCompaction = (db: DB, chatId: string): CompactionSessionMeta | null => {
  const row = db.select().from(compactions)
    .where(eq(compactions.chatId, chatId))
    .orderBy(desc(compactions.id))
    .limit(1)
    .get();
  if (!row) return null;
  return {
    oldCursorMs: row.oldCursorMs,
    newCursorMs: row.newCursorMs,
    summary: row.summary,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    cacheReadTokens: row.cacheReadTokens,
    cacheWriteTokens: row.cacheWriteTokens,
  };
};

// --- Probe response storage ---

export const persistProbeResponse = async (db: DB, chatId: string, probe: ProbeResponseV2): Promise<void> => {
  const entriesJson = await codec.stringify(probe.entries);
  db.insert(probeResponsesV2).values({
    chatId,
    requestedAt: probe.requestedAtMs,
    entries: entriesJson,
    inputTokens: probe.inputTokens,
    outputTokens: probe.outputTokens,
    cacheReadTokens: probe.cacheReadTokens,
    cacheWriteTokens: probe.cacheWriteTokens,
    modelName: probe.modelName,
    isActivated: probe.isActivated,
    createdAt: probe.createdAt,
  }).run();
};

export const loadLastProbeTime = (db: DB, chatId: string): number => {
  const row = db.select({ requestedAt: probeResponsesV2.requestedAt })
    .from(probeResponsesV2)
    .where(eq(probeResponsesV2.chatId, chatId))
    .orderBy(desc(probeResponsesV2.id))
    .limit(1)
    .get();
  return row?.requestedAt ?? 0;
};

export const loadLastActivatedProbe = async (db: DB, chatId: string): Promise<ProbeResponseV2 | null> => {
  const row = db.select()
    .from(probeResponsesV2)
    .where(and(eq(probeResponsesV2.chatId, chatId), eq(probeResponsesV2.isActivated, true)))
    .orderBy(desc(probeResponsesV2.id))
    .limit(1)
    .get();
  if (!row) return null;
  const entries = await codec.parse(row.entries) as ConversationEntry[];
  return {
    requestedAtMs: row.requestedAt,
    entries,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    cacheReadTokens: row.cacheReadTokens,
    cacheWriteTokens: row.cacheWriteTokens,
    modelName: row.modelName,
    isActivated: row.isActivated,
    createdAt: row.createdAt,
  };
};

export const loadImageAltTextByHash = (db: DB, imageHash: string): ImageAltTextRecord | null => {
  const row = db.select().from(imageAltTexts)
    .where(eq(imageAltTexts.imageHash, imageHash))
    .limit(1)
    .get();
  return row
    ? {
        imageHash: row.imageHash,
        altText: row.altText,
        altTextTokens: row.altTextTokens,
        ...row.stickerSetName && { stickerSetName: row.stickerSetName },
      }
    : null;
};

export const persistImageAltText = (db: DB, record: ImageAltTextRecord) => {
  db.insert(imageAltTexts)
    .values({
      imageHash: record.imageHash,
      altText: record.altText,
      altTextTokens: record.altTextTokens,
      stickerSetName: record.stickerSetName ?? null,
      createdAt: Date.now(),
    })
    .onConflictDoUpdate({
      target: imageAltTexts.imageHash,
      set: {
        altText: record.altText,
        altTextTokens: record.altTextTokens,
        stickerSetName: record.stickerSetName ?? null,
      },
    })
    .run();
};

/** Update attachments JSON on an existing event row (for backfilling animationHash). */
export const updateEventAttachments = (db: DB, eventId: number, attachments: CanonicalAttachment[]) => {
  db.update(events)
    .set({ attachments })
    .where(eq(events.id, eventId))
    .run();
};

export const loadEventsWithId = (db: DB, chatId: string, afterMs?: number) =>
  loadEventRows(db, chatId, afterMs)
    .map(row => ({ id: row.id, event: reconstructEvent(row) }));

/**
 * Load the message/edit/delete events for specific message IDs in a single chat.
 * Backs the `read_old_messages` tool: the LLM supplies IDs it saw in the
 * chatlog, and we rebuild the same XML representation from persisted events.
 *
 * Delete events don't carry a single `message_id` — they list their targets in
 * the `message_ids` JSON array — so they need a separate `json_each` match.
 * Scoping by `chatId` is mandatory: a chat's context must never read another
 * chat's history.
 */
export const loadEventsByMessageIds = (db: DB, chatId: string, messageIds: string[]): PipelineEvent[] => {
  if (messageIds.length === 0) return [];
  const idList = sql.join(messageIds.map(id => sql`${id}`), sql`, `);
  const rows = db.select().from(events)
    .where(and(
      eq(events.chatId, chatId),
      or(
        and(inArray(events.type, ['message', 'edit']), inArray(events.messageId, messageIds)),
        and(
          eq(events.type, 'delete'),
          sql`exists (select 1 from json_each(${events.messageIds}) where json_each.value in (${idList}))`,
        ),
      ),
    ))
    .orderBy(events.receivedAtMs, events.id)
    .all();
  return rows.map(reconstructEvent);
};

/** Load all attachments for a message (used by download_file tool). */
export const loadMessageAttachments = (db: DB, chatId: string, messageId: number): Attachment[] | undefined => {
  const row = db.select({ attachments: messages.attachments })
    .from(messages)
    .where(and(eq(messages.chatId, chatId), eq(messages.messageId, messageId)))
    .limit(1)
    .get();
  return row?.attachments ?? undefined;
};

/**
 * Cheap existence check used at tool boundaries to validate LLM-supplied
 * message_ids before they reach the Telegram client. The model can name any
 * integer, and a bogus id would otherwise be sent verbatim to the server from
 * react/reply_to.
 */
export const loadArchivedTopMessageId = (db: DB, chatId: string): number | undefined => {
  const row = db.select({ messageId: sql<number | null>`max(${messages.messageId})` })
    .from(messages)
    .where(eq(messages.chatId, chatId))
    .get();
  return row?.messageId ?? undefined;
};

export const messageExists = (db: DB, chatId: string, messageId: number): boolean => {
  const row = db.select({ messageId: messages.messageId })
    .from(messages)
    .where(and(eq(messages.chatId, chatId), eq(messages.messageId, messageId)))
    .limit(1)
    .get();
  return row != null;
};

// --- Background tasks storage ---

export type BackgroundTaskRow = typeof backgroundTasks.$inferSelect;

export const insertBackgroundTask = (db: DB, task: {
  sessionId: string;
  typeName: string;
  intention?: string;
  timeoutMs: number;
  params: unknown;
  startedMs: number;
}): number => {
  const result = db.insert(backgroundTasks).values({
    sessionId: task.sessionId,
    typeName: task.typeName,
    intention: task.intention ?? null,
    timeoutMs: task.timeoutMs,
    params: task.params,
    startedMs: task.startedMs,
    lastUpdatedMs: task.startedMs,
  }).run();
  return Number(result.lastInsertRowid);
};

export const loadIncompleteBackgroundTasks = (db: DB): BackgroundTaskRow[] =>
  db.select().from(backgroundTasks)
    .where(eq(backgroundTasks.completed, false))
    .all();

export const updateBackgroundTaskCheckpoint = (db: DB, id: number, checkpoint: unknown, lastUpdatedMs: number) => {
  db.update(backgroundTasks)
    .set({ checkpoint, lastUpdatedMs })
    .where(eq(backgroundTasks.id, id))
    .run();
};

export const markBackgroundTaskCompleted = (db: DB, id: number, finalSummary: string, fullOutputPath: string | null) => {
  db.update(backgroundTasks)
    .set({ completed: true, finalSummary, fullOutputPath, lastUpdatedMs: Date.now() })
    .where(eq(backgroundTasks.id, id))
    .run();
};

export const loadBackgroundTask = (db: DB, id: number): BackgroundTaskRow | undefined =>
  db.select().from(backgroundTasks)
    .where(eq(backgroundTasks.id, id))
    .get();

/** Load completed tasks for a session, newest first (for retention eviction). */
export const loadCompletedBackgroundTasks = (db: DB, sessionId: string): BackgroundTaskRow[] =>
  db.select().from(backgroundTasks)
    .where(and(eq(backgroundTasks.sessionId, sessionId), eq(backgroundTasks.completed, true)))
    .orderBy(desc(backgroundTasks.id))
    .all();

// --- Stateful primary session storage ---

export interface PrimarySessionRecord {
  chatId: string;
  generation: number;
  adapterKind: string;
  modelName: string;
  systemHash: string;
  providerSessionId: string | null;
  compactionCursorMs: number | null;
  lastFedEventId: number;
  lastFedEventMs: number;
  needsSeed: boolean;
  updatedAt: number;
}

export interface PrimarySessionEntryRecord {
  seq: number;
  modelName: string;
  entry: ConversationEntry;
}

export const loadPrimarySession = (db: DB, chatId: string): PrimarySessionRecord | null => {
  const row = db.select().from(primarySessions)
    .where(eq(primarySessions.chatId, chatId))
    .limit(1)
    .get();
  if (!row) return null;
  return {
    chatId: row.chatId,
    generation: row.generation,
    adapterKind: row.adapterKind,
    modelName: row.modelName,
    systemHash: row.systemHash,
    providerSessionId: row.providerSessionId,
    compactionCursorMs: row.compactionCursorMs,
    lastFedEventId: row.lastFedEventId,
    lastFedEventMs: row.lastFedEventMs,
    needsSeed: row.needsSeed,
    updatedAt: row.updatedAt,
  };
};

export const upsertPrimarySession = (db: DB, record: PrimarySessionRecord): void => {
  db.insert(primarySessions)
    .values(record)
    .onConflictDoUpdate({
      target: primarySessions.chatId,
      set: {
        generation: record.generation,
        adapterKind: record.adapterKind,
        modelName: record.modelName,
        systemHash: record.systemHash,
        providerSessionId: record.providerSessionId,
        compactionCursorMs: record.compactionCursorMs,
        lastFedEventId: record.lastFedEventId,
        lastFedEventMs: record.lastFedEventMs,
        needsSeed: record.needsSeed,
        updatedAt: record.updatedAt,
      },
    })
    .run();
};

export const loadPrimarySessionEntries = async (
  db: DB,
  chatId: string,
  generation: number,
): Promise<PrimarySessionEntryRecord[]> => {
  const rows = db.select().from(primarySessionEntries)
    .where(and(
      eq(primarySessionEntries.chatId, chatId),
      eq(primarySessionEntries.generation, generation),
    ))
    .orderBy(primarySessionEntries.seq, primarySessionEntries.id)
    .all();
  return await Promise.all(rows.map(async row => ({
    seq: row.seq,
    modelName: row.modelName,
    entry: await codec.parse(row.entry) as ConversationEntry,
  })));
};

export const appendPrimarySessionEntries = async (
  db: DB,
  chatId: string,
  generation: number,
  startSeq: number,
  entries: Array<{ modelName: string; entry: ConversationEntry }>,
): Promise<void> => {
  if (entries.length === 0) return;
  const serialized = await Promise.all(entries.map(item => codec.stringify(item.entry)));
  const now = Date.now();
  db.run(sql`BEGIN`);
  try {
    for (let i = 0; i < serialized.length; i++) {
      db.insert(primarySessionEntries).values({
        chatId,
        generation,
        seq: startSeq + i,
        modelName: entries[i]!.modelName,
        entry: serialized[i]!,
        createdAt: now,
      }).run();
    }
    db.run(sql`COMMIT`);
  } catch (error) {
    db.run(sql`ROLLBACK`);
    throw error;
  }
};

export const deletePrimarySessionEntriesBefore = (
  db: DB,
  chatId: string,
  generation: number,
): void => {
  db.delete(primarySessionEntries)
    .where(and(
      eq(primarySessionEntries.chatId, chatId),
      lt(primarySessionEntries.generation, generation),
    ))
    .run();
};
