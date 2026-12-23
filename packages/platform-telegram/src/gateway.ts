import type {
  ChatPlatform,
  ChatPlatformHandlers,
  InboundEnrichmentPipeline,
  PlatformStore,
} from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';
import pLimit from 'p-limit';
import PQueue from 'p-queue';
import type { StringSession } from 'teleproto/sessions';

import { createMessageAdapter } from './adaptation';
import { createBotClient } from './bot';
import type { BotClient } from './bot';
import { createChatProfileSync } from './chat-profile-sync';
import { loadContacts } from './contacts';
import { createTelegramDirectory } from './directory';
import { createInboundPipeline } from './inbound-pipeline';
import type { InboundItem } from './inbound-pipeline';
import { captureIngressMetadata } from './ingress-meta';
import { createMemberCache } from './member-cache';
import type { TelegramUser } from './message';
import { createMetadataResolver } from './message/resolve-metadata';
import { createModerationService } from './moderation';
import { createModerationApi } from './moderation-api';
import { createTelegramOutbound } from './outbound';
import { parseTelegramMessageId } from './peer';
import { createUserbotClient } from './userbot';
import type { TypingEvent, UserbotClient } from './userbot';
import { createWebPageTracker } from './web-page-tracker';

const INBOUND_PREPARE_CONCURRENCY = 8;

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

export interface TelegramGatewayDeps {
  clients: TelegramClients;
  store: PlatformStore;
  enricher?: InboundEnrichmentPipeline;
  readFile: (path: string) => Promise<Buffer>;
  configuredChatIds: ReadonlySet<string>;
  moderationEnabledChatIds: ReadonlySet<string>;
  /** Telegram contacts export path (`{ path }`) or preloaded map; omit to disable contact name stamping. */
  contacts?: { readonly path?: string } | ReadonlyMap<string, string>;
  logger: Logger;
}

export const createTelegramGateway = (deps: TelegramGatewayDeps): ChatPlatform => {
  const { bot, userbot } = deps.clients;
  const log = deps.logger.withContext('telegram');
  const contactNames = deps.contacts
    ? ('get' in deps.contacts ? deps.contacts : loadContacts(deps.logger, deps.contacts.path))
    : undefined;
  const adapter = createMessageAdapter(contactNames);
  const botUserId = bot.botUserId();
  const metadataResolver = createMetadataResolver(userbot.raw());
  const memberCache = createMemberCache({
    fetchChannelAdmins: userbot.fetchChannelAdmins,
    logger: deps.logger,
  });
  const knownChats = new Set<string>([...deps.configuredChatIds, ...deps.store.loadKnownChatIds()]);
  const observedSelfSender = new Map<string, TelegramUser>();

  let heldInbound: InboundItem[] | undefined;

  const stopController = new AbortController();
  const prepareLimit = pLimit({ concurrency: INBOUND_PREPARE_CONCURRENCY, rejectOnClear: true });
  const commitQueues = new Map<string, PQueue>();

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

  const webPageTracker = createWebPageTracker({
    userbot,
    store: deps.store,
    ...(deps.enricher ? { enricher: deps.enricher } : {}),
    adapter,
    prepareLimit,
    getCommitQueue,
    stopSignal: stopController.signal,
    logger: log,
  });

  const profileSync = createChatProfileSync({
    userbot,
    store: deps.store,
    ...(deps.enricher ? { enricher: deps.enricher } : {}),
    adapter,
    memberCache,
    configuredChatIds: deps.configuredChatIds,
    stopSignal: stopController.signal,
    logger: log,
  });

  const inbound = createInboundPipeline({
    userbot,
    botUserId,
    store: deps.store,
    ...(deps.enricher ? { enricher: deps.enricher } : {}),
    adapter,
    metadataResolver,
    memberCache,
    webPageTracker,
    profileSync,
    prepareLimit,
    getCommitQueue,
    configuredChatIds: deps.configuredChatIds,
    knownChats,
    onBotSenderObserved: (chatId, sender) => { observedSelfSender.set(chatId, sender); },
    stopSignal: stopController.signal,
    logger: log,
  });

  const outbound = createTelegramOutbound({
    bot,
    userbot,
    botUserId,
    store: deps.store,
    ...(deps.enricher ? { enricher: deps.enricher } : {}),
    adapter,
    memberCache,
    getObservedSelfSender: chatId => observedSelfSender.get(chatId),
    readFile: deps.readFile,
    recordSelfDelete: (chatId, messageId) => {
      inbound.markSelfDeleted(chatId, [messageId]);
      inbound.persistDelete(captureIngressMetadata({ chatId, messageIds: [messageId] }));
    },
  });

  const directory = createTelegramDirectory({
    userbot,
    bot,
    ...(contactNames ? { contactNames } : {}),
    logger: deps.logger,
  });

  const moderation = createModerationService({
    api: createModerationApi(bot.raw(), bot.resolveChatPeer),
    findAuthor: (chatId, messageId) => deps.store.findModerationAuthor(chatId, messageId),
    loadMessageIds: (chatId, userId) =>
      deps.store.loadModerationMessageIds(chatId, userId)
        .map(Number)
        .filter(id => Number.isInteger(id) && id > 0)
        .sort((a, b) => a - b),
    botUserId,
    enabledChatIds: deps.moderationEnabledChatIds,
    publishDeletions: (chatId, messageIds) => {
      inbound.markSelfDeleted(chatId, messageIds);
      inbound.persistDelete(captureIngressMetadata({ chatId, messageIds }));
    },
    logger: deps.logger,
  });

  const dispatchOrHold = (item: InboundItem, activeHandlers: ChatPlatformHandlers): void => {
    if (heldInbound) heldInbound.push(item);
    else inbound.enqueueChat(item.chatId, item, activeHandlers);
  };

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
    userbot.onWebPageUpdate(webPage => webPageTracker.handleWebPageUpdate(webPage, activeHandlers));
    userbot.onParticipantUpdate(event => {
      memberCache.applyUpdate(event);
      if (event.userId === botUserId) {
        const cached = observedSelfSender.get(event.chatId);
        if (cached?.tag !== undefined) {
          const next = { ...cached };
          delete next.tag;
          observedSelfSender.set(event.chatId, next);
        }
      }
    });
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
      profileSync.scheduleChannelProfileRefresh(chatId, getCommitQueue, activeHandlers);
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
    await profileSync.syncChatProfiles(reconnectedAtMs, activeHandlers);
    const recovered = await inbound.recoverMissedMessages(reconnectedAtMs);

    for (const item of recovered) inbound.enqueueChat(item.chatId, item, activeHandlers);
    await Promise.all([...commitQueues.values()].map(queue => queue.onIdle()));

    const liveHeld = heldInbound;
    heldInbound = undefined;
    for (const item of liveHeld) inbound.enqueueChat(item.chatId, item, activeHandlers);
  };

  const stop = async (): Promise<void> => {
    stopController.abort();
    prepareLimit.clearQueue();
    profileSync.clearPending();
    webPageTracker.clear();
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
    sendMessage: outbound.sendMessage,
    sendSticker: outbound.sendSticker,
    setMessageReaction: (chatId, messageId, emoji) =>
      bot.setMessageReaction(chatId, parseTelegramMessageId(messageId), emoji),
    sendTypingAction: chatId => bot.sendTypingAction(chatId),
    setTypingPolling: userbot.setTypingPolling,
    downloadMessageMedia: (chatId, messageId, attachmentIndex) =>
      userbot.downloadMessageMedia(chatId, parseTelegramMessageId(messageId), attachmentIndex),
    downloadWebPagePhoto: (chatId, messageId) =>
      userbot.downloadWebPagePhoto(chatId, parseTelegramMessageId(messageId)),
    downloadUserAvatar: (userId, photoId) =>
      userbot.downloadUserProfilePhoto(userId, { photoId }),
    downloadChatAvatar: (chatId, photoId) =>
      userbot.downloadChatProfilePhoto(chatId, { photoId }),
    getCustomEmojiInfo: ids => bot.getCustomEmojiInfo(ids),
    fetchStickerPack: (packId, knownHash) => bot.fetchStickerPack(packId, knownHash),
    downloadPackSticker: (packId, documentId, signal) => bot.downloadPackSticker(packId, documentId, signal),
    registerCommands: registration => bot.registerCommands(registration),
    banSpammer: (chatId, messageId) => moderation.banSpammer(chatId, messageId),
    listChatMembers: directory.listChatMembers,
    getUserProfile: directory.getUserProfile,
    getChatInfo: directory.getChatInfo,
    editOwnMessage: outbound.editOwnMessage,
    deleteOwnMessage: outbound.deleteOwnMessage,
    forwardMessages: outbound.forwardMessages,
  };
};
