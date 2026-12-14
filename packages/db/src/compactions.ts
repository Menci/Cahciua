import type { CompactionMeta } from '@cahciua/contracts';
import { and, desc, eq, gt } from 'drizzle-orm';

import type { DB } from './client';
import { compactions } from './schema';

export interface CompactionRecord extends CompactionMeta {
  id: number;
  chatId: string;
}

const toCompactionRecord = (row: typeof compactions.$inferSelect): CompactionRecord => ({
  id: row.id,
  chatId: row.chatId,
  ...(row.fromSessionId != null ? { fromSessionId: row.fromSessionId } : {}),
  ...(row.toSessionId != null ? { toSessionId: row.toSessionId } : {}),
  oldCursorMs: row.oldCursorMs,
  newCursorMs: row.newCursorMs,
  summary: row.summary,
  inputTokens: row.inputTokens,
  outputTokens: row.outputTokens,
  cacheReadTokens: row.cacheReadTokens,
  cacheWriteTokens: row.cacheWriteTokens,
  createdAt: row.createdAt,
});

export const insertCompaction = (
  db: DB,
  chatId: string,
  meta: CompactionMeta,
): number => {
  const res = db.insert(compactions).values({
    chatId,
    fromSessionId: meta.fromSessionId ?? null,
    toSessionId: meta.toSessionId ?? null,
    oldCursorMs: meta.oldCursorMs,
    newCursorMs: meta.newCursorMs,
    summary: meta.summary,
    inputTokens: meta.inputTokens,
    outputTokens: meta.outputTokens,
    cacheReadTokens: meta.cacheReadTokens,
    cacheWriteTokens: meta.cacheWriteTokens,
    createdAt: meta.createdAt,
  }).run();
  return Number(res.lastInsertRowid);
};

export const persistCompaction = (
  db: DB,
  chatId: string,
  meta: Omit<CompactionMeta, 'createdAt' | 'toSessionId'> & { toSessionId: number },
): CompactionMeta => {
  const createdAt = Date.now();
  const full: CompactionMeta = { ...meta, createdAt };
  insertCompaction(db, chatId, full);
  return full;
};

export const loadLatestCompaction = (db: DB, chatId: string): CompactionRecord | null => {
  const row = db.select().from(compactions)
    .where(eq(compactions.chatId, chatId))
    .orderBy(desc(compactions.id))
    .limit(1)
    .get();
  return row ? toCompactionRecord(row) : null;
};

export const loadLatestWindowAdvanceCompaction = (db: DB, chatId: string): CompactionRecord | null => {
  const row = db.select().from(compactions)
    .where(and(
      eq(compactions.chatId, chatId),
      gt(compactions.newCursorMs, compactions.oldCursorMs),
    ))
    .orderBy(desc(compactions.id))
    .limit(1)
    .get();
  return row ? toCompactionRecord(row) : null;
};
