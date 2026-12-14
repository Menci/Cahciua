import type { PlatformStore } from '@cahciua/contracts';

import { inTransaction } from './client';
import type { DB } from './client';
import {
  loadKnownChatIds,
  loadLatestChatProfile,
  loadLatestEventContent,
  loadMessageLinkPreviews,
  loadPinnedMessage,
  persistEvent,
} from './events';
import {
  loadArchivedTopMessageId,
  messageExists,
  persistMessage,
  persistMessageDelete,
  persistMessageEdit,
} from './messages';
import { findModerationAuthor, loadModerationMessageIds } from './moderation';

export const createPlatformStore = (db: DB): PlatformStore => ({
  inTransaction: fn => inTransaction(db, fn),
  messageExists: (chatId, messageId) => messageExists(db, chatId, messageId),
  persistMessage: (msg, options) => persistMessage(db, msg, options),
  persistMessageEdit: edit => persistMessageEdit(db, edit),
  persistMessageDelete: del => persistMessageDelete(db, del),
  persistEvent: event => persistEvent(db, event),
  loadKnownChatIds: () => loadKnownChatIds(db),
  loadArchivedTopMessageId: chatId => loadArchivedTopMessageId(db, chatId),
  loadLatestEventContent: (chatId, messageId) => loadLatestEventContent(db, chatId, messageId),
  loadMessageLinkPreviews: (chatId, messageId) => loadMessageLinkPreviews(db, chatId, messageId),
  loadLatestChatProfile: chatId => loadLatestChatProfile(db, chatId),
  loadPinnedMessage: (chatId, messageId) => loadPinnedMessage(db, chatId, messageId),
  findModerationAuthor: (chatId, messageId) => findModerationAuthor(db, chatId, messageId),
  loadModerationMessageIds: (chatId, userId) => loadModerationMessageIds(db, chatId, userId),
});
