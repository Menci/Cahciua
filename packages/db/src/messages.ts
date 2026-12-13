import type {
  PlatformArchiveMessage,
  PlatformArchiveMessageDelete,
  PlatformArchiveMessageEdit,
  PlatformArchiveUser,
} from '@cahciua/contracts';
import { and, eq, inArray, sql } from 'drizzle-orm';

import type { DB } from './client';
import { messages, users } from './schema';

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const upsertUser = (db: DB, user: PlatformArchiveUser): void => {
  const now = new Date();
  db.insert(users)
    .values({
      id: user.id,
      firstName: user.firstName,
      lastName: user.lastName ?? null,
      username: user.username ?? null,
      isBot: user.isBot,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: users.id,
      set: {
        firstName: user.firstName,
        lastName: user.lastName ?? null,
        username: user.username ?? null,
        isBot: user.isBot,
        updatedAt: now,
      },
    })
    .run();
};

export const persistMessage = (
  db: DB,
  msg: PlatformArchiveMessage,
  options?: { synthetic?: boolean },
): void => {
  if (msg.sender) upsertUser(db, msg.sender);
  const values = {
    chatId: msg.chatId,
    messageId: msg.messageId,
    senderId: msg.sender?.id ?? null,
    date: msg.date,
    editDate: msg.editDate ?? null,
    text: msg.text ?? null,
    replyToMessageId: msg.replyToMessageId ?? null,
    attachments: msg.attachments && msg.attachments.length > 0 ? msg.attachments : null,
    raw: msg.raw,
    createdAt: new Date(),
  };
  if (options?.synthetic) {
    db.insert(messages)
      .values(values)
      .onConflictDoNothing({ target: [messages.chatId, messages.messageId] })
      .run();
    return;
  }
  db.insert(messages)
    .values(values)
    .onConflictDoUpdate({
      target: [messages.chatId, messages.messageId],
      set: {
        senderId: sql`coalesce(${msg.sender?.id ?? null}, ${messages.senderId})`,
        editDate: msg.editDate ?? null,
        text: msg.text ?? null,
        replyToMessageId: sql`coalesce(${msg.replyToMessageId ?? null}, ${messages.replyToMessageId})`,
        attachments: msg.attachments && msg.attachments.length > 0 ? msg.attachments : null,
        raw: msg.raw,
      },
    })
    .run();
};

export const persistMessageEdit = (db: DB, edit: PlatformArchiveMessageEdit): void => {
  if (edit.sender) upsertUser(db, edit.sender);
  const existing = db.select({ raw: messages.raw })
    .from(messages)
    .where(and(eq(messages.chatId, edit.chatId), eq(messages.messageId, edit.messageId)))
    .limit(1)
    .get();
  const mergedRaw = existing && isPlainObject(existing.raw) && isPlainObject(edit.raw)
    ? { ...existing.raw, ...edit.raw }
    : edit.raw;
  const attachments = edit.attachments && edit.attachments.length > 0 ? edit.attachments : null;

  const updated = db.update(messages)
    .set({
      ...(edit.sender ? { senderId: edit.sender.id } : {}),
      editDate: edit.editDate,
      text: edit.text ?? null,
      attachments,
      raw: mergedRaw,
    })
    .where(and(eq(messages.chatId, edit.chatId), eq(messages.messageId, edit.messageId)))
    .run();

  if (updated.changes === 0) {
    db.insert(messages)
      .values({
        chatId: edit.chatId,
        messageId: edit.messageId,
        senderId: edit.sender?.id ?? null,
        date: edit.editDate,
        editDate: edit.editDate,
        text: edit.text ?? null,
        replyToMessageId: null,
        attachments,
        raw: edit.raw,
        createdAt: new Date(),
      })
      .run();
  }
};

export const persistMessageDelete = (db: DB, del: PlatformArchiveMessageDelete): void => {
  if (del.messageIds.length === 0) return;
  db.update(messages)
    .set({ deletedAt: new Date(del.receivedAtMs) })
    .where(and(eq(messages.chatId, del.chatId), inArray(messages.messageId, del.messageIds)))
    .run();
};

export const messageExists = (db: DB, chatId: string, messageId: string): boolean =>
  db.select({ messageId: messages.messageId })
    .from(messages)
    .where(and(eq(messages.chatId, chatId), eq(messages.messageId, messageId)))
    .limit(1)
    .get() != null;

export const loadArchivedTopMessageId = (db: DB, chatId: string): number | undefined => {
  const row = db.select({ top: sql<number | null>`max(CAST(${messages.messageId} AS INTEGER))` })
    .from(messages)
    .where(eq(messages.chatId, chatId))
    .get();
  return row?.top ?? undefined;
};

export const loadMessageAttachments = (db: DB, chatId: string, messageId: string): unknown[] | undefined => {
  const row = db.select({ attachments: messages.attachments })
    .from(messages)
    .where(and(eq(messages.chatId, chatId), eq(messages.messageId, messageId)))
    .limit(1)
    .get();
  return row?.attachments ?? undefined;
};
