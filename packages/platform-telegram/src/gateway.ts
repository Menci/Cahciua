import { mergeLinkPreviews } from '@cahciua/contracts';
import type {
  ChatEvent,
  ChatLinkPreview,
  ChatPlatform,
  ChatPlatformHandlers,
  CustomEmojiItem,
  InboundEnrichmentPipeline,
  InboundEnrichTarget,
  NativeWebPageData,
  NativeWebPageHint,
  PlatformArchiveMessage,
  PlatformArchiveUser,
  PlatformStore,
  SendMessageAttachment,
} from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';
import pLimit from 'p-limit';
import PQueue from 'p-queue';
import pRetry from 'p-retry';
import type { StringSession } from 'teleproto/sessions';

import { adaptDelete, adaptEdit, adaptMessage, adaptServiceEvent } from './adaptation';
import { createBotClient } from './bot';
import type { BotClient, SentMessage } from './bot';
import { captureIngressMetadata } from './ingress-meta';
import type { IngressTelegramMessage, IngressTelegramMessageDelete, IngressTelegramMessageEdit } from './ingress-meta';
import type {
  Attachment,
  MessageEntity,
  TelegramMessage,
  TelegramUser,
  TelegramWebPage,
  TelegramWebPageReady,
} from './message';
import { createMetadataResolver } from './message/resolve-metadata';
import { createModerationService } from './moderation';
import { createModerationApi } from './moderation-api';
import { createUserbotClient } from './userbot';
import type { TypingEvent, UserbotClient, WebPageUpdateEvent } from './userbot';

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

type InboundItem =
  | { kind: 'message'; chatId: string; message: IngressTelegramMessage; fromRecovery?: boolean }
  | { kind: 'edit'; chatId: string; edit: IngressTelegramMessageEdit }
  | { kind: 'delete'; chatId: string; del: IngressTelegramMessageDelete };

type PreparedItem =
  | {
    kind: 'message';
    message: IngressTelegramMessage;
    linkPreviews: ChatLinkPreview[];
    fromRecovery?: boolean;
    lateWebPagePending?: { webPageId: string };
  }
  | {
    kind: 'edit';
    edit: IngressTelegramMessageEdit;
    linkPreviews: ChatLinkPreview[];
    lateWebPagePending?: { webPageId: string };
  };

const MEDIA_GROUP_TYPES = new Set(['photo', 'video', 'audio', 'document']);
const INBOUND_PREPARE_CONCURRENCY = 8;
const WEB_PAGE_TRACKER_TTL_MS = 60_000;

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

const collectCustomEmojis = (
  text: string,
  entities?: MessageEntity[],
  extraSpans: Array<{ text: string; entities?: MessageEntity[] }> = [],
): CustomEmojiItem[] =>
  [{ text, entities }, ...extraSpans].flatMap(span => (span.entities ?? []).flatMap(ent => {
    if (ent.type !== 'custom_emoji') return [];
    if (!ent.customEmojiId) throw new Error('Custom emoji entity has no ID');
    return [{
      customEmojiId: ent.customEmojiId,
      fallbackEmoji: span.text.substring(ent.offset, ent.offset + ent.length),
      ...(ent.customEmojiSetName ? { stickerSetName: ent.customEmojiSetName } : {}),
    }];
  }));

const mergeAttachmentEnrichments = (
  attachments: Attachment[] | undefined,
  enrichments: InboundEnrichTarget['attachmentEnrichments'],
): Attachment[] | undefined => {
  if (!attachments) return undefined;
  return attachments.map((att, i) => {
    const enrichment = enrichments[i];
    if (!enrichment) return { ...att };
    return {
      ...att,
      ...(enrichment.thumbnailWebp !== undefined ? { thumbnailWebp: enrichment.thumbnailWebp } : {}),
      ...(enrichment.animationHash !== undefined ? { animationHash: enrichment.animationHash } : {}),
    };
  });
};

export const createTelegramGateway = (deps: TelegramGatewayDeps): ChatPlatform => {
  const { bot, userbot } = deps.clients;
  const log = deps.logger.withContext('telegram');
  const botUserId = bot.botUserId();
  const metadataResolver = createMetadataResolver(userbot.raw());
  const knownChats = new Set<string>([...deps.configuredChatIds, ...deps.store.loadKnownChatIds()]);
  const recoveredTopByChat = new Map<string, number>();

  let heldInbound: InboundItem[] | undefined;
  let activeHandlersRef: ChatPlatformHandlers | undefined;

  const stopController = new AbortController();
  const prepareLimit = pLimit(INBOUND_PREPARE_CONCURRENCY);
  const commitQueues = new Map<string, PQueue>();

  // --- WebPagePending tracker (handles early updates, blocking waiters, and 60s late patches) ---
  const recentWebPages = new Map<string, { webPage: TelegramWebPage; expiresAt: number }>();
  const webPageWaiters = new Map<string, Set<(webPage: TelegramWebPage) => void>>();
  const lateWebPageTargets = new Map<string, { chatId: string; messageId: string; expiresAt: number }>();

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
      ? {
          downloadPhoto: async () =>
            (await userbot.downloadWebPagePhotoById?.(page.id))
            ?? (await userbot.downloadWebPagePhoto?.(chatId, messageId)),
        }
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
    messageId: string,
    page: TelegramWebPageReady,
  ): void => {
    if (stopController.signal.aborted || !deps.enricher?.enrichLateWebPage || !deps.configuredChatIds.has(chatId))
      return;
    const handlers = activeHandlersRef;
    if (!handlers) return;

    const msgNum = Number(messageId);
    const nativePage = toNativeWebPageData(page, chatId, Number.isFinite(msgNum) ? msgNum : 0);
    const enrichPromise = prepareLimit(async () => {
      if (stopController.signal.aborted) return null;
      try {
        return await deps.enricher!.enrichLateWebPage!({ chatId, messageId, page: nativePage });
      } catch (error) {
        if (!stopController.signal.aborted)
          log.withError(error).withFields({ chatId, messageId }).warn('Late web page enrichment failed');
        return null;
      }
    });
    void enrichPromise.catch(() => undefined);

    const queue = getCommitQueue(chatId);
    void queue.add(async () => {
      const preview = await enrichPromise;
      if (!preview || stopController.signal.aborted) return;

      const existing = deps.store.loadMessageLinkPreviews(chatId, messageId);
      const merged = mergeLinkPreviews(existing, [preview]);
      if (!merged.changed) return;

      const nowMs = Date.now();
      const event: ChatEvent = {
        chatId,
        receivedAtMs: nowMs,
        timestampSec: Math.floor(nowMs / 1000),
        utcOffsetMin: -new Date(nowMs).getTimezoneOffset(),
        payload: {
          type: 'message_enrich',
          messageId,
          linkPreviews: [preview],
        },
      };
      const persisted = deps.store.persistEvent(event);
      handlers.onEvent(chatId, persisted.id, event);
    }).catch(error => {
      if (!stopController.signal.aborted)
        log.withError(error).withFields({ chatId, messageId }).error('Failed to commit late web page enrichment');
    });
  };

  const handleWebPageUpdate = (update: WebPageUpdateEvent): void => {
    if (stopController.signal.aborted) return;
    const now = Date.now();
    pruneWebPageMaps(now);

    const { webPage } = update;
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
        dispatchLateWebPageEnrich(lateTarget.chatId, lateTarget.messageId, webPage);
    }
  };

  const createNativeWebPageHint = (
    webPage: TelegramWebPage | undefined,
    chatId: string,
    messageId: number,
  ): { hint?: NativeWebPageHint; pendingTracker?: { webPageId: string; wasConsumed: () => boolean } } => {
    if (!webPage) return {};
    if (webPage.kind === 'ready')
      return { hint: { kind: 'ready', page: toNativeWebPageData(webPage, chatId, messageId) } };
    if (webPage.kind === 'empty')
      return { hint: { kind: 'empty', ...(webPage.url ? { url: webPage.url } : {}) } };

    // Pending: check if UpdateChannelWebPage already arrived before prepare started.
    const recent = recentWebPages.get(webPage.id);
    if (recent && recent.expiresAt > Date.now()) {
      if (recent.webPage.kind === 'ready')
        return { hint: { kind: 'ready', page: toNativeWebPageData(recent.webPage, chatId, messageId) } };
      if (recent.webPage.kind === 'empty')
        return { hint: { kind: 'empty', ...(recent.webPage.url ? { url: recent.webPage.url } : {}) } };
    }

    let consumed = false;
    const waitForUpdate = (signal: AbortSignal): Promise<NativeWebPageData | null> => {
      const hit = recentWebPages.get(webPage.id);
      if (hit && hit.expiresAt > Date.now()) {
        consumed = true;
        return Promise.resolve(
          hit.webPage.kind === 'ready' ? toNativeWebPageData(hit.webPage, chatId, messageId) : null,
        );
      }
      if (signal.aborted) return Promise.resolve(null);

      return new Promise<NativeWebPageData | null>(resolve => {
        const settle = (updated: TelegramWebPage): void => {
          signal.removeEventListener('abort', onAbort);
          consumed = true;
          resolve(updated.kind === 'ready' ? toNativeWebPageData(updated, chatId, messageId) : null);
        };
        const onAbort = (): void => {
          const set = webPageWaiters.get(webPage.id);
          set?.delete(settle);
          if (set?.size === 0) webPageWaiters.delete(webPage.id);
          resolve(null);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        let set = webPageWaiters.get(webPage.id);
        if (!set) {
          set = new Set();
          webPageWaiters.set(webPage.id, set);
        }
        set.add(settle);
      });
    };

    return {
      hint: {
        kind: 'pending',
        webPageId: webPage.id,
        ...(webPage.url ? { url: webPage.url } : {}),
        waitForUpdate,
      },
      pendingTracker: {
        webPageId: webPage.id,
        wasConsumed: () => consumed,
      },
    };
  };

  const registerLateWebPageIfNeeded = (chatId: string, messageId: string, webPageId: string): void => {
    const now = Date.now();
    pruneWebPageMaps(now);
    const recent = recentWebPages.get(webPageId);
    if (recent && recent.expiresAt > now) {
      if (recent.webPage.kind === 'ready')
        dispatchLateWebPageEnrich(chatId, messageId, recent.webPage);
      return;
    }
    lateWebPageTargets.set(webPageId, { chatId, messageId, expiresAt: now + WEB_PAGE_TRACKER_TTL_MS });
  };

  const runRetryable = async <T>(chatId: string, fn: () => Promise<T>): Promise<T> =>
    await pRetry(fn, {
      retries: Infinity,
      minTimeout: 1_000,
      maxTimeout: 30_000,
      randomize: true,
      signal: stopController.signal,
      onFailedAttempt: context => {
        log.withError(context.error).withFields({
          chatId,
          attempt: context.attemptNumber,
          retryInMs: context.retryDelay,
        }).error('Inbound processing failed; retrying');
      },
    });

  const prepareMessageOrEdit = async (
    item: Extract<InboundItem, { kind: 'message' | 'edit' }>,
  ): Promise<PreparedItem | undefined> => {
    if (stopController.signal.aborted) return undefined;

    if (item.kind === 'message') {
      const msg = item.message;
      const recoveredTop = recoveredTopByChat.get(msg.chatId);
      if (!item.fromRecovery && recoveredTop != null && msg.messageId <= recoveredTop
        && deps.store.messageExists(msg.chatId, String(msg.messageId)))
        return undefined;

      const isConfigured = deps.configuredChatIds.has(msg.chatId);
      const previewEvent = adaptMessage(msg);
      const { hint, pendingTracker } = isConfigured && deps.enricher
        ? createNativeWebPageHint(msg.webPage, msg.chatId, msg.messageId)
        : {};

      const bestEffortTarget: InboundEnrichTarget = {
        chatId: msg.chatId,
        messageId: String(msg.messageId),
        content: previewEvent.payload.content,
        plainText: previewEvent.payload.plainText,
        attachments: msg.attachments ?? [],
        customEmojis: [],
        downloadMedia: () => userbot.downloadMessageMedia(msg.chatId, msg.messageId),
        ...(hint ? { nativeWebPage: hint } : {}),
        attachmentEnrichments: [],
        linkPreviews: [],
      };

      // Run required stages (metadata + media, with infinite retry) concurrently
      // with best-effort stages (link preview, bounded once without infinite retry).
      const requiredPromise = runRetryable(msg.chatId, async () => {
        const resolved = await metadataResolver.resolveMessageMetadata(msg);
        if (!isConfigured || !deps.enricher) return resolved;

        const extraSpans = [
          ...(resolved.replyQuote ? [resolved.replyQuote] : []),
          ...(resolved.externalReply?.quote ? [resolved.externalReply.quote] : []),
        ];
        const mediaTarget: InboundEnrichTarget = {
          chatId: resolved.chatId,
          messageId: String(resolved.messageId),
          content: previewEvent.payload.content,
          plainText: resolved.text,
          attachments: resolved.attachments ?? [],
          customEmojis: collectCustomEmojis(resolved.text, resolved.entities, extraSpans),
          downloadMedia: () => userbot.downloadMessageMedia(resolved.chatId, resolved.messageId),
          attachmentEnrichments: [],
          linkPreviews: [],
        };
        await deps.enricher.enrichRequired(mediaTarget, stopController.signal);
        const enrichedAttachments = mergeAttachmentEnrichments(resolved.attachments, mediaTarget.attachmentEnrichments);
        return enrichedAttachments !== undefined ? { ...resolved, attachments: enrichedAttachments } : resolved;
      });

      const bestEffortPromise = isConfigured && deps.enricher
        ? deps.enricher.enrichBestEffort(bestEffortTarget, stopController.signal)
        : Promise.resolve();

      const [enrichedMsg] = await Promise.all([requiredPromise, bestEffortPromise]);
      const lateWebPagePending = pendingTracker?.wasConsumed() === false
        ? { webPageId: pendingTracker.webPageId }
        : undefined;

      return {
        kind: 'message',
        message: enrichedMsg,
        linkPreviews: bestEffortTarget.linkPreviews,
        ...(item.fromRecovery ? { fromRecovery: true } : {}),
        ...(lateWebPagePending ? { lateWebPagePending } : {}),
      };
    }

    const edit = item.edit;
    const isConfigured = deps.configuredChatIds.has(edit.chatId);
    const previewEvent = adaptEdit(edit);
    const { hint, pendingTracker } = isConfigured && deps.enricher
      ? createNativeWebPageHint(edit.webPage, edit.chatId, edit.messageId)
      : {};

    const bestEffortTarget: InboundEnrichTarget = {
      chatId: edit.chatId,
      messageId: String(edit.messageId),
      content: previewEvent.payload.content,
      plainText: previewEvent.payload.plainText,
      attachments: edit.attachments ?? [],
      customEmojis: [],
      downloadMedia: () => userbot.downloadMessageMedia(edit.chatId, edit.messageId),
      ...(hint ? { nativeWebPage: hint } : {}),
      attachmentEnrichments: [],
      linkPreviews: [],
    };

    const requiredPromise = runRetryable(edit.chatId, async () => {
      const resolved = await metadataResolver.resolveMessageMetadata(edit);
      if (!isConfigured || !deps.enricher) return resolved;

      const mediaTarget: InboundEnrichTarget = {
        chatId: resolved.chatId,
        messageId: String(resolved.messageId),
        content: previewEvent.payload.content,
        plainText: resolved.text,
        attachments: resolved.attachments ?? [],
        customEmojis: collectCustomEmojis(resolved.text, resolved.entities),
        downloadMedia: () => userbot.downloadMessageMedia(resolved.chatId, resolved.messageId),
        attachmentEnrichments: [],
        linkPreviews: [],
      };
      await deps.enricher.enrichRequired(mediaTarget, stopController.signal);
      const enrichedAttachments = mergeAttachmentEnrichments(resolved.attachments, mediaTarget.attachmentEnrichments);
      return enrichedAttachments !== undefined ? { ...resolved, attachments: enrichedAttachments } : resolved;
    });

    const bestEffortPromise = isConfigured && deps.enricher
      ? deps.enricher.enrichBestEffort(bestEffortTarget, stopController.signal)
      : Promise.resolve();

    const [enrichedEdit] = await Promise.all([requiredPromise, bestEffortPromise]);
    const lateWebPagePending = pendingTracker && !pendingTracker.wasConsumed()
      ? { webPageId: pendingTracker.webPageId }
      : undefined;

    return {
      kind: 'edit',
      edit: enrichedEdit,
      linkPreviews: bestEffortTarget.linkPreviews,
      ...(lateWebPagePending ? { lateWebPagePending } : {}),
    };
  };

  const commitPrepared = (prepared: PreparedItem, activeHandlers: ChatPlatformHandlers): void => {
    if (prepared.kind === 'message') {
      const msg = prepared.message;
      const recoveredTop = recoveredTopByChat.get(msg.chatId);
      if (!prepared.fromRecovery && recoveredTop != null && msg.messageId <= recoveredTop
        && deps.store.messageExists(msg.chatId, String(msg.messageId)))
        return;

      const event = adaptServiceEvent(msg) ?? adaptMessage(msg, prepared.linkPreviews);
      const persisted = deps.store.inTransaction(() => {
        deps.store.persistMessage(toArchiveMessage(msg));
        return deps.store.persistEvent(event);
      });
      if (prepared.lateWebPagePending && !persisted.deduplicatedEcho && deps.configuredChatIds.has(msg.chatId))
        registerLateWebPageIfNeeded(msg.chatId, String(msg.messageId), prepared.lateWebPagePending.webPageId);
      if (persisted.deduplicatedEcho || !deps.configuredChatIds.has(msg.chatId)) return;
      activeHandlers.onEvent(msg.chatId, persisted.id, event);
      return;
    }

    const edit = prepared.edit;
    const event = adaptEdit(edit, prepared.linkPreviews);
    const latest = deps.store.loadLatestEventContent(edit.chatId, String(edit.messageId));
    // Telegram fires edit updates for reactions and link previews with unchanged body/entities.
    if (
      latest
      && JSON.stringify(latest.content) === JSON.stringify(event.payload.content)
      && JSON.stringify(latest.attachments) === JSON.stringify(event.payload.attachments)
    ) {
      log.withFields({ chatId: edit.chatId, messageId: edit.messageId }).debug('Skipped phantom edit');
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
    if (prepared.lateWebPagePending && deps.configuredChatIds.has(edit.chatId))
      registerLateWebPageIfNeeded(edit.chatId, String(edit.messageId), prepared.lateWebPagePending.webPageId);
    if (!deps.configuredChatIds.has(edit.chatId)) return;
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

  const enqueueChat = (chatId: string, item: InboundItem, activeHandlers: ChatPlatformHandlers): void => {
    if (stopController.signal.aborted) return;
    const commitQueue = getCommitQueue(chatId);

    if (item.kind === 'delete') {
      void commitQueue.add(() => {
        if (stopController.signal.aborted) return;
        const persisted = persistDelete(item.del);
        if (!deps.configuredChatIds.has(item.del.chatId)) return;
        activeHandlers.onEvent(item.del.chatId, persisted.id, persisted.event);
      }).catch(error => {
        if (!stopController.signal.aborted)
          log.withError(error).withFields({ chatId }).error('Inbound delete commit failed');
      });
      return;
    }

    // Start enrichment immediately in the bounded parallel pool while preserving
    // strict per-chat commit order via `commitQueue`.
    const preparedPromise = prepareLimit(async () => {
      try {
        return await prepareMessageOrEdit(item);
      } catch (error) {
        if (stopController.signal.aborted) return undefined;
        throw error;
      }
    });
    void preparedPromise.catch(() => undefined);

    void commitQueue.add(async () => {
      const prepared = await preparedPromise;
      if (!prepared || stopController.signal.aborted) return;
      commitPrepared(prepared, activeHandlers);
    }).catch(error => {
      if (!stopController.signal.aborted)
        log.withError(error).withFields({ chatId }).error('Inbound processing failed with non-retriable error');
    });
  };

  const downloadMessageMedia = async (chatId: string, messageId: string): Promise<Buffer | undefined> =>
    await userbot.downloadMessageMedia(chatId, parseTelegramMessageId(messageId));

  const downloadWebPagePhoto = async (chatId: string, messageId: string): Promise<Buffer | undefined> =>
    await userbot.downloadWebPagePhoto?.(chatId, parseTelegramMessageId(messageId));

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
      const missed = await userbot.fetchMessageRange(chatId, archivedTop, topId);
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
    attachment?: SendMessageAttachment,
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
      entities: [],
      replyToMessageId,
      attachments: attachment
        ? [{ type: attachment.type, fileName: attachment.fileName ?? attachment.path.split('/').pop() }]
        : [],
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
      const sent = await bot.sendMessage(chatId, text, { replyToMessageId: replyToNum });
      recordSelfSent(chatId, sent, replyToNum);
      return { messageId: String(sent.messageId), date: sent.date };
    }

    const buffers = await Promise.all(attachments.map(att => deps.readFile(att.path)));
    if (attachments.length === 1) {
      const att = attachments[0]!;
      const sent = await bot.sendAttachment(chatId, { type: att.type, buffer: buffers[0]! }, {
        replyToMessageId: replyToNum,
        fileName: att.fileName ?? att.path.split('/').pop(),
        caption: text || undefined,
      });
      recordSelfSent(chatId, sent, replyToNum, att);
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
      recordSelfSent(chatId, sentList[i]!, replyToNum, { ...attachments[i]!, type: items[i]!.type });
    const first = sentList[0]!;
    return { messageId: String(first.messageId), date: first.date };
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

  const setTypingPolling = (chatId: string, active: boolean): void => {
    if (!active) return;
    void userbot.openChat(chatId).catch(error =>
      log.withError(error).withFields({ chatId }).warn('openChat failed'));
  };

  const start = async (activeHandlers: ChatPlatformHandlers): Promise<void> => {
    activeHandlersRef = activeHandlers;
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
    userbot.onTyping((event: TypingEvent) => {
      if (deps.configuredChatIds.has(event.chatId)) activeHandlers.onTyping(event.chatId);
    });
    userbot.onWebPageUpdate?.(handleWebPageUpdate);

    // Capture reconnect time before userbot.start() so recovered messages always
    // sort at or before live messages held while getDialogs() warms the cache.
    const reconnectedAtMs = Date.now();
    await userbot.start();
    const recovered = await recoverMissedMessages(reconnectedAtMs);
    // Start the bot client before enriching recovered messages so bot-backed
    // lookups (e.g. custom emoji metadata) are ready, and drain recovered
    // commits before releasing held live updates so ChatSessions never probe
    // partial/stale pre-recovery tails.
    await bot.start();

    for (const item of recovered) enqueueChat(item.chatId, item, activeHandlers);
    await Promise.all([...commitQueues.values()].map(queue => queue.onIdle()));

    const liveHeld = heldInbound;
    heldInbound = undefined;
    for (const item of liveHeld) enqueueChat(item.chatId, item, activeHandlers);
  };

  const stop = async (): Promise<void> => {
    stopController.abort();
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
    start,
    stop,
    sendMessage,
    setMessageReaction: (chatId, messageId, emoji) =>
      bot.setMessageReaction(chatId, parseTelegramMessageId(messageId), emoji),
    sendTypingAction: chatId => bot.sendTypingAction(chatId),
    setTypingPolling,
    downloadMessageMedia,
    downloadWebPagePhoto,
    banSpammer: (chatId, messageId) => moderation.banSpammer(chatId, messageId),
  };
};
