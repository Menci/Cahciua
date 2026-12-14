import { eq, sql } from 'drizzle-orm';

import type { DB } from './client';
import { chatSettings } from './schema';

export const isChatOffline = (db: DB, chatId: string): boolean =>
  db.select({ offline: chatSettings.offline })
    .from(chatSettings)
    .where(eq(chatSettings.chatId, chatId))
    .get()?.offline ?? false;

export const setChatOffline = (db: DB, chatId: string, offline: boolean): void => {
  const updatedAt = Date.now();
  db.insert(chatSettings)
    .values({ chatId, offline, updatedAt })
    .onConflictDoUpdate({
      target: chatSettings.chatId,
      set: { offline, updatedAt },
    })
    .run();
};

export const loadChatLastProcessedEventId = (db: DB, chatId: string): number =>
  db.select({ lastProcessedEventId: chatSettings.lastProcessedEventId })
    .from(chatSettings)
    .where(eq(chatSettings.chatId, chatId))
    .get()?.lastProcessedEventId ?? 0;

export const advanceChatLastProcessedEventId = (db: DB, chatId: string, eventId: number): void => {
  const clamped = Math.max(0, Math.trunc(eventId));
  const updatedAt = Date.now();
  db.insert(chatSettings)
    .values({ chatId, lastProcessedEventId: clamped, updatedAt })
    .onConflictDoUpdate({
      target: chatSettings.chatId,
      set: {
        lastProcessedEventId: sql`max(${chatSettings.lastProcessedEventId}, ${clamped})`,
        updatedAt,
      },
    })
    .run();
};
