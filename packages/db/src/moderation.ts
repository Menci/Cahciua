import { and, eq, inArray, isNotNull } from 'drizzle-orm';

import type { DB } from './client';
import { events } from './schema';

export const findModerationAuthor = (
  db: DB,
  chatId: string,
  messageId: string,
): { userId: string } | undefined => {
  const row = db.select({ senderId: events.senderId })
    .from(events)
    .where(and(
      eq(events.chatId, chatId),
      eq(events.messageId, messageId),
      inArray(events.type, ['message', 'edit']),
      isNotNull(events.senderId),
    ))
    .orderBy(events.id)
    .limit(1)
    .get();
  return row?.senderId ? { userId: row.senderId } : undefined;
};

export const loadModerationMessageIds = (db: DB, chatId: string, userId: string): string[] =>
  db.selectDistinct({ messageId: events.messageId })
    .from(events)
    .where(and(
      eq(events.chatId, chatId),
      eq(events.senderId, userId),
      inArray(events.type, ['message', 'edit']),
      isNotNull(events.messageId),
    ))
    .all()
    .map(row => row.messageId)
    .filter((id): id is string => id != null);
