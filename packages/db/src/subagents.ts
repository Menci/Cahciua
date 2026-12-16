import type {
  SubagentConfigSnapshot,
  SubagentEventPayload,
  SubagentEventRecord,
  SubagentRecord,
  SubagentStatus,
} from '@cahciua/contracts';
import { and, asc, desc, eq, gte, inArray } from 'drizzle-orm';

import { inTransaction } from './client';
import type { DB } from './client';
import { subagentEvents, subagents } from './schema';

export interface CreateSubagentInput {
  subagentId: string;
  preset?: string | null;
  configSnapshot: SubagentConfigSnapshot;
  task: string;
  context?: string | null;
  expectedOutput?: string | null;
}

export interface UpdateSubagentPatch {
  status?: SubagentStatus;
  windowSummary?: string | null;
  errorMessage?: string | null;
  cursorEventId?: number;
  lastProcessedEventId?: number;
  finalizedAt?: number | null;
}

export interface SubagentStore {
  /** Atomically creates the `subagents` row (`status = 'active'`) and its initial `{ type: 'start' }` event. */
  create: (input: CreateSubagentInput) => SubagentRecord;
  update: (subagentId: string, patch: UpdateSubagentPatch) => void;
  load: (subagentId: string) => SubagentRecord | null;
  loadByStatuses: (statuses: readonly SubagentStatus[]) => SubagentRecord[];
  loadRecent: (limit?: number) => SubagentRecord[];
  nextSubagentId: () => string;
  appendEvent: (subagentId: string, payload: SubagentEventPayload) => SubagentEventRecord;
  /** Loads all events in `[fromEventId, ∞)` ordered strictly by `subagent_events.id`. */
  loadEventsFromId: (subagentId: string, fromEventId?: number) => SubagentEventRecord[];
}

const SUBAGENT_ID_PATTERN = /^sa-(\d+)$/;

const toSubagentRecord = (row: typeof subagents.$inferSelect): SubagentRecord => {
  const base = {
    chatId: row.chatId,
    subagentId: row.subagentId,
    preset: row.preset,
    configSnapshot: row.configSnapshot,
    task: row.task,
    context: row.context,
    expectedOutput: row.expectedOutput,
    windowSummary: row.windowSummary,
    cursorEventId: row.cursorEventId,
    lastProcessedEventId: row.lastProcessedEventId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
  if (row.status === 'active') {
    if (row.errorMessage != null)
      throw new Error(`Corrupt active subagent row ${row.chatId}/${row.subagentId}`);
    return {
      ...base,
      status: 'active',
      errorMessage: null,
      finalizedAt: null,
    };
  }
  if (row.status === 'failed') {
    if (!row.errorMessage || row.finalizedAt == null)
      throw new Error(`Corrupt failed subagent row ${row.chatId}/${row.subagentId}`);
    return {
      ...base,
      status: 'failed',
      errorMessage: row.errorMessage,
      finalizedAt: row.finalizedAt,
    };
  }
  if (row.finalizedAt == null)
    throw new Error(`Corrupt ${row.status} subagent row ${row.chatId}/${row.subagentId}`);
  return {
    ...base,
    status: row.status,
    errorMessage: null,
    finalizedAt: row.finalizedAt,
  };
};

export const createSubagentStore = (db: DB, chatId: string): SubagentStore => ({
  create(input: CreateSubagentInput): SubagentRecord {
    return inTransaction(db, () => {
      const now = Date.now();
      const row = db.insert(subagents).values({
        chatId,
        subagentId: input.subagentId,
        status: 'active',
        preset: input.preset ?? null,
        configSnapshot: input.configSnapshot,
        task: input.task,
        context: input.context ?? null,
        expectedOutput: input.expectedOutput ?? null,
        windowSummary: null,
        errorMessage: null,
        cursorEventId: 0,
        lastProcessedEventId: 0,
        createdAt: now,
        updatedAt: now,
        finalizedAt: null,
      }).returning().get();

      db.insert(subagentEvents).values({
        chatId,
        subagentId: input.subagentId,
        payload: { type: 'start' },
        createdAt: now,
      }).run();

      return toSubagentRecord(row);
    });
  },

  update(subagentId: string, patch: UpdateSubagentPatch): void {
    const updates: Partial<typeof subagents.$inferInsert> = {
      updatedAt: Date.now(),
    };
    if (patch.status !== undefined) updates.status = patch.status;
    if (patch.windowSummary !== undefined) updates.windowSummary = patch.windowSummary;
    if (patch.errorMessage !== undefined) updates.errorMessage = patch.errorMessage;
    if (patch.cursorEventId !== undefined) updates.cursorEventId = patch.cursorEventId;
    if (patch.lastProcessedEventId !== undefined) updates.lastProcessedEventId = patch.lastProcessedEventId;
    if (patch.finalizedAt !== undefined) updates.finalizedAt = patch.finalizedAt;

    db.update(subagents)
      .set(updates)
      .where(and(eq(subagents.chatId, chatId), eq(subagents.subagentId, subagentId)))
      .run();
  },

  load(subagentId: string): SubagentRecord | null {
    const row = db.select().from(subagents)
      .where(and(eq(subagents.chatId, chatId), eq(subagents.subagentId, subagentId)))
      .limit(1)
      .get();
    return row ? toSubagentRecord(row) : null;
  },

  loadByStatuses(statuses: readonly SubagentStatus[]): SubagentRecord[] {
    if (statuses.length === 0) return [];
    const rows = db.select().from(subagents)
      .where(and(eq(subagents.chatId, chatId), inArray(subagents.status, [...statuses])))
      .orderBy(asc(subagents.id))
      .all();
    return rows.map(toSubagentRecord);
  },

  loadRecent(limit = 20): SubagentRecord[] {
    const rows = db.select().from(subagents)
      .where(eq(subagents.chatId, chatId))
      .orderBy(desc(subagents.updatedAt), desc(subagents.id))
      .limit(limit)
      .all();
    return rows.map(toSubagentRecord);
  },

  nextSubagentId(): string {
    const rows = db.select({ subagentId: subagents.subagentId })
      .from(subagents)
      .where(eq(subagents.chatId, chatId))
      .all();
    let maxNum = 0;
    for (const row of rows) {
      const match = SUBAGENT_ID_PATTERN.exec(row.subagentId);
      if (!match) continue;
      const num = Number(match[1]);
      if (num > maxNum) maxNum = num;
    }
    return `sa-${maxNum + 1}`;
  },

  appendEvent(subagentId: string, payload: SubagentEventPayload): SubagentEventRecord {
    const now = Date.now();
    const row = db.insert(subagentEvents).values({
      chatId,
      subagentId,
      payload,
      createdAt: now,
    }).returning().get();
    return {
      id: row.id,
      chatId: row.chatId,
      subagentId: row.subagentId,
      payload: row.payload,
      createdAt: row.createdAt,
    };
  },

  loadEventsFromId(subagentId: string, fromEventId = 0): SubagentEventRecord[] {
    const rows = db.select().from(subagentEvents)
      .where(and(
        eq(subagentEvents.chatId, chatId),
        eq(subagentEvents.subagentId, subagentId),
        gte(subagentEvents.id, fromEventId),
      ))
      .orderBy(asc(subagentEvents.id))
      .all();
    return rows.map(row => ({
      id: row.id,
      chatId: row.chatId,
      subagentId: row.subagentId,
      payload: row.payload,
      createdAt: row.createdAt,
    }));
  },
});
