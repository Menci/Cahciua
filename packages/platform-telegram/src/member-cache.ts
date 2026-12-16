import { retryTransient } from '@cahciua/contracts';
import type { ChatUserRole } from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';

import type { TelegramUser } from './message';
import { isSupergroupChatId } from './peer';
import { getTelegramRetryAfterMs, isTransientTelegramError } from './telegram-errors';
import type { ChannelAdminEntry, ParticipantUpdateEvent } from './userbot';

const ADMIN_CACHE_TTL_MS = 60 * 60 * 1000;
const ADMIN_ERROR_BACKOFF_MS = 5 * 60 * 1000;

interface CachedMemberMeta {
  role?: ChatUserRole;
  tag?: string;
}

export const createMemberCache = (deps: {
  fetchChannelAdmins: (chatId: string) => Promise<ChannelAdminEntry[] | null>;
  logger: Logger;
  now?: () => number;
}) => {
  const log = deps.logger.withContext('telegram:members');
  const now = deps.now ?? Date.now;
  const membersByChat = new Map<string, Map<string, CachedMemberMeta>>();
  const nextRefreshAt = new Map<string, number>();
  const inflight = new Map<string, Promise<void>>();

  const getOrCreateChatMap = (chatId: string): Map<string, CachedMemberMeta> => {
    let chatMap = membersByChat.get(chatId);
    if (!chatMap) {
      chatMap = new Map();
      membersByChat.set(chatId, chatMap);
    }
    return chatMap;
  };

  const refreshChat = (chatId: string): Promise<void> => {
    const existing = inflight.get(chatId);
    if (existing) return existing;

    const task = (async () => {
      try {
        const admins = await retryTransient(
          () => deps.fetchChannelAdmins(chatId),
          {
            maxRetries: 2,
            baseDelayMs: 500,
            maxDelayMs: 3_000,
            shouldRetry: isTransientTelegramError,
            getRetryAfterMs: getTelegramRetryAfterMs,
            onRetry: ({ error, attempt, maxRetries, delayMs }) => {
              log.withError(error).withFields({ chatId, attempt, maxRetries, delayMs })
                .warn('Transient channel admin refresh error; retrying');
            },
          },
        );
        if (admins !== null) {
          const chatMap = getOrCreateChatMap(chatId);
          const nextAdminIds = new Set(admins.map(a => a.userId));
          for (const [uid, entry] of chatMap) {
            if (entry.role && !nextAdminIds.has(uid)) chatMap.delete(uid);
          }
          for (const admin of admins) {
            chatMap.set(admin.userId, {
              role: admin.role,
              ...(admin.tag ? { tag: admin.tag } : {}),
            });
          }
        }
        nextRefreshAt.set(chatId, now() + ADMIN_CACHE_TTL_MS);
      } catch (error) {
        log.withError(error).withFields({ chatId }).warn('Failed to refresh channel admins; keeping cached member metadata');
        nextRefreshAt.set(chatId, now() + ADMIN_ERROR_BACKOFF_MS);
      }
    })();

    inflight.set(chatId, task);
    void task.finally(() => { inflight.delete(chatId); });
    return task;
  };

  const warmAll = async (chatIds: Iterable<string>): Promise<void> => {
    const targets = [...new Set(chatIds)].filter(isSupergroupChatId);
    await Promise.all(targets.map(chatId => refreshChat(chatId)));
  };

  const ensureFresh = async (chatId: string): Promise<void> => {
    if (!isSupergroupChatId(chatId)) return;
    const dueAt = nextRefreshAt.get(chatId) ?? 0;
    if (now() < dueAt) return;
    await refreshChat(chatId);
  };

  const applyUpdate = (event: ParticipantUpdateEvent): void => {
    const nextRole = event.kind === 'participant'
      ? (event.removed ? undefined : event.role)
      : membersByChat.get(event.chatId)?.get(event.userId)?.role;
    const nextTag = event.kind === 'participant' && event.removed ? undefined : event.tag;

    if (!nextRole && !nextTag) {
      membersByChat.get(event.chatId)?.delete(event.userId);
      return;
    }
    getOrCreateChatMap(event.chatId).set(event.userId, {
      ...(nextRole ? { role: nextRole } : {}),
      ...(nextTag ? { tag: nextTag } : {}),
    });
  };

  const applyToUser = (chatId: string, user: TelegramUser): TelegramUser => {
    const cached = membersByChat.get(chatId)?.get(user.id);
    if (!cached) return user;
    const tag = user.tag ?? cached.tag;
    if (tag === user.tag && !cached.role) return user;
    return {
      ...user,
      ...(tag ? { tag } : {}),
      ...(cached.role ? { role: cached.role } : {}),
    };
  };

  return { warmAll, ensureFresh, applyUpdate, applyToUser };
};

export type MemberCache = ReturnType<typeof createMemberCache>;
