import type {
  AgentSessionRecord,
  AgentSessionRole,
  AgentSessionStore,
  AgentStepLogInput,
  CreateAgentSessionInput,
  UpdateAgentSessionPatch,
} from '@cahciua/contracts';
import { and, asc, eq } from 'drizzle-orm';

import { inTransaction } from './client';
import type { DB } from './client';
import { agentSessionChunks, agentSessions, agentSteps } from './schema';

export type { AgentSessionStore, CreateAgentSessionInput, UpdateAgentSessionPatch };

const toAgentSessionRecord = (row: typeof agentSessions.$inferSelect): AgentSessionRecord => ({
  id: row.id,
  chatId: row.chatId,
  role: row.role,
  backendKind: row.backendKind,
  modelName: row.modelName,
  systemHash: row.systemHash,
  backendState: row.backendState,
  lastFedCursor: row.lastFedCursor,
  lastInputTokens: row.lastInputTokens,
  activeImageCount: row.activeImageCount,
  stepCount: row.stepCount,
  turnState: row.turnState,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

export const createAgentSessionStore = (
  db: DB,
  chatId: string,
  role: AgentSessionRole = 'primary',
): AgentSessionStore => ({
  load(): AgentSessionRecord | null {
    const row = db.select().from(agentSessions)
      .where(and(eq(agentSessions.chatId, chatId), eq(agentSessions.role, role)))
      .limit(1)
      .get();
    return row ? toAgentSessionRecord(row) : null;
  },

  replace(input: CreateAgentSessionInput): AgentSessionRecord {
    return inTransaction(db, () => {
      db.delete(agentSessions)
        .where(and(eq(agentSessions.chatId, chatId), eq(agentSessions.role, role)))
        .run();
      const now = Date.now();
      const inserted = db.insert(agentSessions).values({
        chatId,
        role,
        backendKind: input.backendKind,
        modelName: input.modelName,
        systemHash: input.systemHash,
        backendState: input.backendState ?? null,
        lastFedCursor: input.lastFedCursor ?? 0,
        lastInputTokens: input.lastInputTokens ?? 0,
        activeImageCount: input.activeImageCount ?? 0,
        stepCount: input.stepCount ?? 0,
        turnState: input.turnState ?? { status: 'idle' },
        createdAt: now,
        updatedAt: now,
      }).returning().get();
      return toAgentSessionRecord(inserted);
    });
  },

  clear(): void {
    db.delete(agentSessions)
      .where(and(eq(agentSessions.chatId, chatId), eq(agentSessions.role, role)))
      .run();
  },

  update(sessionId: number, patch: UpdateAgentSessionPatch): void {
    const updates: Partial<typeof agentSessions.$inferInsert> = {
      updatedAt: Date.now(),
    };
    if (patch.backendState !== undefined) updates.backendState = patch.backendState;
    if (patch.lastFedCursor !== undefined) updates.lastFedCursor = patch.lastFedCursor;
    if (patch.lastInputTokens !== undefined) updates.lastInputTokens = patch.lastInputTokens;
    if (patch.activeImageCount !== undefined) updates.activeImageCount = patch.activeImageCount;
    if (patch.stepCount !== undefined) updates.stepCount = patch.stepCount;
    if (patch.turnState !== undefined) updates.turnState = patch.turnState;

    db.update(agentSessions)
      .set(updates)
      .where(and(
        eq(agentSessions.id, sessionId),
        eq(agentSessions.chatId, chatId),
        eq(agentSessions.role, role),
      ))
      .run();
  },

  loadChunks(sessionId: number): string[] {
    const rows = db.select({ payload: agentSessionChunks.payload })
      .from(agentSessionChunks)
      .where(eq(agentSessionChunks.sessionId, sessionId))
      .orderBy(asc(agentSessionChunks.id))
      .all();
    return rows.map(row => row.payload);
  },

  appendChunks(sessionId: number, chunks: readonly string[]): void {
    if (chunks.length === 0) return;
    inTransaction(db, () => {
      const now = Date.now();
      for (const payload of chunks) {
        db.insert(agentSessionChunks).values({
          sessionId,
          payload,
          createdAt: now,
        }).run();
      }
    });
  },

  recordStep(input: AgentStepLogInput): void {
    db.insert(agentSteps).values({
      chatId,
      role,
      backendKind: input.backendKind,
      modelName: input.modelName,
      requestedAtMs: input.requestedAtMs,
      durationMs: input.durationMs,
      fedUpToCursor: input.fedUpToCursor,
      text: input.text,
      reasoning: input.reasoning ?? null,
      toolCalls: [...input.toolCalls],
      inputTokens: input.inputTokens,
      outputTokens: input.outputTokens,
      cacheReadTokens: input.cacheReadTokens,
      cacheWriteTokens: input.cacheWriteTokens,
      createdAt: input.createdAt,
    }).run();
  },

  inTransaction: fn => inTransaction(db, fn),
});
