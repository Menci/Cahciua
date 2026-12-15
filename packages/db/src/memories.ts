import type { MemoryStore } from '@cahciua/contracts';
import { and, desc, eq, lt, sql } from 'drizzle-orm';

import { inTransaction } from './client';
import type { DB } from './client';
import { chatMemoryRevisions, events, userMemoryRevisions } from './schema';

export const loadLatestUserMemoryRevisionId = (db: DB, userId: string): number | null => {
  const row = db.select({ id: userMemoryRevisions.id })
    .from(userMemoryRevisions)
    .where(eq(userMemoryRevisions.userId, userId))
    .orderBy(desc(userMemoryRevisions.id))
    .limit(1)
    .get();
  return row ? row.id : null;
};

export const loadLatestUserMemory = (db: DB, userId: string): string => {
  const row = db.select({ content: userMemoryRevisions.content })
    .from(userMemoryRevisions)
    .where(eq(userMemoryRevisions.userId, userId))
    .orderBy(desc(userMemoryRevisions.id))
    .limit(1)
    .get();
  return row?.content ?? '';
};

export const loadUserMemoryByRevision = (db: DB, revisionId: number): string | null => {
  const row = db.select({ content: userMemoryRevisions.content })
    .from(userMemoryRevisions)
    .where(eq(userMemoryRevisions.id, revisionId))
    .get();
  return row ? row.content : null;
};

export const saveUserMemory = (
  db: DB,
  userId: string,
  content: string,
): { readonly revisionId: number; readonly changed: boolean } =>
  inTransaction(db, () => {
    const latest = db.select({ id: userMemoryRevisions.id, content: userMemoryRevisions.content })
      .from(userMemoryRevisions)
      .where(eq(userMemoryRevisions.userId, userId))
      .orderBy(desc(userMemoryRevisions.id))
      .limit(1)
      .get();
    if ((latest?.content ?? '') === content)
      return { revisionId: latest?.id ?? 0, changed: false };

    const res = db.insert(userMemoryRevisions).values({
      userId,
      content,
      createdAt: Date.now(),
    }).run();
    return { revisionId: Number(res.lastInsertRowid), changed: true };
  });

export const loadLatestChatMemory = (db: DB, chatId: string): string => {
  const row = db.select({ content: chatMemoryRevisions.content })
    .from(chatMemoryRevisions)
    .where(eq(chatMemoryRevisions.chatId, chatId))
    .orderBy(desc(chatMemoryRevisions.id))
    .limit(1)
    .get();
  return row?.content ?? '';
};

export const loadChatMemoryBeforeEventId = (
  db: DB,
  chatId: string,
  beforeEventId: number,
): string | undefined => {
  if (beforeEventId <= 0) return undefined;
  const row = db.select({ content: chatMemoryRevisions.content })
    .from(chatMemoryRevisions)
    .where(and(
      eq(chatMemoryRevisions.chatId, chatId),
      lt(chatMemoryRevisions.afterEventId, beforeEventId),
    ))
    .orderBy(desc(chatMemoryRevisions.id))
    .limit(1)
    .get();
  return row && row.content.length > 0 ? row.content : undefined;
};

export const saveChatMemory = (
  db: DB,
  chatId: string,
  content: string,
): { readonly revisionId: number; readonly changed: boolean } =>
  inTransaction(db, () => {
    const latest = db.select({ id: chatMemoryRevisions.id, content: chatMemoryRevisions.content })
      .from(chatMemoryRevisions)
      .where(eq(chatMemoryRevisions.chatId, chatId))
      .orderBy(desc(chatMemoryRevisions.id))
      .limit(1)
      .get();
    if ((latest?.content ?? '') === content)
      return { revisionId: latest?.id ?? 0, changed: false };

    const latestEvent = db.select({ latestId: sql<number | null>`max(${events.id})` })
      .from(events)
      .where(eq(events.chatId, chatId))
      .get();
    const afterEventId = (latestEvent?.latestId ?? 0) + 1;

    const res = db.insert(chatMemoryRevisions).values({
      chatId,
      afterEventId,
      content,
      createdAt: Date.now(),
    }).run();
    return { revisionId: Number(res.lastInsertRowid), changed: true };
  });

export const createMemoryStore = (db: DB, chatId: string): MemoryStore => ({
  readUser: userId => loadLatestUserMemory(db, userId),
  saveUser: (userId, content) => saveUserMemory(db, userId, content),
  lookupUserRevision: revisionId => loadUserMemoryByRevision(db, revisionId),
  readChat: () => loadLatestChatMemory(db, chatId),
  saveChat: content => saveChatMemory(db, chatId, content),
  loadChatBeforeEventId: beforeEventId => loadChatMemoryBeforeEventId(db, chatId, beforeEventId),
});
