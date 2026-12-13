import type {
  ChatEvent,
  ChatPlatform,
  ChatPlatformHandlers,
  CustomEmojiItem,
  MediaDescriber,
  PlatformArchiveMessage,
  PlatformArchiveUser,
  PlatformStore,
  SendMessageAttachment,
} from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';
import PQueue from 'p-queue';
import pRetry from 'p-retry';
import type { StringSession } from 'teleproto/sessions';

import { adaptDelete, adaptEdit, adaptMessage, adaptServiceEvent } from './adaptation';
import { createBotClient } from './bot';
import type { BotClient, SentMessage } from './bot';
import { captureIngressMetadata } from './ingress-meta';
import type { IngressTelegramMessage, IngressTelegramMessageDelete, IngressTelegramMessageEdit } from './ingress-meta';
import type { Attachment, MessageEntity, TelegramMessage, TelegramUser } from './message';
import { createMetadataResolver } from './message/resolve-metadata';
import { createModerationService } from './moderation';
import { createModerationApi } from './moderation-api';
import { createUserbotClient } from './userbot';
import type { TypingEvent, UserbotClient } from './userbot';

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

interface PersistedInbound {
  id: number;
  event: ChatEvent;
}

type InboundItem =
  | { kind: 'message'; chatId: string; message: IngressTelegramMessage; fromRecovery?: boolean; persisted?: PersistedInbound }
  | { kind: 'edit'; chatId: string; edit: IngressTelegramMessageEdit; persisted?: PersistedInbound }
  | { kind: 'delete'; chatId: string; del: IngressTelegramMessageDelete; persisted?: PersistedInbound };

const MEDIA_GROUP_TYPES = new Set(['photo', 'video', 'audio', 'document']);

const parseTelegramMessageId = (messageId: string): number => {
  const num = Number(messageId);
  if (!/^[1-9]\d*$/.test(messageId) || !Number.isSafeInteger(num) || num > 0x7FFFFFFF)
    throw new Error(`Invalid Telegram message ID: ${messageId}`);
  return num;
};

export interface TelegramGatewayDeps {
  clients: TelegramClients;
  store: PlatformStore;
  media?: MediaDescriber;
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

export const createTelegramGateway = (deps: TelegramGatewayDeps): ChatPlatform => {
  const { bot, userbot } = deps.clients;
  const log = deps.logger.withContext('telegram');
  const botUserId = bot.botUserId();
  const metadataResolver = createMetadataResolver(userbot.raw());
  const knownChats = new Set<string>([...deps.configuredChatIds, ...deps.store.loadKnownChatIds()]);
  const recoveredTopByChat = new Map<string, number>();

  let heldInbound: InboundItem[] | undefined;

  const stopController = new AbortController();
  const chatQueues = new Map<string, PQueue>();

  const getChatQueue = (chatId: string): PQueue => {
    const existing = chatQueues.get(chatId);
    if (existing) return existing;
    const queue = new PQueue({ concurrency: 1 });
    queue.addEventListener('idle', () => {
      if (queue.size === 0 && queue.pending === 0 && chatQueues.get(chatId) === queue)
        chatQueues.delete(chatId);
    });
    chatQueues.set(chatId, queue);
    return queue;
  };

  const enqueueChat = (chatId: string, item: InboundItem, activeHandlers: ChatPlatformHandlers): void => {
    if (stopController.signal.aborted) return;
    const queue = getChatQueue(chatId);
    void queue.add(async () => {
      try {
        await pRetry(() => processItem(item, activeHandlers), {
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
            }).error('Inbound processing failed; chat remains blocked until retry succeeds');
          },
        });
      } catch (error) {
        if (stopController.signal.aborted) return;
        throw error;
      }
    }).catch(error => {
      if (stopController.signal.aborted) return;
      log.withError(error).withFields({ chatId }).error('Inbound processing failed with non-retriable error');
    });
  };

  const downloadMessageMedia = async (chatId: string, messageId: string): Promise<Buffer | undefined> =>
    await userbot.downloadMessageMedia(chatId, parseTelegramMessageId(messageId));

  const enrichMedia = async (
    chatId: string,
    messageId: number,
    text: string,
    attachments: Attachment[] | undefined,
    entities: MessageEntity[] | undefined,
    extraSpans: Array<{ text: string; entities?: MessageEntity[] }> = [],
  ): Promise<Attachment[] | undefined> => {
    if (!deps.media || !deps.configuredChatIds.has(chatId)) return attachments;
    const enrichments = await deps.media.enrichInboundMedia({
      chatId,
      attachments: attachments ?? [],
      customEmojis: collectCustomEmojis(text, entities, extraSpans),
      caption: text,
      downloadMedia: () => userbot.downloadMessageMedia(chatId, messageId),
    });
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

  const processItem = async (item: InboundItem, activeHandlers: ChatPlatformHandlers): Promise<void> => {
    if (item.persisted) {
      activeHandlers.onEvent(item.chatId, item.persisted.id, item.persisted.event);
      return;
    }

    if (item.kind === 'message') {
      const msg = item.message;
      // Live updates for IDs covered by startup offline recovery skip already-archived duplicates,
      // including delayed MTProto deliveries arriving after heldInbound drains.
      const recoveredTop = recoveredTopByChat.get(msg.chatId);
      if (!item.fromRecovery && recoveredTop != null && msg.messageId <= recoveredTop
        && deps.store.messageExists(msg.chatId, String(msg.messageId)))
        return;

      const resolved = await metadataResolver.resolveMessageMetadata(msg);
      const extraSpans = [
        ...(resolved.replyQuote ? [resolved.replyQuote] : []),
        ...(resolved.externalReply?.quote ? [resolved.externalReply.quote] : []),
      ];
      const enrichedAttachments = await enrichMedia(
        resolved.chatId,
        resolved.messageId,
        resolved.text,
        resolved.attachments,
        resolved.entities,
        extraSpans,
      );
      const enrichedMsg: IngressTelegramMessage = enrichedAttachments !== undefined
        ? { ...resolved, attachments: enrichedAttachments }
        : resolved;

      const event = adaptServiceEvent(enrichedMsg) ?? adaptMessage(enrichedMsg);
      const persisted = deps.store.inTransaction(() => {
        deps.store.persistMessage(toArchiveMessage(enrichedMsg));
        return deps.store.persistEvent(event);
      });
      if (persisted.deduplicatedEcho || !deps.configuredChatIds.has(enrichedMsg.chatId)) return;
      item.persisted = { id: persisted.id, event };
      activeHandlers.onEvent(enrichedMsg.chatId, persisted.id, event);
      return;
    }

    if (item.kind === 'edit') {
      const edit = item.edit;
      const resolved = await metadataResolver.resolveMessageMetadata(edit);
      const enrichedAttachments = await enrichMedia(
        resolved.chatId,
        resolved.messageId,
        resolved.text,
        resolved.attachments,
        resolved.entities,
      );
      const enrichedEdit: IngressTelegramMessageEdit = enrichedAttachments !== undefined
        ? { ...resolved, attachments: enrichedAttachments }
        : resolved;

      const event = adaptEdit(enrichedEdit);
      const latest = deps.store.loadLatestEventContent(enrichedEdit.chatId, String(enrichedEdit.messageId));
      // Telegram fires edit updates for reactions and link previews with unchanged body/entities.
      if (
        latest
        && JSON.stringify(latest.content) === JSON.stringify(event.payload.content)
        && JSON.stringify(latest.attachments) === JSON.stringify(event.payload.attachments)
      ) {
        log.withFields({ chatId: enrichedEdit.chatId, messageId: enrichedEdit.messageId }).debug('Skipped phantom edit');
        return;
      }

      const persisted = deps.store.inTransaction(() => {
        deps.store.persistMessageEdit({
          chatId: enrichedEdit.chatId,
          messageId: String(enrichedEdit.messageId),
          ...(enrichedEdit.sender ? { sender: toArchiveUser(enrichedEdit.sender) } : {}),
          editDate: enrichedEdit.editDate,
          text: enrichedEdit.text,
          attachments: enrichedEdit.attachments,
          raw: enrichedEdit,
        });
        return deps.store.persistEvent(event);
      });
      if (!deps.configuredChatIds.has(enrichedEdit.chatId)) return;
      item.persisted = { id: persisted.id, event };
      activeHandlers.onEvent(enrichedEdit.chatId, persisted.id, event);
      return;
    }

    const persisted = persistDelete(item.del);
    if (!deps.configuredChatIds.has(item.del.chatId)) return;
    item.persisted = persisted;
    activeHandlers.onEvent(item.del.chatId, persisted.id, persisted.event);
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

    // Capture reconnect time before userbot.start() so recovered messages always
    // sort at or before live messages held while getDialogs() warms the cache.
    const reconnectedAtMs = Date.now();
    await userbot.start();
    const recovered = await recoverMissedMessages(reconnectedAtMs);
    const liveHeld = heldInbound;
    heldInbound = undefined;

    for (const item of recovered) enqueueChat(item.chatId, item, activeHandlers);
    for (const item of liveHeld) enqueueChat(item.chatId, item, activeHandlers);

    await bot.start();
  };

  const stop = async (): Promise<void> => {
    stopController.abort();
    const queues = [...chatQueues.values()];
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
    banSpammer: (chatId, messageId) => moderation.banSpammer(chatId, messageId),
  };
};
