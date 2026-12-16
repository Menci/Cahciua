import {
  isNonRetriableEnrichmentError,
  isProgrammerError,
  isTransientError,
  mergeLinkPreviews,
  NonRetriableEnrichmentError,
  retryTransient,
  walkRichText,
} from '@cahciua/contracts';
import type {
  ChatCustomEmoji,
  ChatEvent,
  ChatLinkPreview,
  ChatPinnedMessage,
  ChatPlatform,
  ChatPlatformHandlers,
  ChatProfile,
  ChatProfilePayload,
  InboundAvatarHint,
  InboundBestEffortEnrichTarget,
  InboundEnrichmentPipeline,
  InboundRequiredEnrichTarget,
  NativeWebPageData,
  NativeWebPageHint,
  PlatformArchiveMessage,
  PlatformArchiveUser,
  PlatformStore,
  RichTextNode,
} from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';
import pLimit from 'p-limit';
import PQueue from 'p-queue';
import type { StringSession } from 'teleproto/sessions';

import {
  adaptDelete,
  adaptEdit,
  adaptMessage,
  adaptMessageContent,
  adaptMessageEnrich,
  adaptPinnedMessage,
  adaptReaction,
  adaptServiceEvent,
  adaptUser,
} from './adaptation';
import { createBotClient } from './bot';
import type { BotClient, SentMessage } from './bot';
import {
  chatProfilesEqual,
  createChatProfileCache,
  isChatProfileEmpty,
  withChatAvatar,
  withChatGroupStickerPack,
  withChatPinnedMessage,
  withChatTitle,
} from './chat-profile-cache';
import { captureIngressMetadata } from './ingress-meta';
import type {
  IngressMetadata,
  IngressTelegramMessage,
  IngressTelegramMessageDelete,
  IngressTelegramMessageEdit,
  IngressTelegramReactionUpdate,
} from './ingress-meta';
import { createMemberCache } from './member-cache';
import type {
  Attachment,
  MessageEntity,
  TelegramMessage,
  TelegramReactionChange,
  TelegramUser,
  TelegramWebPage,
  TelegramWebPageReady,
} from './message';
import { createMetadataResolver } from './message/resolve-metadata';
import { createModerationService } from './moderation';
import { createModerationApi } from './moderation-api';
import { createUserbotClient, isInaccessibleChatError, isPermanentTelegramError } from './userbot';
import type {
  PinnedUpdateEvent,
  TelegramChatProfile,
  TypingEvent,
  UserbotClient,
} from './userbot';

export interface TelegramClientOptions {
  apiId: number;
  apiHash: string;
  botToken: string;
  userbotSession: StringSession;
  botSessionPath: string;
}

export interface TelegramClients {
  bot: BotClient;
  userbot: UserbotClient;
}

export const createTelegramClients = (
  options: TelegramClientOptions,
  logger: Logger,
): TelegramClients => ({
  bot: createBotClient({
    apiId: options.apiId,
    apiHash: options.apiHash,
    token: options.botToken,
    sessionPath: options.botSessionPath,
  }, logger),
  userbot: createUserbotClient({
    apiId: options.apiId,
    apiHash: options.apiHash,
    session: options.userbotSession,
  }, logger),
});

type IngressPinnedUpdate = PinnedUpdateEvent & IngressMetadata;

type ChatProfileServiceAction =
  | { kind: 'title'; title: string }
  | { kind: 'photo_edit'; photoId?: string }
  | { kind: 'photo_delete' }
  | { kind: 'pin'; messageId: number };

const classifyChatProfileAction = (msg: TelegramMessage): ChatProfileServiceAction | null => {
  if (msg.newChatTitle != null) return { kind: 'title', title: msg.newChatTitle };
  if (msg.newChatPhoto) return { kind: 'photo_edit', ...(msg.newChatPhotoId ? { photoId: msg.newChatPhotoId } : {}) };
  if (msg.deleteChatPhoto) return { kind: 'photo_delete' };
  if (msg.pinnedMessage) return { kind: 'pin', messageId: msg.pinnedMessage.messageId };
  return null;
};

type InboundItem =
  | { kind: 'message'; chatId: string; message: IngressTelegramMessage; fromRecovery?: boolean }
  | { kind: 'edit'; chatId: string; edit: IngressTelegramMessageEdit }
  | { kind: 'delete'; chatId: string; del: IngressTelegramMessageDelete }
  | { kind: 'reaction'; chatId: string; reaction: IngressTelegramReactionUpdate }
  | { kind: 'pinned_update'; chatId: string; update: IngressPinnedUpdate };

type PreparedItem =
  | {
    kind: 'chat_profile';
    message: IngressTelegramMessage;
    action: ChatProfileServiceAction;
    avatarReady?: boolean;
    fromRecovery?: boolean;
  }
  | {
    kind: 'message';
    message: IngressTelegramMessage;
    linkPreviews: ChatLinkPreview[];
    avatarReady?: boolean;
    fromRecovery?: boolean;
    pendingWebPageId?: string;
  }
  | {
    kind: 'edit';
    edit: IngressTelegramMessageEdit;
    linkPreviews: ChatLinkPreview[];
    pendingWebPageId?: string;
  }
  | {
    kind: 'reaction';
    reaction: IngressTelegramReactionUpdate;
  };

type ResolvedTelegramWebPage = Exclude<TelegramWebPage, { kind: 'pending' }>;

const MEDIA_GROUP_TYPES = new Set(['photo', 'video', 'audio', 'document']);
const INBOUND_PREPARE_CONCURRENCY = 8;
const WEB_PAGE_TRACKER_TTL_MS = 60_000;
const COMMIT_RPC_TIMEOUT_MS = 5_000;
const RECOVERY_MAX_RETRIES = 5;
const RECOVERY_MAX_RETRY_TIME_MS = 60_000;

class RpcTimeoutError extends Error {
  constructor(label: string, timeoutMs: number) {
    super(`Telegram RPC "${label}" timed out after ${timeoutMs}ms`);
    this.name = 'RpcTimeoutError';
  }
}

const isPermanentInboundError = (error: unknown): boolean =>
  isNonRetriableEnrichmentError(error) || isPermanentTelegramError(error);

const parseTelegramMessageId = (messageId: string): number => {
  const num = Number(messageId);
  if (!/^[1-9]\d*$/.test(messageId) || !Number.isSafeInteger(num) || num > 0x7FFFFFFF)
    throw new Error(`Invalid Telegram message ID: ${messageId}`);
  return num;
};

export interface TelegramGatewayDeps {
  clients: TelegramClients;
  store: PlatformStore;
  enricher?: InboundEnrichmentPipeline;
  readFile: (path: string) => Promise<Buffer>;
  configuredChatIds: ReadonlySet<string>;
  moderationEnabledChatIds: ReadonlySet<string>;
  logger: Logger;
}

const toArchiveUser = (u: TelegramUser): PlatformArchiveUser => ({
  id: u.id,
  firstName: u.firstName,
  ...(u.lastName ? { lastName: u.lastName } : {}),
  ...(u.username ? { username: u.username } : {}),
  isBot: u.isBot,
});

const toArchiveMessage = (msg: TelegramMessage): PlatformArchiveMessage => ({
  chatId: msg.chatId,
  messageId: String(msg.messageId),
  ...(msg.sender ? { sender: toArchiveUser(msg.sender) } : {}),
  date: msg.date,
  ...(msg.editDate != null ? { editDate: msg.editDate } : {}),
  text: msg.text,
  ...(msg.replyToMessageId != null ? { replyToMessageId: String(msg.replyToMessageId) } : {}),
  ...(msg.attachments && msg.attachments.length > 0 ? { attachments: msg.attachments } : {}),
  raw: msg,
});

const collectReactionCustomEmojis = (
  reactions: readonly TelegramReactionChange[] | undefined,
): ChatCustomEmoji[] => {
  if (!reactions) return [];
  const out: ChatCustomEmoji[] = [];
  for (const item of reactions) {
    if (item.reaction.kind === 'custom_emoji')
      out.push({ ...item.reaction.customEmoji });
  }
  return out;
};

const collectCustomEmojis = (
  text: string,
  entities?: MessageEntity[],
  richContent?: readonly RichTextNode[],
  extraSpans: Array<{ text: string; entities?: MessageEntity[] }> = [],
  reactions?: readonly TelegramReactionChange[],
): ChatCustomEmoji[] => {
  const richEmojis: ChatCustomEmoji[] = [];
  if (richContent) {
    walkRichText(richContent, node => {
      if (node.type === 'custom_emoji') {
        richEmojis.push({
          id: node.id,
          ...(node.pack ? { pack: node.pack } : {}),
          ...(node.packId ? { packId: node.packId } : {}),
          ...(node.fallback ? { fallback: node.fallback } : {}),
        });
      }
    });
  }
  return [
    ...[{ text, entities }, ...extraSpans].flatMap(span => (span.entities ?? []).flatMap(ent => {
      if (ent.type !== 'custom_emoji') return [];
      if (!ent.customEmojiId) throw new Error('Custom emoji entity has no ID');
      const fallback = span.text.substring(ent.offset, ent.offset + ent.length);
      return [{
        id: ent.customEmojiId,
        ...(ent.customEmojiSetName ? { pack: ent.customEmojiSetName } : {}),
        ...(ent.customEmojiSetShortName ? { packId: ent.customEmojiSetShortName } : {}),
        ...(fallback ? { fallback } : {}),
      }];
    })),
    ...richEmojis,
    ...collectReactionCustomEmojis(reactions),
  ];
};

const mergeAttachmentEnrichments = (
  attachments: readonly Attachment[],
  enrichments: InboundRequiredEnrichTarget['attachmentEnrichments'],
): Attachment[] =>
  attachments.map((att, i) => {
    const enrichment = enrichments[i];
    if (!enrichment) return { ...att };
    return {
      ...att,
      ...(enrichment.thumbnailWebp !== undefined ? { thumbnailWebp: enrichment.thumbnailWebp } : {}),
      ...(enrichment.frameTimestamps !== undefined ? { frameTimestamps: enrichment.frameTimestamps } : {}),
      ...(enrichment.mediaError !== undefined ? { mediaError: enrichment.mediaError } : {}),
    };
  });

const raceWithAbort = <T>(promise: Promise<T>, signal: AbortSignal): Promise<T> => {
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      error => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
};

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

export const createTelegramGateway = (deps: TelegramGatewayDeps): ChatPlatform => {
  const { bot, userbot } = deps.clients;
  const log = deps.logger.withContext('telegram');
  const botUserId = bot.botUserId();
  const metadataResolver = createMetadataResolver(userbot.raw());
  const memberCache = createMemberCache({
    fetchChannelAdmins: userbot.fetchChannelAdmins,
    logger: deps.logger,
  });
  const chatProfileCache = createChatProfileCache();
  const lastReadyUserAvatar = new Map<string, string>();
  const knownChats = new Set<string>([...deps.configuredChatIds, ...deps.store.loadKnownChatIds()]);
  const recoveredTopByChat = new Map<string, number>();

  let heldInbound: InboundItem[] | undefined;

  const stopController = new AbortController();
  const prepareLimit = pLimit({ concurrency: INBOUND_PREPARE_CONCURRENCY, rejectOnClear: true });
  const commitQueues = new Map<string, PQueue>();
  const pendingChannelProfileRefreshes = new Set<string>();

  const recentWebPages = new Map<string, { webPage: ResolvedTelegramWebPage; expiresAt: number }>();
  const webPageWaiters = new Map<string, Set<(webPage: ResolvedTelegramWebPage) => void>>();
  const lateWebPageTargets = new Map<string, { chatId: string; messageId: number; expiresAt: number }>();

  const pruneWebPageMaps = (now: number): void => {
    for (const [id, entry] of recentWebPages) {
      if (entry.expiresAt <= now) recentWebPages.delete(id);
    }
    for (const [id, entry] of lateWebPageTargets) {
      if (entry.expiresAt <= now) lateWebPageTargets.delete(id);
    }
  };

  const toNativeWebPageData = (
    page: TelegramWebPageReady,
    chatId: string,
    messageId: number,
  ): NativeWebPageData => ({
    url: page.url,
    ...(page.displayUrl ? { displayUrl: page.displayUrl } : {}),
    ...(page.siteName ? { siteName: page.siteName } : {}),
    ...(page.title ? { title: page.title } : {}),
    ...(page.description ? { description: page.description } : {}),
    ...(page.author ? { author: page.author } : {}),
    ...(page.hasPhoto
      ? { downloadPhoto: () => userbot.downloadWebPagePhoto(chatId, messageId, page.id) }
      : {}),
  });

  const getCommitQueue = (chatId: string): PQueue => {
    const existing = commitQueues.get(chatId);
    if (existing) return existing;
    const queue = new PQueue({ concurrency: 1 });
    queue.addEventListener('idle', () => {
      if (queue.size === 0 && queue.pending === 0 && commitQueues.get(chatId) === queue)
        commitQueues.delete(chatId);
    });
    commitQueues.set(chatId, queue);
    return queue;
  };

  const dispatchLateWebPageEnrich = (
    chatId: string,
    messageId: number,
    page: TelegramWebPageReady,
    activeHandlers: ChatPlatformHandlers,
  ): void => {
    const enricher = deps.enricher;
    if (!enricher) return;

    const messageIdStr = String(messageId);
    const nativePage = toNativeWebPageData(page, chatId, messageId);
    const enrichPromise = prepareLimit(async () => {
      if (stopController.signal.aborted) return null;
      try {
        return await enricher.enrichLateWebPage({
          chatId,
          page: nativePage,
          signal: stopController.signal,
        });
      } catch (error) {
        if (!stopController.signal.aborted)
          log.withError(error).withFields({ chatId, messageId: messageIdStr }).warn('Late web page enrichment failed');
        return null;
      }
    });
    void enrichPromise.catch(() => null);

    const queue = getCommitQueue(chatId);
    void queue.add(async () => {
      const preview = await enrichPromise;
      if (!preview || stopController.signal.aborted) return;

      const existing = deps.store.loadMessageLinkPreviews(chatId, messageIdStr);
      const merged = mergeLinkPreviews(existing, [preview]);
      if (!merged.changed) return;

      const event = adaptMessageEnrich(captureIngressMetadata({
        chatId,
        messageId: messageIdStr,
        linkPreviews: [preview],
      }));
      const persisted = deps.store.persistEvent(event);
      activeHandlers.onEvent(chatId, persisted.id, event);
    }).catch(error => {
      if (!stopController.signal.aborted)
        log.withError(error).withFields({ chatId, messageId: messageIdStr }).error('Failed to commit late web page enrichment');
    });
  };

  const handleWebPageUpdate = (webPage: TelegramWebPage, activeHandlers: ChatPlatformHandlers): void => {
    if (stopController.signal.aborted) return;
    const now = Date.now();
    pruneWebPageMaps(now);

    if (webPage.kind === 'pending') return;

    recentWebPages.set(webPage.id, { webPage, expiresAt: now + WEB_PAGE_TRACKER_TTL_MS });

    const waiters = webPageWaiters.get(webPage.id);
    if (waiters) {
      webPageWaiters.delete(webPage.id);
      for (const resolve of waiters) resolve(webPage);
    }

    const lateTarget = lateWebPageTargets.get(webPage.id);
    if (lateTarget) {
      lateWebPageTargets.delete(webPage.id);
      if (webPage.kind === 'ready')
        dispatchLateWebPageEnrich(lateTarget.chatId, lateTarget.messageId, webPage, activeHandlers);
    }
  };

  const createNativeWebPageHint = (
    webPage: TelegramWebPage | undefined,
    chatId: string,
    messageId: number,
  ): { hint?: NativeWebPageHint; pendingTracker?: { webPageId: string; wasConsumed: () => boolean } } => {
    if (!webPage) return {};

    // UpdateChannelWebPage/UpdateWebPage can arrive before prepare runs (e.g. while held at startup or waiting on prepareLimit).
    const recent = webPage.kind === 'pending' ? recentWebPages.get(webPage.id) : undefined;
    const effective = recent && recent.expiresAt > Date.now() ? recent.webPage : webPage;
    if (effective.kind === 'ready')
      return { hint: { kind: 'ready', page: toNativeWebPageData(effective, chatId, messageId) } };
    if (effective.kind === 'empty') return {};

    let consumed = false;
    const waitForUpdate = (signal: AbortSignal): Promise<NativeWebPageData | null> => {
      const hit = recentWebPages.get(effective.id);
      if (hit && hit.expiresAt > Date.now()) {
        consumed = true;
        return Promise.resolve(
          hit.webPage.kind === 'ready' ? toNativeWebPageData(hit.webPage, chatId, messageId) : null,
        );
      }
      const effectiveSignal = AbortSignal.any([signal, stopController.signal]);
      if (effectiveSignal.aborted) return Promise.resolve(null);

      return new Promise<NativeWebPageData | null>(resolve => {
        const settle = (updated: ResolvedTelegramWebPage): void => {
          effectiveSignal.removeEventListener('abort', onAbort);
          consumed = true;
          resolve(updated.kind === 'ready' ? toNativeWebPageData(updated, chatId, messageId) : null);
        };
        const onAbort = (): void => {
          const set = webPageWaiters.get(effective.id);
          set?.delete(settle);
          if (set?.size === 0) webPageWaiters.delete(effective.id);
          resolve(null);
        };
        effectiveSignal.addEventListener('abort', onAbort, { once: true });
        let set = webPageWaiters.get(effective.id);
        if (!set) {
          set = new Set();
          webPageWaiters.set(effective.id, set);
        }
        set.add(settle);
      });
    };

    return {
      hint: {
        kind: 'pending',
        ...(effective.url ? { url: effective.url } : {}),
        waitForUpdate,
      },
      pendingTracker: {
        webPageId: effective.id,
        wasConsumed: () => consumed,
      },
    };
  };

  const registerLateWebPageIfNeeded = (
    chatId: string,
    messageId: number,
    webPageId: string,
    activeHandlers: ChatPlatformHandlers,
  ): void => {
    const now = Date.now();
    pruneWebPageMaps(now);
    const recent = recentWebPages.get(webPageId);
    if (recent) {
      if (recent.webPage.kind === 'ready')
        dispatchLateWebPageEnrich(chatId, messageId, recent.webPage, activeHandlers);
      return;
    }
    lateWebPageTargets.set(webPageId, { chatId, messageId, expiresAt: now + WEB_PAGE_TRACKER_TTL_MS });
  };

  const isRecoveredDuplicate = (chatId: string, messageId: number, fromRecovery?: boolean): boolean => {
    const recoveredTop = recoveredTopByChat.get(chatId);
    return !fromRecovery && recoveredTop != null && messageId <= recoveredTop
      && deps.store.messageExists(chatId, String(messageId));
  };

  const runRetryableOrDegrade = async <T>(params: {
    chatId: string;
    messageId: string;
    signal: AbortSignal;
    fromRecovery?: boolean;
    degradeMessage: string;
    run: () => Promise<T>;
    degrade: () => T;
  }): Promise<T> => {
    const fromRecovery = params.fromRecovery ?? false;
    try {
      return await retryTransient(() => params.run(), {
        maxRetries: fromRecovery ? RECOVERY_MAX_RETRIES : Infinity,
        baseDelayMs: 1_000,
        maxDelayMs: fromRecovery ? 15_000 : 30_000,
        ...(fromRecovery ? { maxRetryTimeMs: RECOVERY_MAX_RETRY_TIME_MS } : {}),
        signal: params.signal,
        shouldRetry: error => !isPermanentInboundError(error) && !isProgrammerError(error),
        onRetry: ({ error, attempt, delayMs }) => {
          log.withError(error).withFields({
            chatId: params.chatId,
            attempt,
            retryInMs: delayMs,
            ...(fromRecovery ? { fromRecovery: true } : {}),
          }).error('Inbound processing failed; retrying');
        },
      });
    } catch (error) {
      if (params.signal.aborted) throw error;
      if (isPermanentInboundError(error) || (fromRecovery && !isProgrammerError(error))) {
        log.withError(error).withFields({
          chatId: params.chatId,
          messageId: params.messageId,
          ...(fromRecovery ? { fromRecovery: true } : {}),
        }).warn(params.degradeMessage);
        return params.degrade();
      }
      throw error;
    }
  };

  const userAvatarKey = (chatId: string, userId: string): string => `${chatId}:${userId}`;

  const applyMemberRole = <T extends { chatId: string; sender?: TelegramUser }>(item: T): T => {
    if (!item.sender) return item;
    const nextSender = memberCache.applyToUser(item.chatId, item.sender);
    return nextSender !== item.sender ? { ...item, sender: nextSender } : item;
  };

  const applyReactionRoles = (
    chatId: string,
    changes: readonly TelegramReactionChange[],
  ): TelegramReactionChange[] =>
    changes.map(change => {
      if (!change.actor) return change;
      const nextActor = memberCache.applyToUser(chatId, change.actor);
      return nextActor !== change.actor ? { ...change, actor: nextActor } : change;
    });

  const resolveSenderAvatar = (
    msg: IngressTelegramMessage,
    avatarReady: boolean | undefined,
  ): IngressTelegramMessage => {
    if (!msg.sender || avatarReady !== false || msg.sender.avatarPhotoId === undefined)
      return msg;
    // Keep the last ready avatar for this chat when available; dropping it directly
    // would trigger a false `avatar="removed"` diff.
    const prior = lastReadyUserAvatar.get(userAvatarKey(msg.chatId, msg.sender.id));
    if (prior !== undefined)
      return { ...msg, sender: { ...msg.sender, avatarPhotoId: prior } };
    const rest = { ...msg.sender };
    delete rest.avatarPhotoId;
    return { ...msg, sender: rest };
  };

  const enrichChatAvatar = async (
    chatId: string,
    photoId: string,
  ): Promise<boolean> => {
    if (!deps.enricher || !deps.configuredChatIds.has(chatId)) return true;
    return await deps.enricher.enrichAvatar({
      chatId,
      avatar: {
        photoId,
        kind: 'chat',
        download: (signal: AbortSignal) => userbot.downloadChatProfilePhoto(chatId, { photoId, signal }),
      },
      signal: stopController.signal,
    });
  };

  const adaptRemotePinnedMessage = (chatId: string, msg: TelegramMessage): ChatPinnedMessage => {
    const sender = msg.sender ? memberCache.applyToUser(chatId, msg.sender) : undefined;
    return adaptPinnedMessage(sender ? { ...msg, sender } : msg);
  };

  const runCommitRpc = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    const deadlineMs = Date.now() + COMMIT_RPC_TIMEOUT_MS;
    return await retryTransient(
      () => {
        const remainingMs = Math.max(1, deadlineMs - Date.now());
        return withTimeout(fn(), remainingMs, label, stopController.signal);
      },
      {
        maxRetries: 2,
        baseDelayMs: 300,
        maxDelayMs: 1_500,
        maxRetryTimeMs: COMMIT_RPC_TIMEOUT_MS,
        signal: stopController.signal,
        shouldRetry: err => !isInaccessibleChatError(err) && isTransientError(err),
      },
    );
  };

  const resolvePinnedMessage = async (chatId: string, messageId: number): Promise<ChatPinnedMessage> => {
    const local = deps.store.loadPinnedMessage(chatId, String(messageId));
    if (local) return local;
    try {
      const remote = await runCommitRpc(
        `fetchMessage(${chatId}, ${messageId})`,
        () => userbot.fetchMessage(chatId, messageId),
      );
      if (remote) return adaptRemotePinnedMessage(chatId, remote);
      return { messageId: String(messageId), plainText: '' };
    } catch (error) {
      if (stopController.signal.aborted) throw error;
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
    ?? chatProfileCache.seedIfAbsent(chatId, deps.store.loadLatestChatProfile(chatId));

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
        ...(params.actor ? { actor: adaptUser(params.actor) } : {}),
        origin: params.origin,
      },
    };
    const persisted = deps.store.persistEvent(event);
    chatProfileCache.set(params.chatId, params.profile);
    if (!deps.configuredChatIds.has(params.chatId)) return;
    activeHandlers.onEvent(params.chatId, persisted.id, event);
  };

  const resolveTruncatedRichContent = async <T extends IngressTelegramMessage | IngressTelegramMessageEdit>(
    record: T,
    signal: AbortSignal,
    fromRecovery = false,
  ): Promise<T> => {
    if (!record.richContentTruncated) return record;
    const full = await runRetryableOrDegrade({
      chatId: record.chatId,
      messageId: String(record.messageId),
      signal,
      fromRecovery,
      degradeMessage: 'Failed to fetch full rich message content; preserving truncated message',
      run: () => raceWithAbort(userbot.fetchRichMessageContent(record.chatId, record.messageId), signal),
      degrade: () => undefined,
    });
    const resolved: T = { ...record };
    delete resolved.richContentTruncated;
    if (full) {
      resolved.text = full.text;
      resolved.richContent = full.richContent;
    }
    return resolved;
  };

  const prepareEnrichedRecord = async <T extends IngressTelegramMessage | IngressTelegramMessageEdit>(
    rawRecord: T,
    options: {
      avatar?: InboundAvatarHint;
      fromRecovery?: boolean;
      getExtraSpans?: (resolved: T) => Array<{ text: string; entities?: MessageEntity[] }>;
    } = {},
  ): Promise<{ record: T; linkPreviews: ChatLinkPreview[]; avatarReady?: boolean; pendingWebPageId?: string }> => {
    const isConfigured = deps.configuredChatIds.has(rawRecord.chatId);
    const memberRefreshPromise = isConfigured
      ? memberCache.ensureFresh(rawRecord.chatId)
      : Promise.resolve();
    const record = await resolveTruncatedRichContent(rawRecord, stopController.signal, options.fromRecovery);
    const enricher = isConfigured ? deps.enricher : undefined;
    if (!enricher) {
      const metadataPromise = runRetryableOrDegrade({
        chatId: record.chatId,
        messageId: String(record.messageId),
        signal: stopController.signal,
        ...(options.fromRecovery ? { fromRecovery: true } : {}),
        degradeMessage: 'Metadata resolution degraded after non-retriable or recovery-bounded failure',
        run: () => metadataResolver.resolveMessageMetadata(record, stopController.signal),
        degrade: () => record,
      });
      const [resolved] = await Promise.all([metadataPromise, memberRefreshPromise]);
      return { record: resolved, linkPreviews: [] };
    }

    const messageIdStr = String(record.messageId);
    const { hint, pendingTracker } = createNativeWebPageHint(record.webPage, record.chatId, record.messageId);
    const bestEffortTarget: InboundBestEffortEnrichTarget = {
      chatId: record.chatId,
      messageId: messageIdStr,
      content: adaptMessageContent(record).content,
      ...(options.avatar ? { avatar: options.avatar } : {}),
      ...(hint ? { nativeWebPage: hint } : {}),
      linkPreviews: [],
    };

    const recordAbort = new AbortController();
    const recordSignal = AbortSignal.any([stopController.signal, recordAbort.signal]);
    let lastResolved: T = record;
    const requiredPromise = runRetryableOrDegrade({
      chatId: record.chatId,
      messageId: messageIdStr,
      signal: recordSignal,
      ...(options.fromRecovery ? { fromRecovery: true } : {}),
      degradeMessage: 'Required inbound enrichment degraded after non-retriable or recovery-bounded failure',
      run: async () => {
        const resolved = await metadataResolver.resolveMessageMetadata(record, recordSignal);
        lastResolved = resolved;
        recordSignal.throwIfAborted();
        const mediaTarget: InboundRequiredEnrichTarget = {
          chatId: resolved.chatId,
          messageId: messageIdStr,
          plainText: resolved.text,
          attachments: resolved.attachments ?? [],
          customEmojis: collectCustomEmojis(
            resolved.text,
            resolved.entities,
            resolved.richContent,
            options.getExtraSpans?.(resolved),
            'initialReactions' in resolved ? resolved.initialReactions : undefined,
          ),
          downloadMedia: async () => {
            try {
              return await userbot.downloadMessageMedia(resolved.chatId, resolved.messageId);
            } catch (error) {
              if (isPermanentTelegramError(error))
                throw new NonRetriableEnrichmentError(error instanceof Error ? error.message : String(error), { cause: error });
              throw error;
            }
          },
          attachmentEnrichments: [],
        };
        await enricher.enrichRequired(mediaTarget, recordSignal);
        if (!resolved.attachments) return resolved;
        return {
          ...resolved,
          attachments: mergeAttachmentEnrichments(resolved.attachments, mediaTarget.attachmentEnrichments),
        };
      },
      degrade: () => lastResolved,
    });

    const bestEffortPromise = enricher.enrichBestEffort(bestEffortTarget, recordSignal);

    let enrichedRecord: T;
    try {
      [enrichedRecord] = await Promise.all([requiredPromise, bestEffortPromise, memberRefreshPromise]);
    } catch (error) {
      recordAbort.abort(error);
      void requiredPromise.catch(() => undefined);
      void bestEffortPromise.catch(() => undefined);
      throw error;
    }

    return {
      record: enrichedRecord,
      linkPreviews: bestEffortTarget.linkPreviews,
      ...(bestEffortTarget.avatarReady !== undefined ? { avatarReady: bestEffortTarget.avatarReady } : {}),
      ...(pendingTracker && !pendingTracker.wasConsumed() ? { pendingWebPageId: pendingTracker.webPageId } : {}),
    };
  };

  const prepareReaction = async (
    rawReaction: IngressTelegramReactionUpdate,
  ): Promise<Extract<PreparedItem, { kind: 'reaction' }>> => {
    const isConfigured = deps.configuredChatIds.has(rawReaction.chatId);
    const memberRefreshPromise = isConfigured
      ? memberCache.ensureFresh(rawReaction.chatId)
      : Promise.resolve();

    const hasCustomEmojis = rawReaction.added.some(item => item.reaction.kind === 'custom_emoji')
      || rawReaction.removed.some(item => item.reaction.kind === 'custom_emoji');

    const resolveAndEnrich = async (): Promise<IngressTelegramReactionUpdate> => {
      if (!hasCustomEmojis) return rawReaction;
      let lastResolved = rawReaction;
      return await runRetryableOrDegrade({
        chatId: rawReaction.chatId,
        messageId: String(rawReaction.messageId),
        signal: stopController.signal,
        degradeMessage: 'Reaction custom emoji enrichment degraded after non-retriable failure',
        run: async () => {
          const resolved = await metadataResolver.resolveReactionMetadata(rawReaction, stopController.signal);
          lastResolved = resolved;
          stopController.signal.throwIfAborted();
          if (isConfigured && deps.enricher) {
            const mediaTarget: InboundRequiredEnrichTarget = {
              chatId: resolved.chatId,
              messageId: String(resolved.messageId),
              plainText: '',
              attachments: [],
              customEmojis: [
                ...collectReactionCustomEmojis(resolved.added),
                ...collectReactionCustomEmojis(resolved.removed),
              ],
              downloadMedia: async () => undefined,
              attachmentEnrichments: [],
            };
            await deps.enricher.enrichRequired(mediaTarget, stopController.signal);
          }
          return resolved;
        },
        degrade: () => lastResolved,
      });
    };

    const [resolvedReaction] = await Promise.all([resolveAndEnrich(), memberRefreshPromise]);
    return { kind: 'reaction', reaction: resolvedReaction };
  };

  const prepareInboundItem = async (
    item: Extract<InboundItem, { kind: 'message' | 'edit' | 'reaction' }>,
  ): Promise<PreparedItem | undefined> => {
    if (stopController.signal.aborted) return undefined;

    if (item.kind === 'reaction')
      return await prepareReaction(item.reaction);

    if (item.kind === 'message') {
      const msg = item.message;
      if (isRecoveredDuplicate(msg.chatId, msg.messageId, item.fromRecovery))
        return undefined;

      const chatProfileAction = classifyChatProfileAction(msg);
      if (chatProfileAction) {
        const avatarPromise = chatProfileAction.kind === 'photo_edit' && chatProfileAction.photoId
          ? enrichChatAvatar(msg.chatId, chatProfileAction.photoId)
          : Promise.resolve(undefined);
        const memberRefreshPromise = deps.configuredChatIds.has(msg.chatId)
          ? memberCache.ensureFresh(msg.chatId)
          : Promise.resolve();
        const [avatarReady] = await Promise.all([avatarPromise, memberRefreshPromise]);
        return {
          kind: 'chat_profile',
          message: msg,
          action: chatProfileAction,
          ...(avatarReady !== undefined ? { avatarReady } : {}),
          ...(item.fromRecovery ? { fromRecovery: true } : {}),
        };
      }

      const isServiceMsg = adaptServiceEvent(msg) !== null;
      const avatarSender = !isServiceMsg && msg.sender && msg.sender.id !== botUserId ? msg.sender : undefined;
      const avatarPhotoId = avatarSender?.avatarPhotoId;
      const avatar: InboundAvatarHint | undefined = avatarSender && avatarPhotoId
        ? {
            photoId: avatarPhotoId,
            kind: 'user',
            download: signal => userbot.downloadUserProfilePhoto(avatarSender.id, {
              photoId: avatarPhotoId,
              ...(avatarSender.accessHash ? { accessHash: avatarSender.accessHash } : {}),
              signal,
            }),
          }
        : undefined;

      const prepared = await prepareEnrichedRecord(msg, {
        ...(avatar ? { avatar } : {}),
        ...(item.fromRecovery ? { fromRecovery: true } : {}),
        getExtraSpans: resolved => [
          ...(resolved.replyQuote ? [resolved.replyQuote] : []),
          ...(resolved.externalReply?.quote ? [resolved.externalReply.quote] : []),
        ],
      });
      return {
        kind: 'message',
        message: prepared.record,
        linkPreviews: prepared.linkPreviews,
        ...(prepared.avatarReady !== undefined ? { avatarReady: prepared.avatarReady } : {}),
        ...(item.fromRecovery ? { fromRecovery: true } : {}),
        ...(prepared.pendingWebPageId ? { pendingWebPageId: prepared.pendingWebPageId } : {}),
      };
    }

    const prepared = await prepareEnrichedRecord(item.edit);
    return {
      kind: 'edit',
      edit: prepared.record,
      linkPreviews: prepared.linkPreviews,
      ...(prepared.pendingWebPageId ? { pendingWebPageId: prepared.pendingWebPageId } : {}),
    };
  };

  const commitPrepared = async (prepared: PreparedItem, activeHandlers: ChatPlatformHandlers): Promise<void> => {
    if (prepared.kind === 'chat_profile') {
      const msg = applyMemberRole(prepared.message);
      if (isRecoveredDuplicate(msg.chatId, msg.messageId, prepared.fromRecovery))
        return;

      deps.store.persistMessage(toArchiveMessage(msg));
      const prev = getOrSeedChatProfile(msg.chatId);
      const { action } = prepared;
      let next: ChatProfile | undefined;

      if (action.kind === 'title') {
        next = withChatTitle(prev, action.title);
      } else if (action.kind === 'photo_edit') {
        if (action.photoId && prepared.avatarReady !== false)
          next = withChatAvatar(prev, action.photoId);
      } else if (action.kind === 'photo_delete') {
        next = withChatAvatar(prev, undefined);
      } else if (action.kind === 'pin') {
        if (action.messageId > 0 && prev?.pinnedMessage?.messageId !== String(action.messageId)) {
          const pinnedMessage = await resolvePinnedMessage(msg.chatId, action.messageId);
          if (stopController.signal.aborted) return;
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
      return;
    }

    if (prepared.kind === 'reaction') {
      const enriched: IngressTelegramReactionUpdate = {
        ...prepared.reaction,
        added: applyReactionRoles(prepared.reaction.chatId, prepared.reaction.added),
        removed: applyReactionRoles(prepared.reaction.chatId, prepared.reaction.removed),
      };
      const event = adaptReaction(enriched);
      const persisted = deps.store.persistEvent(event);
      if (!deps.configuredChatIds.has(enriched.chatId)) return;
      activeHandlers.onEvent(enriched.chatId, persisted.id, event);
      return;
    }

    if (prepared.kind === 'message') {
      const rawMsg = prepared.message;
      if (isRecoveredDuplicate(rawMsg.chatId, rawMsg.messageId, prepared.fromRecovery))
        return;

      const isConfigured = deps.configuredChatIds.has(rawMsg.chatId);
      const withRoleBase = applyMemberRole(rawMsg);
      const withRole: IngressTelegramMessage = withRoleBase.initialReactions
        ? {
            ...withRoleBase,
            initialReactions: applyReactionRoles(withRoleBase.chatId, withRoleBase.initialReactions),
          }
        : withRoleBase;
      const serviceEvent = adaptServiceEvent(withRole);
      const trackAvatar = isConfigured
        && serviceEvent === null
        && withRole.sender != null
        && withRole.sender.id !== botUserId;
      const msg = trackAvatar
        ? resolveSenderAvatar(withRole, prepared.avatarReady)
        : withRole;
      const event = serviceEvent ?? adaptMessage(msg, prepared.linkPreviews);
      const persisted = deps.store.inTransaction(() => {
        deps.store.persistMessage(toArchiveMessage(msg));
        return deps.store.persistEvent(event);
      });
      if (persisted.deduplicatedEcho || !isConfigured) return;
      if (trackAvatar && withRole.sender) {
        const key = userAvatarKey(withRole.chatId, withRole.sender.id);
        if (withRole.sender.avatarPhotoId === undefined)
          lastReadyUserAvatar.delete(key);
        else if (prepared.avatarReady === true)
          lastReadyUserAvatar.set(key, withRole.sender.avatarPhotoId);
      }
      if (prepared.pendingWebPageId)
        registerLateWebPageIfNeeded(msg.chatId, msg.messageId, prepared.pendingWebPageId, activeHandlers);
      activeHandlers.onEvent(msg.chatId, persisted.id, event);
      return;
    }

    const edit = applyMemberRole(prepared.edit);
    const event = adaptEdit(edit, prepared.linkPreviews);
    const latest = deps.store.loadLatestEventContent(edit.chatId, String(edit.messageId));
    // Telegram fires edit updates for reactions and link previews with unchanged content and attachments.
    if (
      latest
      && JSON.stringify(latest.content) === JSON.stringify(event.payload.content)
      && JSON.stringify(latest.attachments) === JSON.stringify(event.payload.attachments)
    ) {
      return;
    }

    const persisted = deps.store.inTransaction(() => {
      deps.store.persistMessageEdit({
        chatId: edit.chatId,
        messageId: String(edit.messageId),
        ...(edit.sender ? { sender: toArchiveUser(edit.sender) } : {}),
        editDate: edit.editDate,
        text: edit.text,
        attachments: edit.attachments,
        raw: edit,
      });
      return deps.store.persistEvent(event);
    });
    if (!deps.configuredChatIds.has(edit.chatId)) return;
    if (prepared.pendingWebPageId)
      registerLateWebPageIfNeeded(edit.chatId, edit.messageId, prepared.pendingWebPageId, activeHandlers);
    activeHandlers.onEvent(edit.chatId, persisted.id, event);
  };

  const persistDelete = (del: IngressTelegramMessageDelete): { id: number; event: ChatEvent } => {
    const event = adaptDelete(del);
    const persisted = deps.store.inTransaction(() => {
      deps.store.persistMessageDelete({
        chatId: del.chatId,
        messageIds: del.messageIds.map(String),
        receivedAtMs: del.receivedAtMs,
      });
      return deps.store.persistEvent(event);
    });
    return { id: persisted.id, event };
  };

  const commitPinnedUpdate = async (
    update: IngressPinnedUpdate,
    activeHandlers: ChatPlatformHandlers,
  ): Promise<void> => {
    if (stopController.signal.aborted || update.messageIds.length === 0) return;
    const { chatId } = update;
    const prev = getOrSeedChatProfile(chatId);
    let next: ChatProfile;

    if (update.pinned) {
      const latestPinId = Math.max(...update.messageIds);
      if (prev?.pinnedMessage?.messageId === String(latestPinId)) return;
      const pinnedMessage = await resolvePinnedMessage(chatId, latestPinId);
      if (stopController.signal.aborted) return;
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
        if (stopController.signal.aborted) return;
        if (error instanceof RpcTimeoutError) {
          log.withError(error).withFields({ chatId, timeoutMs: COMMIT_RPC_TIMEOUT_MS })
            .warn('Timed out fetching latest pinned message after unpin; clearing pinned snapshot');
          nextPinnedRaw = undefined;
        } else {
          throw error;
        }
      }
      if (stopController.signal.aborted) return;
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
    if (stopController.signal.aborted) return;
    let remote: TelegramChatProfile | null;
    try {
      remote = await runCommitRpc(
        `fetchChatProfile(${chatId})`,
        () => userbot.fetchChatProfile(chatId),
      );
    } catch (error) {
      if (stopController.signal.aborted) return;
      log.withError(error).withFields({ chatId }).warn('Failed to refresh group sticker pack after channel update');
      return;
    }
    if (!remote || stopController.signal.aborted) return;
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

  const enqueueChat = (chatId: string, item: InboundItem, activeHandlers: ChatPlatformHandlers): void => {
    if (stopController.signal.aborted) return;
    const commitQueue = getCommitQueue(chatId);

    if (item.kind === 'delete') {
      void commitQueue.add(() => {
        const persisted = persistDelete(item.del);
        if (!deps.configuredChatIds.has(item.del.chatId)) return;
        activeHandlers.onEvent(item.del.chatId, persisted.id, persisted.event);
      }).catch(error => {
        if (!stopController.signal.aborted)
          log.withError(error).withFields({ chatId }).error('Inbound delete commit failed');
      });
      return;
    }

    if (item.kind === 'pinned_update') {
      void commitQueue.add(async () => {
        await commitPinnedUpdate(item.update, activeHandlers);
      }).catch(error => {
        if (!stopController.signal.aborted)
          log.withError(error).withFields({ chatId }).error('Inbound pinned update failed');
      });
      return;
    }

    // Start enrichment immediately in the bounded parallel pool while preserving
    // strict per-chat commit order via `commitQueue`.
    const preparedPromise = prepareLimit(async () => {
      try {
        return await prepareInboundItem(item);
      } catch (error) {
        if (stopController.signal.aborted) return undefined;
        throw error;
      }
    });
    void preparedPromise.catch(() => undefined);

    void commitQueue.add(async () => {
      const prepared = await preparedPromise;
      if (!prepared || stopController.signal.aborted) return;
      await commitPrepared(prepared, activeHandlers);
    }).catch(error => {
      if (!stopController.signal.aborted)
        log.withError(error).withFields({ chatId }).error('Inbound processing failed with non-retriable error');
    });
  };

  const downloadMessageMedia = async (chatId: string, messageId: string): Promise<Buffer | undefined> =>
    await userbot.downloadMessageMedia(chatId, parseTelegramMessageId(messageId));

  const downloadWebPagePhoto = async (chatId: string, messageId: string): Promise<Buffer | undefined> =>
    await userbot.downloadWebPagePhoto(chatId, parseTelegramMessageId(messageId));

  const downloadUserAvatar = async (userId: string, photoId: string): Promise<Buffer | undefined> =>
    await userbot.downloadUserProfilePhoto(userId, { photoId });

  const downloadChatAvatar = async (chatId: string, photoId: string): Promise<Buffer | undefined> =>
    await userbot.downloadChatProfilePhoto(chatId, { photoId });

  const syncChatProfiles = async (
    observedAtMs: number,
    activeHandlers: ChatPlatformHandlers,
  ): Promise<void> => {
    const utcOffsetMin = -new Date(observedAtMs).getTimezoneOffset();
    await Promise.all([...deps.configuredChatIds].map(async chatId => {
      const persisted = deps.store.loadLatestChatProfile(chatId);
      chatProfileCache.seedIfAbsent(chatId, persisted);

      let remote: TelegramChatProfile | null;
      try {
        remote = await retryTransient(
          () => userbot.fetchChatProfile(chatId),
          {
            maxRetries: 2,
            baseDelayMs: 500,
            maxDelayMs: 3_000,
            signal: stopController.signal,
            shouldRetry: err => !isInaccessibleChatError(err) && isTransientError(err),
            onRetry: ({ error, attempt, maxRetries, delayMs }) => {
              log.withError(error).withFields({ chatId, attempt, maxRetries, delayMs })
                .warn('Transient chat profile sync error; retrying');
            },
          },
        );
      } catch (error) {
        if (!stopController.signal.aborted)
          log.withError(error).withFields({ chatId }).warn('Failed to sync chat profile on startup');
        return;
      }
      if (!remote || stopController.signal.aborted) return;

      let avatarPhotoId: string | undefined;
      if (remote.avatarPhotoId) {
        const ready = await enrichChatAvatar(chatId, remote.avatarPhotoId);
        if (stopController.signal.aborted) return;
        avatarPhotoId = ready ? remote.avatarPhotoId : persisted?.avatarPhotoId;
      }

      let pinnedMessage: ChatPinnedMessage | undefined;
      if (remote.pinnedMessage) {
        pinnedMessage = adaptRemotePinnedMessage(chatId, remote.pinnedMessage);
      } else if (remote.pinnedMessageId != null) {
        pinnedMessage = deps.store.loadPinnedMessage(chatId, String(remote.pinnedMessageId))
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

  const dispatchOrHold = (item: InboundItem, activeHandlers: ChatPlatformHandlers): void => {
    if (heldInbound) heldInbound.push(item);
    else enqueueChat(item.chatId, item, activeHandlers);
  };

  const recoverMissedMessages = async (observedAtMs: number): Promise<InboundItem[]> => {
    const items: InboundItem[] = [];
    for (const [chatId, topId] of userbot.dialogTopMessageIds()) {
      if (!knownChats.has(chatId)) continue;
      const archivedTop = deps.store.loadArchivedTopMessageId(chatId);
      if (archivedTop == null || topId <= archivedTop) continue;

      recoveredTopByChat.set(chatId, topId);
      log.withFields({ chatId, archivedTop, topId }).log('Recovering missed messages');
      const missed = await retryTransient(
        () => userbot.fetchMessageRange(chatId, archivedTop, topId),
        {
          maxRetries: 2,
          baseDelayMs: 500,
          maxDelayMs: 3_000,
          signal: stopController.signal,
          shouldRetry: err => !isInaccessibleChatError(err) && isTransientError(err),
          onRetry: ({ error, attempt, maxRetries, delayMs }) => {
            log.withError(error).withFields({ chatId, attempt, maxRetries, delayMs })
              .warn('Transient missed-message recovery error; retrying');
          },
        },
      );
      for (const msg of missed) {
        items.push({
          kind: 'message',
          chatId,
          message: captureIngressMetadata(msg, observedAtMs),
          fromRecovery: true,
        });
      }
    }
    return items;
  };

  const recordSelfSent = (
    chatId: string,
    sent: SentMessage,
    replyToMessageId: number | undefined,
    attachments: Attachment[] = [],
  ): void => {
    const info = bot.botInfo();
    if (!info) throw new Error('Bot info unavailable when recording self-sent message');

    const synthetic: IngressTelegramMessage = captureIngressMetadata({
      source: 'bot',
      chatId,
      messageId: sent.messageId,
      sender: {
        id: botUserId,
        firstName: info.firstName,
        username: info.username,
        isBot: true,
      },
      date: sent.date,
      text: sent.text,
      entities: sent.entities ?? [],
      ...(sent.richContent ? { richContent: sent.richContent } : {}),
      replyToMessageId,
      attachments,
    });
    const event = adaptMessage(synthetic);
    event.payload.isSelfSent = true;
    deps.store.inTransaction(() => {
      deps.store.persistMessage(toArchiveMessage(synthetic), { synthetic: true });
      deps.store.persistEvent(event);
    });
  };

  const sendMessage: ChatPlatform['sendMessage'] = async (chatId, text, replyToMessageId, attachments) => {
    const replyToNum = replyToMessageId !== undefined ? parseTelegramMessageId(replyToMessageId) : undefined;
    if (!attachments || attachments.length === 0) {
      const sentList = await bot.sendMessage(chatId, text, { replyToMessageId: replyToNum });
      for (let i = 0; i < sentList.length; i++)
        recordSelfSent(chatId, sentList[i]!, i === 0 ? replyToNum : undefined);
      const first = sentList[0]!;
      return { messageId: String(first.messageId), date: first.date };
    }

    const buffers = await Promise.all(attachments.map(att => deps.readFile(att.path)));
    if (attachments.length === 1) {
      const att = attachments[0]!;
      const fileName = att.fileName ?? att.path.split('/').pop();
      const sent = await bot.sendAttachment(chatId, { type: att.type, buffer: buffers[0]! }, {
        replyToMessageId: replyToNum,
        fileName,
        caption: text || undefined,
      });
      recordSelfSent(chatId, sent, replyToNum, [{ type: att.type, fileName }]);
      return { messageId: String(sent.messageId), date: sent.date };
    }

    const items = attachments.map((att, i) => ({
      type: (MEDIA_GROUP_TYPES.has(att.type) ? att.type : 'document') as 'photo' | 'video' | 'audio' | 'document',
      buffer: buffers[i]!,
      fileName: att.fileName ?? att.path.split('/').pop(),
      caption: i === 0 && text ? text : undefined,
    }));
    const sentList = await bot.sendMediaGroup(chatId, items, { replyToMessageId: replyToNum });
    for (let i = 0; i < sentList.length; i++)
      recordSelfSent(chatId, sentList[i]!, replyToNum, [{ type: items[i]!.type, fileName: items[i]!.fileName }]);
    const first = sentList[0]!;
    return { messageId: String(first.messageId), date: first.date };
  };

  const sendSticker: ChatPlatform['sendSticker'] = async (chatId, sticker, replyToMessageId, caption) => {
    const replyToNum = replyToMessageId !== undefined ? parseTelegramMessageId(replyToMessageId) : undefined;
    if (sticker.kind === 'pack') {
      const sent = await bot.sendPackSticker(
        chatId,
        { packId: sticker.packId, documentId: sticker.sticker.documentId },
        { replyToMessageId: replyToNum },
      );
      const mimeType = sticker.sticker.format === 'animated'
        ? 'application/x-tgsticker'
        : sticker.sticker.format === 'video'
          ? 'video/webm'
          : 'image/webp';
      const baseAttachment: Attachment = {
        type: 'sticker',
        mimeType,
        documentId: sticker.sticker.documentId,
        stickerSetName: sticker.title,
        stickerSetShortName: sticker.packId,
        ...(sticker.sticker.emoji ? { emoji: sticker.sticker.emoji } : {}),
        ...(sticker.sticker.width !== undefined ? { width: sticker.sticker.width } : {}),
        ...(sticker.sticker.height !== undefined ? { height: sticker.sticker.height } : {}),
        ...(sticker.sticker.durationSec !== undefined ? { duration: sticker.sticker.durationSec } : {}),
        ...(sticker.sticker.format === 'animated' ? { isAnimatedSticker: true } : {}),
        ...(sticker.sticker.format === 'video' ? { isVideoSticker: true } : {}),
      };
      let enriched: Attachment[] = [baseAttachment];
      if (deps.enricher) {
        const enrichTarget: InboundRequiredEnrichTarget = {
          chatId,
          messageId: String(sent.messageId),
          plainText: '',
          attachments: [baseAttachment],
          customEmojis: [],
          downloadMedia: () => bot.downloadPackSticker(sticker.packId, sticker.sticker.documentId),
          attachmentEnrichments: [{}],
        };
        await deps.enricher.enrichRequired(enrichTarget);
        enriched = mergeAttachmentEnrichments([baseAttachment], enrichTarget.attachmentEnrichments);
      }
      recordSelfSent(chatId, sent, replyToNum, enriched);
      return { messageId: String(sent.messageId), date: sent.date };
    }

    const sourceMessageId = parseTelegramMessageId(sticker.sourceMessageId);
    const sent = await bot.sendSticker(chatId, {
      attachment: sticker.attachment,
      downloadMedia: () => userbot.downloadMessageMedia(chatId, sourceMessageId),
    }, {
      replyToMessageId: replyToNum,
      ...(caption ? { caption } : {}),
    });
    recordSelfSent(chatId, sent, replyToNum, [{ ...sticker.attachment }]);
    return { messageId: String(sent.messageId), date: sent.date };
  };

  const moderation = createModerationService({
    api: createModerationApi(bot.raw()),
    findAuthor: (chatId, messageId) => deps.store.findModerationAuthor(chatId, messageId),
    loadMessageIds: (chatId, userId) =>
      deps.store.loadModerationMessageIds(chatId, userId)
        .map(Number)
        .filter(id => Number.isInteger(id) && id > 0)
        .sort((a, b) => a - b),
    botUserId,
    enabledChatIds: deps.moderationEnabledChatIds,
    publishDeletions: (chatId, messageIds) => {
      persistDelete(captureIngressMetadata({ chatId, messageIds }));
    },
    logger: deps.logger,
  });

  const start = async (activeHandlers: ChatPlatformHandlers): Promise<void> => {
    heldInbound = [];

    userbot.onMessage(msg => {
      knownChats.add(msg.chatId);
      dispatchOrHold({
        kind: 'message',
        chatId: msg.chatId,
        message: captureIngressMetadata(msg),
      }, activeHandlers);
    });
    userbot.onMessageEdit(edit => {
      if (!knownChats.has(edit.chatId)) return;
      dispatchOrHold({ kind: 'edit', chatId: edit.chatId, edit: captureIngressMetadata(edit) }, activeHandlers);
    });
    userbot.onMessageDelete(del => {
      if (!knownChats.has(del.chatId)) return;
      dispatchOrHold({
        kind: 'delete',
        chatId: del.chatId,
        del: captureIngressMetadata(del),
      }, activeHandlers);
    });
    userbot.onReactionUpdate(reaction => {
      if (!knownChats.has(reaction.chatId)) return;
      dispatchOrHold({
        kind: 'reaction',
        chatId: reaction.chatId,
        reaction: captureIngressMetadata(reaction),
      }, activeHandlers);
    });
    userbot.onTyping((event: TypingEvent) => {
      if (!deps.configuredChatIds.has(event.chatId)) return;
      const isBot = event.isBot ?? (event.userId === botUserId ? true : undefined);
      activeHandlers.onTyping(event.chatId, event.userId, isBot);
    });
    userbot.onWebPageUpdate(webPage => handleWebPageUpdate(webPage, activeHandlers));
    userbot.onParticipantUpdate(memberCache.applyUpdate);
    userbot.onPinnedUpdate(update => {
      if (!knownChats.has(update.chatId)) return;
      dispatchOrHold({
        kind: 'pinned_update',
        chatId: update.chatId,
        update: captureIngressMetadata(update),
      }, activeHandlers);
    });
    userbot.onChannelUpdate(chatId => {
      if (stopController.signal.aborted || heldInbound || !deps.configuredChatIds.has(chatId))
        return;
      if (pendingChannelProfileRefreshes.has(chatId)) return;
      pendingChannelProfileRefreshes.add(chatId);
      void getCommitQueue(chatId).add(() => commitChannelUpdate(chatId, activeHandlers)).catch(error => {
        if (!stopController.signal.aborted)
          log.withError(error).withFields({ chatId }).error('Inbound channel update commit failed');
      });
    });

    // Capture reconnect time before userbot.start() so recovered messages and startup
    // profile sync always sort at or before live messages held during startup.
    const reconnectedAtMs = Date.now();
    await userbot.start();
    await memberCache.warmAll(deps.configuredChatIds);
    // Start the bot client before syncing/enriching recovered messages so bot-backed
    // lookups (e.g. custom emoji metadata) are ready, and drain recovered commits
    // before releasing held live updates so ChatSessions never probe partial/stale tails.
    await bot.start();
    await syncChatProfiles(reconnectedAtMs, activeHandlers);
    const recovered = await recoverMissedMessages(reconnectedAtMs);

    for (const item of recovered) enqueueChat(item.chatId, item, activeHandlers);
    await Promise.all([...commitQueues.values()].map(queue => queue.onIdle()));

    const liveHeld = heldInbound;
    heldInbound = undefined;
    for (const item of liveHeld) enqueueChat(item.chatId, item, activeHandlers);
  };

  const stop = async (): Promise<void> => {
    stopController.abort();
    prepareLimit.clearQueue();
    pendingChannelProfileRefreshes.clear();
    webPageWaiters.clear();
    lateWebPageTargets.clear();
    recentWebPages.clear();
    const queues = [...commitQueues.values()];
    for (const queue of queues) queue.clear();
    await Promise.all(queues.map(queue => queue.onIdle()));
    await Promise.allSettled([userbot.stop(), bot.stop()]);
  };

  return {
    channelName: 'telegram',
    botUserId,
    get botUsername() { return bot.botInfo()?.username; },
    start,
    stop,
    sendMessage,
    sendSticker,
    setMessageReaction: (chatId, messageId, emoji) =>
      bot.setMessageReaction(chatId, parseTelegramMessageId(messageId), emoji),
    sendTypingAction: chatId => bot.sendTypingAction(chatId),
    setTypingPolling: userbot.setTypingPolling,
    downloadMessageMedia,
    downloadWebPagePhoto,
    downloadUserAvatar,
    downloadChatAvatar,
    getCustomEmojiInfo: ids => bot.getCustomEmojiInfo(ids),
    fetchStickerPack: (packId, knownHash) => bot.fetchStickerPack(packId, knownHash),
    registerCommands: registration => bot.registerCommands(registration),
    banSpammer: (chatId, messageId) => moderation.banSpammer(chatId, messageId),
  };
};
