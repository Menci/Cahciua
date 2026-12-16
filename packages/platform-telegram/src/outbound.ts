import type {
  ChatPlatform,
  InboundEnrichmentPipeline,
  InboundRequiredEnrichTarget,
  PlatformStore,
} from '@cahciua/contracts';

import type { TelegramMessageAdapter } from './adaptation';
import type { BotClient, SentMessage } from './bot';
import { mergeAttachmentEnrichments } from './inbound-pipeline';
import { captureIngressMetadata } from './ingress-meta';
import type { IngressTelegramMessage } from './ingress-meta';
import type { Attachment } from './message';
import type { UserbotClient } from './userbot';

const MEDIA_GROUP_TYPES = new Set(['photo', 'video', 'audio', 'document']);

export const parseTelegramMessageId = (messageId: string): number => {
  const num = Number(messageId);
  if (!/^[1-9]\d*$/.test(messageId) || !Number.isSafeInteger(num) || num > 0x7FFFFFFF)
    throw new Error(`Invalid Telegram message ID: ${messageId}`);
  return num;
};

export interface TelegramOutboundDeps {
  readonly bot: BotClient;
  readonly userbot: UserbotClient;
  readonly botUserId: string;
  readonly store: PlatformStore;
  readonly enricher?: InboundEnrichmentPipeline;
  readonly adapter: TelegramMessageAdapter;
  readonly readFile: (path: string) => Promise<Buffer>;
}

export interface TelegramOutbound {
  readonly sendMessage: ChatPlatform['sendMessage'];
  readonly sendSticker: ChatPlatform['sendSticker'];
}

/** Handles outbound Telegram message/media/sticker delivery and self-sent event persistence. */
export const createTelegramOutbound = (deps: TelegramOutboundDeps): TelegramOutbound => {
  const { bot, userbot, botUserId, store, enricher, adapter, readFile } = deps;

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
    const event = adapter.adaptMessage(synthetic);
    event.payload.isSelfSent = true;
    store.persistEvent(event);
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

    const buffers = await Promise.all(attachments.map(att => readFile(att.path)));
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
      if (enricher) {
        const enrichTarget: InboundRequiredEnrichTarget = {
          chatId,
          messageId: String(sent.messageId),
          plainText: '',
          attachments: [baseAttachment],
          customEmojis: [],
          downloadMedia: () => bot.downloadPackSticker(sticker.packId, sticker.sticker.documentId),
          attachmentEnrichments: [{}],
        };
        await enricher.enrichRequired(enrichTarget);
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

  return { sendMessage, sendSticker };
};
