import type { AgentActivationAction, AgentSessionRecord } from '@cahciua/contracts';
import { and, desc, eq, sql } from 'drizzle-orm';

import { inTransaction } from './client';
import type { DB } from './client';
import { agentSessionEntries, agentSessions } from './schema';

export interface AgentSessionEntryRecord {
  modelName: string;
  entry: Record<string, unknown>;
}

export type CreateAgentSessionInput =
  Omit<AgentSessionRecord, 'id' | 'active' | 'activationAction' | 'activeImageCount' | 'createdAt' | 'updatedAt'> & {
    activationAction?: AgentActivationAction | null;
    activeImageCount?: number;
  };
export type UpdateAgentSessionPatch = Partial<Omit<AgentSessionRecord, 'id' | 'chatId' | 'role' | 'createdAt' | 'updatedAt'>>;

export const loadActiveAgentSession = (db: DB, chatId: string, role = 'primary'): AgentSessionRecord | null =>
  db.select().from(agentSessions)
    .where(and(
      eq(agentSessions.chatId, chatId),
      eq(agentSessions.role, role),
      eq(agentSessions.active, true),
    ))
    .orderBy(desc(agentSessions.id))
    .limit(1)
    .get() ?? null;

export const createAgentSessionRecord = (
  db: DB,
  init: CreateAgentSessionInput,
): AgentSessionRecord =>
  inTransaction(db, () => {
    const now = Date.now();
    db.update(agentSessions)
      .set({ active: false, updatedAt: now })
      .where(and(
        eq(agentSessions.chatId, init.chatId),
        eq(agentSessions.role, init.role),
        eq(agentSessions.active, true),
      ))
      .run();
    const activationAction = init.activationAction ?? null;
    const activeImageCount = init.activeImageCount ?? 0;
    const res = db.insert(agentSessions).values({
      ...init,
      activationAction,
      activeImageCount,
      active: true,
      createdAt: now,
      updatedAt: now,
    }).run();
    return {
      ...init,
      activationAction,
      activeImageCount,
      id: Number(res.lastInsertRowid),
      active: true,
      createdAt: now,
      updatedAt: now,
    };
  });

export const updateAgentSessionRecord = (
  db: DB,
  id: number,
  patch: UpdateAgentSessionPatch,
): void => {
  db.update(agentSessions)
    .set({ ...patch, updatedAt: Date.now() })
    .where(eq(agentSessions.id, id))
    .run();
};

export const loadAgentSessionEntries = (db: DB, sessionId: number): AgentSessionEntryRecord[] =>
  db.select({
    modelName: agentSessionEntries.modelName,
    entry: agentSessionEntries.entry,
  }).from(agentSessionEntries)
    .where(eq(agentSessionEntries.sessionId, sessionId))
    .orderBy(agentSessionEntries.seq, agentSessionEntries.id)
    .all();

export const appendAgentSessionEntries = (
  db: DB,
  sessionId: number,
  batch: AgentSessionEntryRecord[],
): void => {
  if (batch.length === 0) return;
  const now = Date.now();
  inTransaction(db, () => {
    const row = db.select({ maxSeq: sql<number | null>`max(${agentSessionEntries.seq})` })
      .from(agentSessionEntries)
      .where(eq(agentSessionEntries.sessionId, sessionId))
      .get();
    const startSeq = row?.maxSeq != null ? row.maxSeq + 1 : 0;
    for (let i = 0; i < batch.length; i++) {
      const item = batch[i]!;
      db.insert(agentSessionEntries).values({
        sessionId,
        seq: startSeq + i,
        modelName: item.modelName,
        entry: item.entry,
        createdAt: now,
      }).run();
    }
  });
};
