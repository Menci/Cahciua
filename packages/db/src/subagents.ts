import type { SubagentInboxMessage, SubagentRecord } from '@cahciua/contracts';
import { and, desc, eq, gt, inArray, isNotNull, isNull, lte, sql } from 'drizzle-orm';

import type { DB } from './client';
import { subagentMessages, subagents } from './schema';

export type ActiveSubagentRecord = SubagentRecord & { status: 'running' | 'idle' };

export type CreateSubagentInput = Omit<
  SubagentRecord,
  'id' | 'errorMessage' | 'compactedUpToMessageId' | 'createdAt' | 'updatedAt' | 'finalizedAt'
>;

export type UpdateSubagentPatch = Partial<Pick<
  SubagentRecord,
  'status' | 'errorMessage' | 'compactedUpToMessageId' | 'finalizedAt'
>>;

export type InsertSubagentMessageInput = Omit<
  SubagentInboxMessage,
  'id' | 'createdAt' | 'deliveredAt'
>;

export const createSubagentRecord = (db: DB, input: CreateSubagentInput): SubagentRecord => {
  const now = Date.now();
  const res = db.insert(subagents).values({
    chatId: input.chatId,
    subagentId: input.subagentId,
    status: input.status,
    preset: input.preset,
    backend: input.backend,
    configSnapshot: input.configSnapshot,
    task: input.task,
    context: input.context,
    expectedOutput: input.expectedOutput,
    errorMessage: null,
    compactedUpToMessageId: null,
    createdAt: now,
    updatedAt: now,
    finalizedAt: null,
  }).run();
  return {
    id: Number(res.lastInsertRowid),
    chatId: input.chatId,
    subagentId: input.subagentId,
    status: input.status,
    preset: input.preset,
    backend: input.backend,
    configSnapshot: input.configSnapshot,
    task: input.task,
    context: input.context,
    expectedOutput: input.expectedOutput,
    errorMessage: null,
    compactedUpToMessageId: null,
    createdAt: now,
    updatedAt: now,
    finalizedAt: null,
  };
};

export const updateSubagentRecord = (
  db: DB,
  chatId: string,
  subagentId: string,
  patch: UpdateSubagentPatch,
): void => {
  db.update(subagents)
    .set({ ...patch, updatedAt: Date.now() })
    .where(and(eq(subagents.chatId, chatId), eq(subagents.subagentId, subagentId)))
    .run();
};

export const loadSubagent = (db: DB, chatId: string, subagentId: string): SubagentRecord | null =>
  db.select().from(subagents)
    .where(and(eq(subagents.chatId, chatId), eq(subagents.subagentId, subagentId)))
    .limit(1)
    .get() ?? null;

export const loadRunningSubagents = (db: DB, chatId: string): SubagentRecord[] =>
  db.select().from(subagents)
    .where(and(eq(subagents.chatId, chatId), eq(subagents.status, 'running')))
    .orderBy(subagents.id)
    .all();

export const loadActiveSubagents = (db: DB, chatId: string): ActiveSubagentRecord[] =>
  db.select().from(subagents)
    .where(and(
      eq(subagents.chatId, chatId),
      inArray(subagents.status, ['running', 'idle']),
    ))
    .orderBy(subagents.id)
    .all() as ActiveSubagentRecord[];

export const loadRecentSubagents = (db: DB, chatId: string, limit = 20): SubagentRecord[] => {
  const active = loadActiveSubagents(db, chatId);
  const remaining = Math.max(0, limit - active.length);
  if (remaining === 0) return active;
  const terminal = db.select().from(subagents)
    .where(and(
      eq(subagents.chatId, chatId),
      inArray(subagents.status, ['finalized', 'killed', 'failed']),
    ))
    .orderBy(desc(subagents.updatedAt), desc(subagents.id))
    .limit(remaining)
    .all();
  return [...active, ...terminal];
};

export const loadSubagentIds = (db: DB, chatId: string): string[] =>
  db.select({ subagentId: subagents.subagentId })
    .from(subagents)
    .where(eq(subagents.chatId, chatId))
    .all()
    .map(row => row.subagentId);

export const insertSubagentMessage = (
  db: DB,
  input: InsertSubagentMessageInput,
): SubagentInboxMessage => {
  const now = Date.now();
  const res = db.insert(subagentMessages).values({
    chatId: input.chatId,
    subagentId: input.subagentId,
    messageType: input.messageType,
    content: input.content,
    createdAt: now,
    deliveredAt: null,
  }).run();
  return {
    id: Number(res.lastInsertRowid),
    chatId: input.chatId,
    subagentId: input.subagentId,
    messageType: input.messageType,
    content: input.content,
    createdAt: now,
    deliveredAt: null,
  };
};

export const loadSubagentMessages = (
  db: DB,
  chatId: string,
  subagentId: string,
  afterMessageId?: number,
): SubagentInboxMessage[] => {
  const cond = afterMessageId != null && afterMessageId > 0
    ? and(
        eq(subagentMessages.chatId, chatId),
        eq(subagentMessages.subagentId, subagentId),
        gt(subagentMessages.id, afterMessageId),
      )
    : and(
        eq(subagentMessages.chatId, chatId),
        eq(subagentMessages.subagentId, subagentId),
      );
  return db.select().from(subagentMessages)
    .where(cond)
    .orderBy(subagentMessages.id)
    .all();
};

export const loadPendingSubagentMessages = (
  db: DB,
  chatId: string,
  subagentId: string,
): SubagentInboxMessage[] =>
  db.select().from(subagentMessages)
    .where(and(
      eq(subagentMessages.chatId, chatId),
      eq(subagentMessages.subagentId, subagentId),
      isNull(subagentMessages.deliveredAt),
    ))
    .orderBy(subagentMessages.id)
    .all();

export const loadLatestDeliveredSubagentMessageId = (
  db: DB,
  chatId: string,
  subagentId: string,
): number => {
  const row = db.select({ maxId: sql<number | null>`max(${subagentMessages.id})` })
    .from(subagentMessages)
    .where(and(
      eq(subagentMessages.chatId, chatId),
      eq(subagentMessages.subagentId, subagentId),
      isNotNull(subagentMessages.deliveredAt),
    ))
    .get();
  return row?.maxId ?? 0;
};

export const markSubagentMessagesDeliveredUpTo = (
  db: DB,
  chatId: string,
  subagentId: string,
  upToMessageId: number,
): void => {
  db.update(subagentMessages)
    .set({ deliveredAt: Date.now() })
    .where(and(
      eq(subagentMessages.chatId, chatId),
      eq(subagentMessages.subagentId, subagentId),
      lte(subagentMessages.id, upToMessageId),
      isNull(subagentMessages.deliveredAt),
    ))
    .run();
};
