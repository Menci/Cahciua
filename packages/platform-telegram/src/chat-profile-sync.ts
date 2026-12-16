import { isTransientError, retryTransient } from '@cahciua/contracts';
import type {
  ChatEvent,
  ChatPinnedMessage,
  ChatPlatformHandlers,
  ChatProfile,
  ChatProfilePayload,
  InboundEnrichmentPipeline,
  PlatformStore,
} from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';
import type PQueue from 'p-queue';

import type { TelegramMessageAdapter } from './adaptation';
import {
  chatProfilesEqual,
  createChatProfileCache,
  isChatProfileEmpty,
  withChatAvatar,
  withChatGroupStickerPack,
  withChatPinnedMessage,
  withChatTitle,
} from './chat-profile-cache';
import type { IngressMetadata, IngressTelegramMessage } from './ingress-meta';
import type { MemberCache } from './member-cache';
import type { TelegramMessage, TelegramUser } from './message';
import { isInaccessibleChatError } from './userbot';
import type { PinnedUpdateEvent, TelegramChatProfile, UserbotClient } from './userbot';

export type IngressPinnedUpdate = PinnedUpdateEvent & IngressMetadata;

export type ChatProfileServiceAction =
  | { kind: 'title'; title: string }
  | { kind: 'photo_edit'; photoId?: string }
  | { kind: 'photo_delete' }
  | { kind: 'pin'; messageId: number };

export const classifyChatProfileAction = (msg: TelegramMessage): ChatProfileServiceAction | null => {
  if (msg.newChatTitle != null) return { kind: 'title', title: msg.newChatTitle };
  if (msg.newChatPhoto) return { kind: 'photo_edit', ...(msg.newChatPhotoId ? { photoId: msg.newChatPhotoId } : {}) };
  if (msg.deleteChatPhoto) return { kind: 'photo_delete' };
  if (msg.pinnedMessage) return { kind: 'pin', messageId: msg.pinnedMessage.messageId };
  return null;
};

const COMMIT_RPC_TIMEOUT_MS = 5_000;

class RpcTimeoutError extends Error {
  constructor(label: string, timeoutMs: number) {
    super(`Telegram RPC "${label}" timed out after ${timeoutMs}ms`);
    this.name = 'RpcTimeoutError';
  }
}

const withTimeout = <T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
  signal: AbortSignal,
): Promise<T> => {
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const cleanup = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = (): void => {
      cleanup();
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new RpcTimeoutError(label, timeoutMs));
    }, timeoutMs);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        cleanup();
        resolve(value);
      },
      error => {
        cleanup();
        reject(error);
      },
    );
  });
};

export interface ChatProfileSyncDeps {
  readonly userbot: UserbotClient;
  readonly store: PlatformStore;
  readonly enricher?: InboundEnrichmentPipeline;
  readonly adapter: TelegramMessageAdapter;
  readonly memberCache: MemberCache;
  readonly configuredChatIds: ReadonlySet<string>;
  readonly stopSignal: AbortSignal;
  readonly logger: Logger;
}

export interface ChatProfileSync {
  readonly enrichChatAvatar: (chatId: string, photoId: string) => Promise<boolean>;
  readonly commitServiceAction: (
    msg: IngressTelegramMessage,
    action: ChatProfileServiceAction,
    avatarReady: boolean | undefined,
    activeHandlers: ChatPlatformHandlers,
  ) => Promise<void>;
  readonly commitPinnedUpdate: (
    update: IngressPinnedUpdate,
    activeHandlers: ChatPlatformHandlers,
  ) => Promise<void>;
  readonly scheduleChannelProfileRefresh: (
    chatId: string,
    getCommitQueue: (chatId: string) => PQueue,
    activeHandlers: ChatPlatformHandlers,
  ) => void;
  readonly syncChatProfiles: (
    observedAtMs: number,
    activeHandlers: ChatPlatformHandlers,
  ) => Promise<void>;
  readonly clearPending: () => void;
}

/**
 * Maintains per-chat profile snapshots (`title`, `avatarPhotoId`,
 * `pinnedMessage`, `groupStickerPackId`) across startup sync, service messages,
 * pinned updates, and channel metadata refreshes.
 */
export const createChatProfileSync = (deps: ChatProfileSyncDeps): ChatProfileSync => {
  const { userbot, store, enricher, adapter, memberCache, configuredChatIds, stopSignal, logger: log } = deps;
  const chatProfileCache = createChatProfileCache();
  const pendingChannelProfileRefreshes = new Set<string>();

  const enrichChatAvatar = async (chatId: string, photoId: string): Promise<boolean> => {
    if (!enricher || !configuredChatIds.has(chatId)) return true;
    return await enricher.enrichAvatar({
      chatId,
      avatar: {
        photoId,
        kind: 'chat',
        download: (signal: AbortSignal) => userbot.downloadChatProfilePhoto(chatId, { photoId, signal }),
      },
      signal: stopSignal,
    });
  };

  const adaptRemotePinnedMessage = (chatId: string, msg: TelegramMessage): ChatPinnedMessage => {
    const sender = msg.sender ? memberCache.applyToUser(chatId, msg.sender) : undefined;
    return adapter.adaptPinnedMessage(sender ? { ...msg, sender } : msg);
  };

  const runCommitRpc = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    const deadlineMs = Date.now() + COMMIT_RPC_TIMEOUT_MS;
    return await retryTransient(
      () => {
        const remainingMs = Math.max(1, deadlineMs - Date.now());
        return withTimeout(fn(), remainingMs, label, stopSignal);
      },
      {
        maxRetries: 2,
        baseDelayMs: 300,
        maxDelayMs: 1_500,
        maxRetryTimeMs: COMMIT_RPC_TIMEOUT_MS,
        signal: stopSignal,
        shouldRetry: err => !isInaccessibleChatError(err) && isTransientError(err),
      },
    );
  };

  const resolvePinnedMessage = async (chatId: string, messageId: number): Promise<ChatPinnedMessage> => {
    const local = store.loadPinnedMessage(chatId, String(messageId));
    if (local) return local;
    try {
      const remote = await runCommitRpc(
        `fetchMessage(${chatId}, ${messageId})`,
        () => userbot.fetchMessage(chatId, messageId),
      );
      if (remote) return adaptRemotePinnedMessage(chatId, remote);
      return { messageId: String(messageId), plainText: '' };
    } catch (error) {
      if (stopSignal.aborted) throw error;
      if (isInaccessibleChatError(error)) {
        log.withError(error).withFields({ chatId, messageId }).debug('Pinned message inaccessible; using empty snapshot');
        return { messageId: String(messageId), plainText: '' };
      }
      if (error instanceof RpcTimeoutError) {
        log.withError(error).withFields({ chatId, messageId, timeoutMs: COMMIT_RPC_TIMEOUT_MS })
          .warn('Timed out fetching pinned message; using empty snapshot');
        return { messageId: String(messageId), plainText: '' };
      }
      throw error;
    }
  };

  const getOrSeedChatProfile = (chatId: string): ChatProfile | undefined =>
    chatProfileCache.get(chatId)
    ?? chatProfileCache.seedIfAbsent(chatId, store.loadLatestChatProfile(chatId));

  const publishChatProfileEvent = (
    params: {
      chatId: string;
      profile: ChatProfile;
      origin: 'live' | 'sync';
      receivedAtMs: number;
      timestampSec: number;
      utcOffsetMin: number;
      actor?: TelegramUser;
    },
    activeHandlers: ChatPlatformHandlers,
  ): void => {
    const event: ChatEvent<ChatProfilePayload> = {
      chatId: params.chatId,
      receivedAtMs: params.receivedAtMs,
      timestampSec: params.timestampSec,
      utcOffsetMin: params.utcOffsetMin,
      payload: {
        type: 'chat_profile',
        profile: params.profile,
        ...(params.actor ? { actor: adapter.adaptUser(params.actor) } : {}),
        origin: params.origin,
      },
    };
    const persisted = store.persistEvent(event);
    chatProfileCache.set(params.chatId, params.profile);
    if (!configuredChatIds.has(params.chatId)) return;
    activeHandlers.onEvent(params.chatId, persisted.id, event);
  };

  const commitServiceAction = async (
    msg: IngressTelegramMessage,
    action: ChatProfileServiceAction,
    avatarReady: boolean | undefined,
    activeHandlers: ChatPlatformHandlers,
  ): Promise<void> => {
    const prev = getOrSeedChatProfile(msg.chatId);
    let next: ChatProfile | undefined;

    if (action.kind === 'title') {
      next = withChatTitle(prev, action.title);
    } else if (action.kind === 'photo_edit') {
      if (action.photoId && avatarReady !== false)
        next = withChatAvatar(prev, action.photoId);
    } else if (action.kind === 'photo_delete') {
      next = withChatAvatar(prev, undefined);
    } else if (action.kind === 'pin') {
      if (action.messageId > 0 && prev?.pinnedMessage?.messageId !== String(action.messageId)) {
        const pinnedMessage = await resolvePinnedMessage(msg.chatId, action.messageId);
        if (stopSignal.aborted) return;
        next = withChatPinnedMessage(prev, pinnedMessage);
      }
    }

    if (!next || chatProfilesEqual(prev, next)) return;
    publishChatProfileEvent({
      chatId: msg.chatId,
      profile: next,
      origin: 'live',
      receivedAtMs: msg.receivedAtMs,
      timestampSec: msg.date,
      utcOffsetMin: msg.utcOffsetMin,
      ...(msg.sender ? { actor: msg.sender } : {}),
    }, activeHandlers);
  };

  const commitPinnedUpdate = async (
    update: IngressPinnedUpdate,
    activeHandlers: ChatPlatformHandlers,
  ): Promise<void> => {
    if (stopSignal.aborted || update.messageIds.length === 0) return;
    const { chatId } = update;
    const prev = getOrSeedChatProfile(chatId);
    let next: ChatProfile;

    if (update.pinned) {
      const latestPinId = Math.max(...update.messageIds);
      if (prev?.pinnedMessage?.messageId === String(latestPinId)) return;
      const pinnedMessage = await resolvePinnedMessage(chatId, latestPinId);
      if (stopSignal.aborted) return;
      next = withChatPinnedMessage(prev, pinnedMessage);
    } else {
      if (!prev?.pinnedMessage) return;
      if (!update.messageIds.some(id => String(id) === prev.pinnedMessage!.messageId)) return;
      let nextPinnedRaw: TelegramMessage | undefined;
      try {
        nextPinnedRaw = await runCommitRpc(
          `fetchLatestPinnedMessage(${chatId})`,
          () => userbot.fetchLatestPinnedMessage(chatId),
        );
      } catch (error) {
        if (stopSignal.aborted) return;
        if (error instanceof RpcTimeoutError) {
          log.withError(error).withFields({ chatId, timeoutMs: COMMIT_RPC_TIMEOUT_MS })
            .warn('Timed out fetching latest pinned message after unpin; clearing pinned snapshot');
          nextPinnedRaw = undefined;
        } else {
          throw error;
        }
      }
      if (stopSignal.aborted) return;
      const nextPinned = nextPinnedRaw ? adaptRemotePinnedMessage(chatId, nextPinnedRaw) : undefined;
      next = withChatPinnedMessage(prev, nextPinned);
    }

    if (chatProfilesEqual(prev, next)) return;
    publishChatProfileEvent({
      chatId,
      profile: next,
      origin: 'live',
      receivedAtMs: update.receivedAtMs,
      timestampSec: Math.floor(update.receivedAtMs / 1000),
      utcOffsetMin: update.utcOffsetMin,
    }, activeHandlers);
  };

  const commitChannelUpdate = async (
    chatId: string,
    activeHandlers: ChatPlatformHandlers,
  ): Promise<void> => {
    pendingChannelProfileRefreshes.delete(chatId);
    if (stopSignal.aborted) return;
    let remote: TelegramChatProfile | null;
    try {
      remote = await runCommitRpc(
        `fetchChatProfile(${chatId})`,
        () => userbot.fetchChatProfile(chatId),
      );
    } catch (error) {
      if (stopSignal.aborted) return;
      log.withError(error).withFields({ chatId }).warn('Failed to refresh group sticker pack after channel update');
      return;
    }
    if (!remote || stopSignal.aborted) return;
    const prev = getOrSeedChatProfile(chatId);
    const next = withChatGroupStickerPack(prev, remote.groupStickerPackId);
    if (chatProfilesEqual(prev, next)) return;
    const nowMs = Date.now();
    publishChatProfileEvent({
      chatId,
      profile: next,
      origin: 'sync',
      receivedAtMs: nowMs,
      timestampSec: Math.floor(nowMs / 1000),
      utcOffsetMin: -new Date(nowMs).getTimezoneOffset(),
    }, activeHandlers);
  };

  const scheduleChannelProfileRefresh = (
    chatId: string,
    getCommitQueue: (chatId: string) => PQueue,
    activeHandlers: ChatPlatformHandlers,
  ): void => {
    if (pendingChannelProfileRefreshes.has(chatId)) return;
    pendingChannelProfileRefreshes.add(chatId);
    void getCommitQueue(chatId).add(() => commitChannelUpdate(chatId, activeHandlers)).catch(error => {
      if (!stopSignal.aborted)
        log.withError(error).withFields({ chatId }).error('Inbound channel update commit failed');
    });
  };

  const syncChatProfiles = async (
    observedAtMs: number,
    activeHandlers: ChatPlatformHandlers,
  ): Promise<void> => {
    const utcOffsetMin = -new Date(observedAtMs).getTimezoneOffset();
    await Promise.all([...configuredChatIds].map(async chatId => {
      const persisted = store.loadLatestChatProfile(chatId);
      chatProfileCache.seedIfAbsent(chatId, persisted);

      let remote: TelegramChatProfile | null;
      try {
        remote = await retryTransient(
          () => userbot.fetchChatProfile(chatId),
          {
            maxRetries: 2,
            baseDelayMs: 500,
            maxDelayMs: 3_000,
            signal: stopSignal,
            shouldRetry: err => !isInaccessibleChatError(err) && isTransientError(err),
            onRetry: ({ error, attempt, maxRetries, delayMs }) => {
              log.withError(error).withFields({ chatId, attempt, maxRetries, delayMs })
                .warn('Transient chat profile sync error; retrying');
            },
          },
        );
      } catch (error) {
        if (!stopSignal.aborted)
          log.withError(error).withFields({ chatId }).warn('Failed to sync chat profile on startup');
        return;
      }
      if (!remote || stopSignal.aborted) return;

      let avatarPhotoId: string | undefined;
      if (remote.avatarPhotoId) {
        const ready = await enrichChatAvatar(chatId, remote.avatarPhotoId);
        if (stopSignal.aborted) return;
        avatarPhotoId = ready ? remote.avatarPhotoId : persisted?.avatarPhotoId;
      }

      let pinnedMessage: ChatPinnedMessage | undefined;
      if (remote.pinnedMessage) {
        pinnedMessage = adaptRemotePinnedMessage(chatId, remote.pinnedMessage);
      } else if (remote.pinnedMessageId != null) {
        pinnedMessage = store.loadPinnedMessage(chatId, String(remote.pinnedMessageId))
          ?? { messageId: String(remote.pinnedMessageId), plainText: '' };
      }

      const nextProfile: ChatProfile = {
        ...(remote.title ? { title: remote.title } : {}),
        ...(avatarPhotoId ? { avatarPhotoId } : {}),
        ...(pinnedMessage ? { pinnedMessage } : {}),
        ...(remote.groupStickerPackId ? { groupStickerPackId: remote.groupStickerPackId } : {}),
      };

      if (chatProfilesEqual(persisted, nextProfile) || (persisted === undefined && isChatProfileEmpty(nextProfile))) {
        chatProfileCache.set(chatId, nextProfile);
        return;
      }

      publishChatProfileEvent({
        chatId,
        profile: nextProfile,
        origin: 'sync',
        receivedAtMs: observedAtMs,
        timestampSec: Math.floor(observedAtMs / 1000),
        utcOffsetMin,
      }, activeHandlers);
    }));
  };

  return {
    enrichChatAvatar,
    commitServiceAction,
    commitPinnedUpdate,
    scheduleChannelProfileRefresh,
    syncChatProfiles,
    clearPending: () => { pendingChannelProfileRefreshes.clear(); },
  };
};
