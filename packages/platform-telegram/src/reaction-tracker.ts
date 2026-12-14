import { reactionKeyId } from '@cahciua/contracts';
import type { ChatReactionKey } from '@cahciua/contracts';

import { getLru, setLru } from './lru';
import type { TelegramReactionChange, TelegramUser } from './message';

interface ReactionSnapshot {
  byActor: Map<string, { reaction: ChatReactionKey; actor: TelegramUser }>;
  aggregateCounts: Map<string, { reaction: ChatReactionKey; count: number }>;
}

const DEFAULT_MAX_CHATS = 256;
const DEFAULT_MAX_MESSAGES_PER_CHAT = 512;

const buildSnapshot = (entries: readonly TelegramReactionChange[]): ReactionSnapshot => {
  const byActor = new Map<string, { reaction: ChatReactionKey; actor: TelegramUser }>();
  const aggregateCounts = new Map<string, { reaction: ChatReactionKey; count: number }>();

  for (const entry of entries) {
    const keyId = reactionKeyId(entry.reaction);
    if (entry.actor) {
      byActor.set(`${keyId}::${entry.actor.id}`, {
        reaction: entry.reaction,
        actor: entry.actor,
      });
    } else if (entry.count > 0) {
      const existing = aggregateCounts.get(keyId);
      if (existing) existing.count += entry.count;
      else aggregateCounts.set(keyId, { reaction: entry.reaction, count: entry.count });
    }
  }

  return { byActor, aggregateCounts };
};

const isEmptySnapshot = (snapshot: ReactionSnapshot): boolean =>
  snapshot.byActor.size === 0 && snapshot.aggregateCounts.size === 0;

const diffSnapshots = (
  prev: ReactionSnapshot | undefined,
  next: ReactionSnapshot,
): { added: TelegramReactionChange[]; removed: TelegramReactionChange[] } | null => {
  const added: TelegramReactionChange[] = [];
  const removed: TelegramReactionChange[] = [];

  for (const [k, item] of next.byActor) {
    if (!prev?.byActor.has(k))
      added.push({ reaction: item.reaction, actor: item.actor });
  }
  if (prev) {
    for (const [k, item] of prev.byActor) {
      if (!next.byActor.has(k))
        removed.push({ reaction: item.reaction, actor: item.actor });
    }
  }

  const allCountKeys = new Set<string>([
    ...(prev ? prev.aggregateCounts.keys() : []),
    ...next.aggregateCounts.keys(),
  ]);
  for (const keyId of allCountKeys) {
    const prevEntry = prev?.aggregateCounts.get(keyId);
    const nextEntry = next.aggregateCounts.get(keyId);
    const delta = (nextEntry?.count ?? 0) - (prevEntry?.count ?? 0);
    if (delta > 0 && nextEntry)
      added.push({ reaction: nextEntry.reaction, count: delta });
    else if (delta < 0 && prevEntry)
      removed.push({ reaction: prevEntry.reaction, count: -delta });
  }

  if (added.length === 0 && removed.length === 0) return null;
  return { added, removed };
};

/**
 * Tracks per-message reaction state (bounded LRU) to diff Telegram's
 * full-state `UpdateMessageReactions` updates into incremental `added` /
 * `removed` changes.
 */
export const createReactionTracker = (options?: {
  maxChats?: number;
  maxMessagesPerChat?: number;
}) => {
  const maxChats = options?.maxChats ?? DEFAULT_MAX_CHATS;
  const maxMessagesPerChat = options?.maxMessagesPerChat ?? DEFAULT_MAX_MESSAGES_PER_CHAT;
  const chats = new Map<string, Map<number, ReactionSnapshot>>();

  const touchChat = (chatId: string): Map<number, ReactionSnapshot> => {
    const existing = getLru(chats, chatId);
    if (existing) return existing;
    const chatMap = new Map<number, ReactionSnapshot>();
    setLru(chats, chatId, chatMap, maxChats);
    return chatMap;
  };

  const writeSnapshot = (chatId: string, messageId: number, snapshot: ReactionSnapshot): void => {
    if (isEmptySnapshot(snapshot)) {
      const chatMap = chats.get(chatId);
      chatMap?.delete(messageId);
      if (chatMap?.size === 0) chats.delete(chatId);
      return;
    }
    const chatMap = touchChat(chatId);
    setLru(chatMap, messageId, snapshot, maxMessagesPerChat);
  };

  const seed = (chatId: string, messageId: number, entries: readonly TelegramReactionChange[]): void => {
    writeSnapshot(chatId, messageId, buildSnapshot(entries));
  };

  const applyUpdate = (
    chatId: string,
    messageId: number,
    entries: readonly TelegramReactionChange[],
  ): { added: TelegramReactionChange[]; removed: TelegramReactionChange[] } | null => {
    const prev = chats.get(chatId)?.get(messageId);
    const next = buildSnapshot(entries);
    writeSnapshot(chatId, messageId, next);
    return diffSnapshots(prev, next);
  };

  const clear = (): void => {
    chats.clear();
  };

  return { seed, applyUpdate, clear };
};
