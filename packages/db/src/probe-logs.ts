import type { ProbeLogRecord } from '@cahciua/contracts';
import { and, desc, eq, gt, gte, inArray, sql } from 'drizzle-orm';

import type { DB } from './client';
import { agentSessions, probeLogs } from './schema';

export const persistProbeLog = (db: DB, record: ProbeLogRecord): void => {
  db.insert(probeLogs).values({
    chatId: record.chatId,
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
};

export const loadProbeCheckpoints = (db: DB, chatId: string, sinceMs: number): number[] =>
  db.selectDistinct({ fedUpToEventId: probeLogs.fedUpToEventId })
    .from(probeLogs)
    .where(and(
      eq(probeLogs.chatId, chatId),
      gte(probeLogs.requestedAtMs, sinceMs),
      gt(probeLogs.fedUpToEventId, 0),
    ))
    .orderBy(probeLogs.fedUpToEventId)
    .all()
    .map(r => r.fedUpToEventId);

export const loadLatestProcessedEventId = (db: DB, chatId: string): number => {
  const sessionRow = db.select({ maxId: sql<number | null>`max(${agentSessions.lastFedEventId})` })
    .from(agentSessions)
    .where(eq(agentSessions.chatId, chatId))
    .get();
  const probeRow = db.select({ maxId: sql<number | null>`max(${probeLogs.fedUpToEventId})` })
    .from(probeLogs)
    .where(eq(probeLogs.chatId, chatId))
    .get();
  return Math.max(sessionRow?.maxId ?? 0, probeRow?.maxId ?? 0);
};

export const loadLatestActivatedProbeDecision = (db: DB, chatId: string): 'send_message' | 'any' | null => {
  const row = db.select({ decision: probeLogs.decision })
    .from(probeLogs)
    .where(and(eq(probeLogs.chatId, chatId), inArray(probeLogs.decision, ['send_message', 'any'])))
    .orderBy(desc(probeLogs.id))
    .limit(1)
    .get();
  if (!row) return null;
  if (row.decision !== 'send_message' && row.decision !== 'any')
    throw new Error(`Unexpected activated probe decision: ${row.decision}`);
  return row.decision;
};
