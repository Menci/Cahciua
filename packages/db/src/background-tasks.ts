import { and, desc, eq } from 'drizzle-orm';

import type { DB } from './client';
import { backgroundTasks } from './schema';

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
  db.select().from(backgroundTasks).where(eq(backgroundTasks.completed, false)).all();

export const updateBackgroundTaskCheckpoint = (
  db: DB,
  id: number,
  checkpoint: unknown,
  lastUpdatedMs: number,
): void => {
  db.update(backgroundTasks).set({ checkpoint, lastUpdatedMs }).where(eq(backgroundTasks.id, id)).run();
};

export const markBackgroundTaskCompleted = (
  db: DB,
  id: number,
  finalSummary: string,
  fullOutputPath: string | null,
): void => {
  db.update(backgroundTasks)
    .set({ completed: true, finalSummary, fullOutputPath, lastUpdatedMs: Date.now() })
    .where(eq(backgroundTasks.id, id))
    .run();
};

export const loadBackgroundTask = (db: DB, id: number): BackgroundTaskRow | undefined =>
  db.select().from(backgroundTasks).where(eq(backgroundTasks.id, id)).limit(1).get();

export const loadCompletedBackgroundTasks = (db: DB, sessionId: string): BackgroundTaskRow[] =>
  db.select().from(backgroundTasks)
    .where(and(eq(backgroundTasks.sessionId, sessionId), eq(backgroundTasks.completed, true)))
    .orderBy(desc(backgroundTasks.lastUpdatedMs))
    .all();
