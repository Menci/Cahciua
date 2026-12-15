import type { ProbeLogRecord } from '@cahciua/contracts';
import { and, asc, eq } from 'drizzle-orm';

import type { DB } from './client';
import { probeLogs } from './schema';

export interface ProbeStore {
  persistLog: (record: Omit<ProbeLogRecord, 'chatId'>) => void;
  loadCheckpoints: (windowEpochId: number) => number[];
}

export const createProbeStore = (db: DB, chatId: string): ProbeStore => ({
  persistLog(record: Omit<ProbeLogRecord, 'chatId'>): void {
    db.insert(probeLogs).values({
      chatId,
      windowEpochId: record.windowEpochId,
      requestedAtMs: record.requestedAtMs,
      fedUpToEventId: record.fedUpToEventId,
      decision: record.decision,
      reason: record.reason ?? null,
      modelName: record.modelName,
      inputTokens: record.inputTokens,
      outputTokens: record.outputTokens,
      cacheReadTokens: record.cacheReadTokens,
      cacheWriteTokens: record.cacheWriteTokens,
      createdAt: record.createdAt,
    }).run();
  },

  loadCheckpoints(windowEpochId: number): number[] {
    const rows = db.selectDistinct({ fedUpToEventId: probeLogs.fedUpToEventId })
      .from(probeLogs)
      .where(and(eq(probeLogs.chatId, chatId), eq(probeLogs.windowEpochId, windowEpochId)))
      .orderBy(asc(probeLogs.fedUpToEventId))
      .all();
    return rows.map(r => r.fedUpToEventId).filter(id => id > 0);
  },
});
