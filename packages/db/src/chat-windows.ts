import type { ChatWindowRecord, TokenUsage, WindowStickerPacksSnapshot } from '@cahciua/contracts';
import { eq } from 'drizzle-orm';

import { inTransaction } from './client';
import type { DB } from './client';
import { clearCodemodeStore } from './codemode-store';
import { chatWindows, compactions } from './schema';

/**
 * Sole durable owner of a chat's active window and compaction audit log.
 * `advanceWindow` atomically increments `windowEpochId`, moves `cursorEventId`,
 * updates `summary`, and inserts the `compactions` audit row in one transaction.
 */
export interface ChatWindowStore {
  load: () => ChatWindowRecord;
  advanceLastProcessedEventId: (eventId: number) => void;
  advanceWindow: (params: {
    cursorEventId: number;
    summary: string;
    usage: TokenUsage;
    modelName: string;
  }) => ChatWindowRecord;
  /** Advances `windowEpochId`, sets `cursorEventId = nextCursorEventId`, advances `lastProcessedEventId >= nextCursorEventId - 1`, clears `summary`, and preserves `offline`. */
  clearWindow: (nextCursorEventId: number) => ChatWindowRecord;
  /** Freezes the window-start sticker packs snapshot once per window epoch if not already frozen. */
  ensureStickerPacksSnapshot: (build: () => WindowStickerPacksSnapshot) => WindowStickerPacksSnapshot;
  setOffline: () => void;
  /** Resumes online mode and atomically advances `lastProcessedEventId` past offline backlog. */
  setOnline: (skipUpToEventId: number) => void;
}

const defaultChatWindow = (chatId: string): ChatWindowRecord => ({
  chatId,
  windowEpochId: 1,
  cursorEventId: 0,
  summary: null,
  lastProcessedEventId: 0,
  stickerPacksSnapshot: null,
  offline: false,
  updatedAt: 0,
});

const toChatWindowRecord = (row: typeof chatWindows.$inferSelect): ChatWindowRecord => ({
  chatId: row.chatId,
  windowEpochId: row.windowEpochId,
  cursorEventId: row.cursorEventId,
  summary: row.summary,
  lastProcessedEventId: row.lastProcessedEventId,
  stickerPacksSnapshot: row.stickerPacksSnapshot,
  offline: row.offline,
  updatedAt: row.updatedAt,
});

export const createChatWindowStore = (db: DB, chatId: string): ChatWindowStore => {
  const load = (): ChatWindowRecord => {
    const row = db.select().from(chatWindows)
      .where(eq(chatWindows.chatId, chatId))
      .limit(1)
      .get();
    return row ? toChatWindowRecord(row) : defaultChatWindow(chatId);
  };

  const upsertWindow = (next: ChatWindowRecord): ChatWindowRecord => {
    db.insert(chatWindows)
      .values({
        chatId: next.chatId,
        windowEpochId: next.windowEpochId,
        cursorEventId: next.cursorEventId,
        summary: next.summary,
        lastProcessedEventId: next.lastProcessedEventId,
        stickerPacksSnapshot: next.stickerPacksSnapshot,
        offline: next.offline,
        updatedAt: next.updatedAt,
      })
      .onConflictDoUpdate({
        target: chatWindows.chatId,
        set: {
          windowEpochId: next.windowEpochId,
          cursorEventId: next.cursorEventId,
          summary: next.summary,
          lastProcessedEventId: next.lastProcessedEventId,
          stickerPacksSnapshot: next.stickerPacksSnapshot,
          offline: next.offline,
          updatedAt: next.updatedAt,
        },
      })
      .run();
    return next;
  };

  return {
    load,

    advanceLastProcessedEventId(eventId: number): void {
      inTransaction(db, () => {
        const current = load();
        if (eventId <= current.lastProcessedEventId) return;
        upsertWindow({
          ...current,
          lastProcessedEventId: eventId,
          updatedAt: Date.now(),
        });
      });
    },

    advanceWindow({ cursorEventId, summary, usage, modelName }): ChatWindowRecord {
      return inTransaction(db, () => {
        const current = load();
        const now = Date.now();
        const nextEpoch = current.windowEpochId + 1;
        const next = upsertWindow({
          ...current,
          windowEpochId: nextEpoch,
          cursorEventId,
          summary,
          stickerPacksSnapshot: null,
          updatedAt: now,
        });
        db.insert(compactions).values({
          chatId,
          windowEpochId: nextEpoch,
          oldCursorEventId: current.cursorEventId,
          newCursorEventId: cursorEventId,
          summary,
          modelName,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cacheReadTokens: usage.cacheReadTokens,
          cacheWriteTokens: usage.cacheWriteTokens,
          createdAt: now,
        }).run();
        return next;
      });
    },

    clearWindow(nextCursorEventId: number): ChatWindowRecord {
      return inTransaction(db, () => {
        const current = load();
        const now = Date.now();
        const nextEpoch = current.windowEpochId + 1;
        const minProcessed = Math.max(0, nextCursorEventId - 1);
        const next = upsertWindow({
          ...current,
          windowEpochId: nextEpoch,
          cursorEventId: nextCursorEventId,
          summary: null,
          lastProcessedEventId: Math.max(current.lastProcessedEventId, minProcessed),
          stickerPacksSnapshot: null,
          updatedAt: now,
        });
        clearCodemodeStore(db, chatId, 'primary');
        return next;
      });
    },

    ensureStickerPacksSnapshot(build: () => WindowStickerPacksSnapshot): WindowStickerPacksSnapshot {
      return inTransaction(db, () => {
        const current = load();
        if (current.stickerPacksSnapshot !== null) return current.stickerPacksSnapshot;
        const snapshot = build();
        upsertWindow({
          ...current,
          stickerPacksSnapshot: snapshot,
          updatedAt: Date.now(),
        });
        return snapshot;
      });
    },

    setOffline(): void {
      inTransaction(db, () => {
        const current = load();
        if (current.offline) return;
        upsertWindow({ ...current, offline: true, updatedAt: Date.now() });
      });
    },

    setOnline(skipUpToEventId: number): void {
      inTransaction(db, () => {
        const current = load();
        upsertWindow({
          ...current,
          offline: false,
          lastProcessedEventId: Math.max(current.lastProcessedEventId, skipUpToEventId),
          updatedAt: Date.now(),
        });
      });
    },
  };
};
