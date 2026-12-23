import type {
  ChatPlatform,
  DeleteOwnMessageResult,
  EditOwnMessageResult,
  ForwardMessagesOptions,
  ForwardMessagesResult,
  ForwardSourceSnapshot,
  InboundEnrichmentPipeline,
  InboundRequiredEnrichTarget,
  PlatformStore,
} from '@cahciua/contracts';
import {
  MessageAuthorRequiredError,
  MessageDeleteForbiddenError,
  MessageEditTimeExpiredError,
  MessageEmptyError,
  MessageIdInvalidError,
  MsgIdInvalidError,
  RPCError,
} from 'teleproto/errors';

import type { TelegramMessageAdapter } from './adaptation';
import type { BotClient, ForwardedBotMessage, SentMessage } from './bot';
import { mergeAttachmentEnrichments } from './inbound-pipeline';
import { captureIngressMetadata } from './ingress-meta';
import type { IngressTelegramMessage, IngressTelegramMessageEdit } from './ingress-meta';
import type { MemberCache } from './member-cache';
import type { Attachment, TelegramUser } from './message';
import { parseTelegramMessageId } from './peer';
import type { UserbotClient } from './userbot';

const MEDIA_GROUP_TYPES = new Set(['photo', 'video', 'audio', 'document']);

export interface TelegramOutboundDeps {
  readonly bot: BotClient;
  readonly userbot: UserbotClient;
  readonly botUserId: string;
  readonly store: PlatformStore;
  readonly enricher?: InboundEnrichmentPipeline;
  readonly adapter: TelegramMessageAdapter;
  readonly memberCache?: MemberCache;
  readonly getObservedSelfSender?: (chatId: string) => TelegramUser | undefined;
  readonly readFile: (path: string) => Promise<Buffer>;
  readonly recordSelfDelete?: (chatId: string, messageId: number) => void;
}

export interface TelegramOutbound {
  readonly sendMessage: ChatPlatform['sendMessage'];
  readonly sendSticker: ChatPlatform['sendSticker'];
  readonly editOwnMessage: NonNullable<ChatPlatform['editOwnMessage']>;
  readonly deleteOwnMessage: NonNullable<ChatPlatform['deleteOwnMessage']>;
  readonly forwardMessages: NonNullable<ChatPlatform['forwardMessages']>;
}

const NOT_EDITABLE_RPC_CODES = new Set(['MESSAGE_CANT_BE_EDITED', 'MEDIA_CAPTION_TOO_LONG', 'MESSAGE_EMPTY']);
const FORWARD_UNKNOWN_RPC_CODES = new Set(['MESSAGE_ID_INVALID', 'MSG_ID_INVALID', 'MESSAGE_IDS_EMPTY']);

/** Handles outbound Telegram message/media/sticker delivery, self-edits, self-deletes, and event persistence. */
export const createTelegramOutbound = (deps: TelegramOutboundDeps): TelegramOutbound => {
  const {
    bot,
    userbot,
    botUserId,
    store,
    enricher,
    adapter,
    memberCache,
    getObservedSelfSender,
    readFile,
    recordSelfDelete,
  } = deps;

  const buildSelfSender = (chatId: string, contextLabel: string): TelegramUser => {
    const info = bot.botInfo();
    if (!info) throw new Error(`Bot info unavailable when recording ${contextLabel}`);
    const observed = getObservedSelfSender?.(chatId);
    const lastName = observed?.lastName ?? info.lastName;
    const username = observed?.username ?? info.username;
    const base: TelegramUser = {
      id: botUserId,
      firstName: observed?.firstName ?? info.firstName,
      ...(lastName ? { lastName } : {}),
      ...(username ? { username } : {}),
      isBot: true,
      ...(observed?.tag ? { tag: observed.tag } : {}),
      ...(observed?.avatarPhotoId ? { avatarPhotoId: observed.avatarPhotoId } : {}),
    };
    return memberCache ? memberCache.applyToUser(chatId, base) : base;
  };

  const verifyOwnMessage = async (
    chatId: string,
    messageIdNum: number,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: 'not_own_message' | 'unknown_message'; readonly message: string }> => {
    const messageIdStr = String(messageIdNum);
    const archived = store.findModerationAuthor(chatId, messageIdStr);
    if (archived) {
      if (archived.userId !== botUserId) {
        return {
          ok: false,
          reason: 'not_own_message',
          message: `Message #${messageIdStr} was authored by user ${archived.userId}, not by this bot (${botUserId}).`,
        };
      }
      return { ok: true };
    }

    let remote;
    try {
      remote = await userbot.fetchMessage(chatId, messageIdNum);
    } catch (error) {
      if (error instanceof MessageIdInvalidError || error instanceof MsgIdInvalidError) {
        return {
          ok: false,
          reason: 'unknown_message',
          message: `Message #${messageIdStr} was not found in this chat.`,
        };
      }
      throw error;
    }

    if (!remote) {
      return {
        ok: false,
        reason: 'unknown_message',
        message: `Message #${messageIdStr} was not found in this chat.`,
      };
    }
    if (remote.sender?.id !== botUserId) {
      return {
        ok: false,
        reason: 'not_own_message',
        message: `Message #${messageIdStr} was not authored by this bot (${botUserId}).`,
      };
    }
    return { ok: true };
  };

  const recordSelfEdit = (chatId: string, edited: SentMessage, editDate: number): void => {
    const existingAttachments = store.loadLatestEventContent(chatId, String(edited.messageId))?.attachments ?? [];
    const synthetic: IngressTelegramMessageEdit = captureIngressMetadata({
      chatId,
      messageId: edited.messageId,
      sender: buildSelfSender(chatId, 'self-edited message'),
      editDate,
      text: edited.text,
      entities: edited.entities ?? [],
      ...(edited.richContent ? { richContent: edited.richContent } : {}),
      attachments: [],
    });
    const event = adapter.adaptEdit(synthetic);
    event.payload.attachments = existingAttachments.map(att => ({ ...att }));
    store.persistEvent(event);
  };

  const recordSelfSent = (
    chatId: string,
    sent: SentMessage,
    replyToMessageId: number | undefined,
    attachments: Attachment[] = [],
  ): void => {
    const synthetic: IngressTelegramMessage = captureIngressMetadata({
      chatId,
      messageId: sent.messageId,
      sender: buildSelfSender(chatId, 'self-sent message'),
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

    const buffers = await Promise.all(attachments.map(att => (
      att.buffer !== undefined ? Promise.resolve(att.buffer) : readFile(att.path)
    )));
    if (attachments.length === 1) {
      const att = attachments[0]!;
      const fileName = att.fileName ?? att.path?.split('/').pop();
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
      fileName: att.fileName ?? att.path?.split('/').pop(),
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
          messageId: `pack:${sticker.packId}:${sticker.sticker.documentId}`,
          attachments: [baseAttachment],
          customEmojis: [],
          downloadMedia: (_index, signal) => bot.downloadPackSticker(sticker.packId, sticker.sticker.documentId, signal),
          attachmentEnrichments: [{}],
        };
        await enricher.enrichRequired(enrichTarget);
        enriched = mergeAttachmentEnrichments([baseAttachment], enrichTarget.attachmentEnrichments);
      }
      const sent = await bot.sendPackSticker(
        chatId,
        { packId: sticker.packId, documentId: sticker.sticker.documentId },
        { replyToMessageId: replyToNum },
      );
      recordSelfSent(chatId, sent, replyToNum, enriched);
      return { messageId: String(sent.messageId), date: sent.date };
    }

    if (sticker.kind === 'upload') {
      const baseAttachment: Attachment = {
        type: 'sticker',
        mimeType: 'image/webp',
        width: sticker.width,
        height: sticker.height,
      };
      let enriched: Attachment[] = [baseAttachment];
      if (enricher) {
        const enrichTarget: InboundRequiredEnrichTarget = {
          chatId,
          messageId: 'upload:sticker',
          attachments: [baseAttachment],
          customEmojis: [],
          downloadMedia: async () => sticker.buffer,
          attachmentEnrichments: [{}],
        };
        await enricher.enrichRequired(enrichTarget);
        enriched = mergeAttachmentEnrichments([baseAttachment], enrichTarget.attachmentEnrichments);
      }
      const sent = await bot.sendUploadedSticker(
        chatId,
        { buffer: sticker.buffer, width: sticker.width, height: sticker.height },
        { replyToMessageId: replyToNum },
      );
      recordSelfSent(chatId, sent, replyToNum, enriched);
      return { messageId: String(sent.messageId), date: sent.date };
    }

    const sourceMessageId = parseTelegramMessageId(sticker.sourceMessageId);
    const sent = await bot.sendSticker(chatId, {
      attachment: sticker.attachment,
      downloadMedia: () => sticker.attachmentIndex !== undefined
        ? userbot.downloadMessageMedia(chatId, sourceMessageId, sticker.attachmentIndex)
        : userbot.downloadMessageMedia(chatId, sourceMessageId),
    }, {
      replyToMessageId: replyToNum,
      ...(caption ? { caption } : {}),
    });
    recordSelfSent(chatId, sent, replyToNum, [{ ...sticker.attachment }]);
    return { messageId: String(sent.messageId), date: sent.date };
  };

  const editOwnMessage = async (
    chatId: string,
    messageId: string,
    text: string,
  ): Promise<EditOwnMessageResult> => {
    const messageIdNum = parseTelegramMessageId(messageId);
    const ownership = await verifyOwnMessage(chatId, messageIdNum);
    if (!ownership.ok)
      return { status: 'rejected', reason: ownership.reason, message: ownership.message };

    try {
      const result = await bot.editMessage(chatId, messageIdNum, text);
      if (result.status === 'unchanged') {
        return {
          status: 'edited',
          messageId: String(messageIdNum),
          editedAtSec: Math.floor(Date.now() / 1000),
          unchanged: true,
        };
      }
      recordSelfEdit(chatId, result.message, result.editDate);
      return {
        status: 'edited',
        messageId: String(result.message.messageId),
        editedAtSec: result.editDate,
      };
    } catch (error) {
      if (error instanceof MessageAuthorRequiredError) {
        return {
          status: 'rejected',
          reason: 'not_own_message',
          message: `Message #${messageIdNum} cannot be edited because it was not authored by this bot.`,
        };
      }
      if (error instanceof MessageEditTimeExpiredError) {
        return {
          status: 'rejected',
          reason: 'edit_time_expired',
          message: `Message #${messageIdNum} is too old to edit on Telegram.`,
        };
      }
      if (error instanceof MessageIdInvalidError || error instanceof MsgIdInvalidError) {
        return {
          status: 'rejected',
          reason: 'message_not_found',
          message: `Message #${messageIdNum} does not exist or cannot be edited.`,
        };
      }
      if (
        error instanceof MessageEmptyError
        || (error instanceof RPCError && NOT_EDITABLE_RPC_CODES.has(error.errorMessage))
      ) {
        return {
          status: 'rejected',
          reason: 'not_editable',
          message: `Message #${messageIdNum} cannot be edited with this text (${error.errorMessage}).`,
        };
      }
      throw error;
    }
  };

  const deleteOwnMessage = async (
    chatId: string,
    messageId: string,
  ): Promise<DeleteOwnMessageResult> => {
    const messageIdNum = parseTelegramMessageId(messageId);
    // Hard ownership gate before touching Telegram: the bot may hold admin
    // delete_messages rights in a group, so never issue DeleteMessages unless
    // the author is verified to be botUserId.
    const ownership = await verifyOwnMessage(chatId, messageIdNum);
    if (!ownership.ok)
      return { status: 'rejected', reason: ownership.reason, message: ownership.message };

    try {
      await bot.deleteMessage(chatId, messageIdNum);
    } catch (error) {
      if (error instanceof MessageDeleteForbiddenError) {
        return {
          status: 'rejected',
          reason: 'delete_forbidden',
          message: `Telegram denied deleting message #${messageIdNum} (e.g. older than the bot deletion window).`,
        };
      }
      if (error instanceof MessageIdInvalidError || error instanceof MsgIdInvalidError) {
        return {
          status: 'rejected',
          reason: 'message_not_found',
          message: `Message #${messageIdNum} was not found or already deleted.`,
        };
      }
      throw error;
    }

    recordSelfDelete?.(chatId, messageIdNum);
    return { status: 'deleted', messageId: String(messageIdNum) };
  };

  const recordSelfForwarded = (
    chatId: string,
    sent: ForwardedBotMessage,
    source: ForwardSourceSnapshot | undefined,
    dropAuthor: boolean,
  ): void => {
    const synthetic: IngressTelegramMessage = captureIngressMetadata({
      chatId,
      messageId: sent.messageId,
      sender: buildSelfSender(chatId, 'self-forwarded message'),
      date: sent.date,
      text: sent.text,
      entities: sent.entities ?? [],
      ...(sent.richContent ? { richContent: sent.richContent } : {}),
      attachments: sent.attachments ?? [],
      ...(!dropAuthor && sent.forwardInfo ? { forwardInfo: sent.forwardInfo } : {}),
      ...(sent.mediaGroupId ? { mediaGroupId: sent.mediaGroupId } : {}),
    });
    const event = adapter.adaptMessage(synthetic);
    event.payload.isSelfSent = true;

    // Enrich the synthetic self-sent event from the archived source snapshot so
    // thumbnails, untruncated rich content, and resolved `forwarded-from` sender
    // names are immediately available even if frozen before the userbot echo arrives.
    if (source) {
      if (sent.richContentTruncated || (event.payload.content.length === 0 && source.content.length > 0)) {
        event.payload.content = source.content.map(node => ({ ...node }));
        event.payload.plainText = source.plainText;
      }
      if (source.attachments.length > 0) {
        if (event.payload.attachments.length === source.attachments.length) {
          event.payload.attachments = event.payload.attachments.map((att, index) => {
            const src = source.attachments[index]!;
            return {
              ...att,
              ...(att.thumbnailHash === undefined && src.thumbnailHash ? { thumbnailHash: src.thumbnailHash } : {}),
              ...(att.frameTimestamps === undefined && src.frameTimestamps ? { frameTimestamps: [...src.frameTimestamps] } : {}),
              ...(att.stickerSetName === undefined && src.stickerSetName ? { stickerSetName: src.stickerSetName } : {}),
              ...(att.stickerSetShortName === undefined && src.stickerSetShortName ? { stickerSetShortName: src.stickerSetShortName } : {}),
              ...(att.documentId === undefined && src.documentId ? { documentId: src.documentId } : {}),
              ...(att.emoji === undefined && src.emoji ? { emoji: src.emoji } : {}),
            };
          });
        } else if (event.payload.attachments.length === 0) {
          event.payload.attachments = source.attachments.map(att => ({ ...att }));
        }
      }
      if (source.linkPreviews && source.linkPreviews.length > 0 && !event.payload.linkPreviews?.length) {
        event.payload.linkPreviews = source.linkPreviews.map(lp => ({ ...lp }));
      }
      if (!dropAuthor && !event.payload.forwardInfo?.sender && !event.payload.forwardInfo?.senderName) {
        const resolvedForwardInfo = source.forwardInfo
          ?? (source.sender ? { fromUserId: source.sender.id, sender: source.sender } : undefined);
        if (resolvedForwardInfo) event.payload.forwardInfo = resolvedForwardInfo;
      }
    }

    if (dropAuthor) delete event.payload.forwardInfo;
    store.persistEvent(event);
  };

  const forwardMessages = async (
    chatId: string,
    messageIds: readonly string[],
    options?: ForwardMessagesOptions,
  ): Promise<ForwardMessagesResult> => {
    if (messageIds.length === 0) {
      return {
        status: 'rejected',
        reason: 'unknown_message',
        message: 'At least one message ID is required to forward.',
      };
    }

    const messageIdNums = messageIds.map(parseTelegramMessageId);
    const dropAuthor = options?.dropAuthor === true;

    let forwarded: ForwardedBotMessage[];
    try {
      forwarded = await bot.forwardMessages(chatId, messageIdNums, options);
    } catch (error) {
      if (
        error instanceof MessageIdInvalidError
        || error instanceof MsgIdInvalidError
        || (error instanceof RPCError && FORWARD_UNKNOWN_RPC_CODES.has(error.errorMessage))
      ) {
        return {
          status: 'rejected',
          reason: 'unknown_message',
          message: `One or more requested messages (${messageIds.join(', ')}) were not found or cannot be forwarded.`,
        };
      }
      if (error instanceof RPCError && error.errorMessage === 'CHAT_FORWARDS_RESTRICTED') {
        return {
          status: 'rejected',
          reason: 'forwards_restricted',
          message: 'Forwarding messages is restricted in this chat.',
        };
      }
      throw error;
    }

    if (forwarded.length === 0) {
      return {
        status: 'rejected',
        reason: 'not_forwardable',
        message: 'None of the requested messages could be forwarded (they may be deleted or non-forwardable service messages).',
      };
    }

    const pairSources = forwarded.length === messageIds.length;
    for (let i = 0; i < forwarded.length; i++) {
      const source = pairSources ? store.loadForwardSource(chatId, messageIds[i]!) : undefined;
      recordSelfForwarded(chatId, forwarded[i]!, source, dropAuthor);
    }

    return {
      status: 'forwarded',
      messages: forwarded.map(sent => ({ messageId: String(sent.messageId), date: sent.date })),
    };
  };

  return { sendMessage, sendSticker, editOwnMessage, deleteOwnMessage, forwardMessages };
};
