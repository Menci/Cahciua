import type { AgentSessionRecord } from '@cahciua/contracts';
import type { ConversationEntry } from '@cahciua/llm';
import { and, desc, eq, sql } from 'drizzle-orm';

import { inTransaction } from './client';
import type { DB } from './client';
import { entryCodec } from './codec';
import { agentSessionEntries, agentSessions } from './schema';

export interface AgentSessionEntryRecord {
  modelName: string;
  entry: ConversationEntry;
}

export type CreateAgentSessionInput = Omit<AgentSessionRecord, 'id' | 'active' | 'createdAt' | 'updatedAt'>;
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
    const res = db.insert(agentSessions).values({
      ...init,
      active: true,
      createdAt: now,
      updatedAt: now,
    }).run();
    return {
      ...init,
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

export const loadAgentSessionEntries = async (db: DB, sessionId: number): Promise<AgentSessionEntryRecord[]> => {
  const rows = db.select().from(agentSessionEntries)
    .where(eq(agentSessionEntries.sessionId, sessionId))
    .orderBy(agentSessionEntries.seq, agentSessionEntries.id)
    .all();
  return await Promise.all(rows.map(async row => ({
    modelName: row.modelName,
    entry: await entryCodec.parse(row.entry) as ConversationEntry,
  })));
};

export const appendAgentSessionEntries = async (
  db: DB,
  sessionId: number,
  batch: AgentSessionEntryRecord[],
): Promise<void> => {
  if (batch.length === 0) return;
  const serialized = await Promise.all(batch.map(item => entryCodec.stringify(item.entry)));
  const now = Date.now();
  inTransaction(db, () => {
    const row = db.select({ maxSeq: sql<number | null>`max(${agentSessionEntries.seq})` })
      .from(agentSessionEntries)
      .where(eq(agentSessionEntries.sessionId, sessionId))
      .get();
    const startSeq = row?.maxSeq != null ? row.maxSeq + 1 : 0;
    for (let i = 0; i < serialized.length; i++) {
      db.insert(agentSessionEntries).values({
        sessionId,
        seq: startSeq + i,
        modelName: batch[i]!.modelName,
        entry: serialized[i]!,
        createdAt: now,
      }).run();
    }
  });
};
