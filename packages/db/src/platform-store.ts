import type { PlatformStore } from '@cahciua/contracts';

import type { DB } from './client';
import {
  loadForwardSource,
  loadKnownChatIds,
  loadLatestChatProfile,
  loadLatestEventContent,
  loadMessageLinkPreviews,
  loadPinnedMessage,
  loadTopMessageId,
  messageExists,
  persistEvent,
} from './events';
import { findModerationAuthor, loadModerationMessageIds } from './moderation';

export const createPlatformStore = (db: DB): PlatformStore => ({
  messageExists: (chatId, messageId) => messageExists(db, chatId, messageId),
  persistEvent: event => persistEvent(db, event),
  loadKnownChatIds: () => loadKnownChatIds(db),
  loadTopMessageId: chatId => loadTopMessageId(db, chatId),
  loadLatestEventContent: (chatId, messageId) => loadLatestEventContent(db, chatId, messageId),
  loadForwardSource: (chatId, messageId) => loadForwardSource(db, chatId, messageId),
  loadMessageLinkPreviews: (chatId, messageId) => loadMessageLinkPreviews(db, chatId, messageId),
  loadLatestChatProfile: chatId => loadLatestChatProfile(db, chatId),
  loadPinnedMessage: (chatId, messageId) => loadPinnedMessage(db, chatId, messageId),
  findModerationAuthor: (chatId, messageId) => findModerationAuthor(db, chatId, messageId),
  loadModerationMessageIds: (chatId, userId) => loadModerationMessageIds(db, chatId, userId),
});
