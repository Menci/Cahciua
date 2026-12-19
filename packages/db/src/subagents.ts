import type {
  SubagentConfigSnapshot,
  SubagentEventPayload,
  SubagentEventRecord,
  SubagentRecord,
} from '@cahciua/contracts';
import { and, asc, eq, gte, inArray, isNull } from 'drizzle-orm';

import { inTransaction } from './client';
import type { DB } from './client';
import { subagentEvents, subagents } from './schema';

export interface CreateSubagentInput {
  agentPath: string;
  parentPath: string;
  depth: number;
  configSnapshot: SubagentConfigSnapshot;
  initialTask: string;
}

export interface UpdateSubagentPatch {
  windowSummary?: string | null;
  cursorEventId?: number;
  lastProcessedEventId?: number;
}

export interface SubagentStore {
  /** Atomically creates a live `subagents` row and its initial `agent_message` (`messageType: 'task'`) event. */
  create: (input: CreateSubagentInput) => SubagentRecord;
  update: (rowId: number, patch: UpdateSubagentPatch) => void;
  loadLive: (agentPath: string) => SubagentRecord | null;
  loadById: (rowId: number) => SubagentRecord;
  loadAllLive: () => SubagentRecord[];
  /** Releases name slots for the given row IDs while keeping their rows and event traces intact. */
  retireByIds: (rowIds: readonly number[], retiredAt: number) => void;
  retireAllLive: (retiredAt: number) => SubagentRecord[];
  /** Appends a timeline event for `rowId` and refreshes its `updated_at` timestamp atomically. */
  appendEvent: (rowId: number, payload: SubagentEventPayload) => SubagentEventRecord;
  /** Loads all events in `[fromEventId, ∞)` for `rowId` ordered strictly by `subagent_events.id`. */
  loadEventsFromId: (rowId: number, fromEventId?: number) => SubagentEventRecord[];
}

const toSubagentRecord = (row: typeof subagents.$inferSelect): SubagentRecord => ({
  id: row.id,
  chatId: row.chatId,
  agentPath: row.agentPath,
  parentPath: row.parentPath,
  depth: row.depth,
  configSnapshot: row.configSnapshot,
  initialTask: row.initialTask,
  windowSummary: row.windowSummary,
  cursorEventId: row.cursorEventId,
  lastProcessedEventId: row.lastProcessedEventId,
  retiredAt: row.retiredAt,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

export const createSubagentStore = (db: DB, chatId: string): SubagentStore => ({
  create(input: CreateSubagentInput): SubagentRecord {
    return inTransaction(db, () => {
      const now = Date.now();
      const row = db.insert(subagents).values({
        chatId,
        agentPath: input.agentPath,
        parentPath: input.parentPath,
        depth: input.depth,
        configSnapshot: input.configSnapshot,
        initialTask: input.initialTask,
        windowSummary: null,
        cursorEventId: 0,
        lastProcessedEventId: 0,
        retiredAt: null,
        createdAt: now,
        updatedAt: now,
      }).returning().get();

      db.insert(subagentEvents).values({
        chatId,
        subagentRowId: row.id,
        agentPath: input.agentPath,
        payload: {
          type: 'agent_message',
          fromAgentPath: input.parentPath,
          messageType: 'task',
          content: input.initialTask,
        },
        createdAt: now,
      }).run();

      return toSubagentRecord(row);
    });
  },

  update(rowId: number, patch: UpdateSubagentPatch): void {
    const updates: Partial<typeof subagents.$inferInsert> = {
      updatedAt: Date.now(),
    };
    if (patch.windowSummary !== undefined) updates.windowSummary = patch.windowSummary;
    if (patch.cursorEventId !== undefined) updates.cursorEventId = patch.cursorEventId;
    if (patch.lastProcessedEventId !== undefined) updates.lastProcessedEventId = patch.lastProcessedEventId;

    db.update(subagents)
      .set(updates)
      .where(and(eq(subagents.chatId, chatId), eq(subagents.id, rowId)))
      .run();
  },

  loadLive(agentPath: string): SubagentRecord | null {
    const row = db.select().from(subagents)
      .where(and(
        eq(subagents.chatId, chatId),
        eq(subagents.agentPath, agentPath),
        isNull(subagents.retiredAt),
      ))
      .limit(1)
      .get();
    return row ? toSubagentRecord(row) : null;
  },

  loadById(rowId: number): SubagentRecord {
    const row = db.select().from(subagents)
      .where(and(eq(subagents.chatId, chatId), eq(subagents.id, rowId)))
      .limit(1)
      .get();
    if (!row)
      throw new Error(`Subagent row ${rowId} not found in chat ${chatId}`);
    return toSubagentRecord(row);
  },

  loadAllLive(): SubagentRecord[] {
    const rows = db.select().from(subagents)
      .where(and(eq(subagents.chatId, chatId), isNull(subagents.retiredAt)))
      .orderBy(asc(subagents.id))
      .all();
    return rows.map(toSubagentRecord);
  },

  retireByIds(rowIds: readonly number[], retiredAt: number): void {
    db.update(subagents)
      .set({ retiredAt })
      .where(and(
        eq(subagents.chatId, chatId),
        inArray(subagents.id, [...rowIds]),
        isNull(subagents.retiredAt),
      ))
      .run();
  },

  retireAllLive(retiredAt: number): SubagentRecord[] {
    return inTransaction(db, () => {
      const liveRows = db.select().from(subagents)
        .where(and(eq(subagents.chatId, chatId), isNull(subagents.retiredAt)))
        .orderBy(asc(subagents.id))
        .all();
      if (liveRows.length === 0) return [];
      db.update(subagents)
        .set({ retiredAt })
        .where(and(eq(subagents.chatId, chatId), isNull(subagents.retiredAt)))
        .run();
      return liveRows.map(row => toSubagentRecord({ ...row, retiredAt }));
    });
  },

  appendEvent(rowId: number, payload: SubagentEventPayload): SubagentEventRecord {
    return inTransaction(db, () => {
      const now = Date.now();
      const updated = db.update(subagents)
        .set({ updatedAt: now })
        .where(and(eq(subagents.chatId, chatId), eq(subagents.id, rowId)))
        .returning({ agentPath: subagents.agentPath })
        .get();
      if (!updated)
        throw new Error(`Subagent row ${rowId} not found in chat ${chatId}`);

      const row = db.insert(subagentEvents).values({
        chatId,
        subagentRowId: rowId,
        agentPath: updated.agentPath,
        payload,
        createdAt: now,
      }).returning().get();

      return {
        id: row.id,
        chatId: row.chatId,
        subagentRowId: row.subagentRowId,
        agentPath: row.agentPath,
        payload: row.payload,
        createdAt: row.createdAt,
      };
    });
  },

  loadEventsFromId(rowId: number, fromEventId = 0): SubagentEventRecord[] {
    const rows = db.select().from(subagentEvents)
      .where(and(
        eq(subagentEvents.chatId, chatId),
        eq(subagentEvents.subagentRowId, rowId),
        gte(subagentEvents.id, fromEventId),
      ))
      .orderBy(asc(subagentEvents.id))
      .all();
    return rows.map(row => ({
      id: row.id,
      chatId: row.chatId,
      subagentRowId: row.subagentRowId,
      agentPath: row.agentPath,
      payload: row.payload,
      createdAt: row.createdAt,
    }));
  },
});
