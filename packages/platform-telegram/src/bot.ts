import type {
  CustomEmojiMedia,
  ForwardMessagesOptions,
  PlatformCommandRegistration,
  RemoteStickerPackFetchResult,
  RichTextNode,
  SendMessageAttachment,
  StickerOrAnimationAttachment,
} from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';
import bigInt from 'big-integer';
import { Api, Rich, TelegramClient } from 'teleproto';
import { MessageNotModifiedError } from 'teleproto/errors';
import { StoreSession, StringSession } from 'teleproto/sessions';

import { createBotCommands } from './bot-commands';
import { createBotReactions, DisallowedReactionError } from './bot-reactions';
import { createBotStickers } from './bot-stickers';
import {
  prepareTelegramCaptionHtml,
  prepareTelegramHtml,
  splitTelegramPlainHtml,
  TELEGRAM_MAX_MESSAGE_LENGTH,
} from './html';
import { decideLinkPreviewOptions } from './link-preview';
import type { Attachment, ForwardInfo, MessageEntity } from './message';
import { parseRichMessage } from './message/rich-message';
import { convertEntities, fromTeleprotoMessage } from './message/teleproto';
import { createChatPeerResolver } from './peer';
import type { ChatPeerResolver } from './peer';
import { isParticipantLookupError } from './telegram-errors';
import { createTeleprotoLogger } from './teleproto-logger';

export { DisallowedReactionError };

export interface BotClientOptions {
  apiId: number;
  apiHash: string;
  token: string;
  sessionPath: string;
}

export interface BotInfo {
  id: number;
  firstName: string;
  lastName?: string;
  username?: string;
}

export interface SentMessage {
  messageId: number;
  date: number;
  text: string;
  entities?: MessageEntity[];
  richContent?: RichTextNode[];
}

export interface ForwardedBotMessage extends SentMessage {
  richContentTruncated?: boolean;
  attachments?: Attachment[];
  forwardInfo?: ForwardInfo;
  mediaGroupId?: string;
}

export interface SendOptions {
  replyToMessageId?: number;
}

export interface MediaSendOptions extends SendOptions {
  fileName?: string;
  caption?: string;
}

export interface StickerSendOptions extends SendOptions {
  caption?: string;
}

export interface MediaGroupItem {
  type: 'photo' | 'video' | 'audio' | 'document';
  buffer: Buffer;
  fileName?: string;
  caption?: string;
}

export interface BotAttachment {
  type: SendMessageAttachment['type'];
  buffer: Buffer;
}

export interface BotSticker {
  attachment: StickerOrAnimationAttachment;
  downloadMedia: () => Promise<Buffer | undefined>;
}

export type BotEditMessageResult =
  | { readonly status: 'edited'; readonly message: SentMessage; readonly editDate: number }
  | { readonly status: 'unchanged' };

export interface BotClient {
  start(): Promise<void>;
  stop(): Promise<void>;
  sendMessage(chatId: string, text: string, options?: SendOptions): Promise<SentMessage[]>;
  forwardMessages(chatId: string, messageIds: readonly number[], options?: ForwardMessagesOptions): Promise<ForwardedBotMessage[]>;
  editMessage(chatId: string, messageId: number, text: string): Promise<BotEditMessageResult>;
  deleteMessage(chatId: string, messageId: number): Promise<void>;
  sendAttachment(chatId: string, attachment: BotAttachment, options?: MediaSendOptions): Promise<SentMessage>;
  sendSticker(chatId: string, sticker: BotSticker, options?: StickerSendOptions): Promise<SentMessage>;
  sendPackSticker(chatId: string, sticker: { packId: string; documentId: string }, options?: SendOptions): Promise<SentMessage>;
  sendUploadedSticker(
    chatId: string,
    sticker: { readonly buffer: Buffer; readonly width: number; readonly height: number },
    options?: SendOptions,
  ): Promise<SentMessage>;
  downloadPackSticker(packId: string, documentId: string, signal?: AbortSignal): Promise<Buffer | undefined>;
  fetchStickerPack(packId: string, knownHash?: number): Promise<RemoteStickerPackFetchResult>;
  sendMediaGroup(chatId: string, media: MediaGroupItem[], options?: SendOptions): Promise<SentMessage[]>;
  sendTypingAction(chatId: string): Promise<void>;
  setMessageReaction(chatId: string, messageId: number, emoji: string | undefined): Promise<void>;
  getCustomEmojiInfo(customEmojiIds: string[]): Promise<CustomEmojiMedia[]>;
  registerCommands(registration: PlatformCommandRegistration): Promise<void>;
  resolveChatPeer: ChatPeerResolver;
  raw(): TelegramClient;
  botUserId(): string;
  botInfo(): BotInfo | undefined;
}

const IMAGE_EXTENSIONS = /\.(png|jpe?g)$/i;
const MAX_WARMED_MENTIONS = 4096;

/**
 * teleproto decides photo-vs-document purely from the file name extension and
 * only recognizes png/jpg/jpeg, so an image without one of those suffixes would
 * be sent as a document. Callers supply names for display, not for typing.
 */
const photoFileName = (fileName: string | undefined): string =>
  fileName && IMAGE_EXTENSIONS.test(fileName) ? fileName : 'photo.jpg';

const namedBuffer = (buffer: Buffer, fileName: string): Buffer => {
  Object.defineProperty(buffer, 'name', { value: fileName, enumerable: true });
  return buffer;
};

const toSent = (message: Api.Message): SentMessage => {
  const rich = message.richMessage instanceof Api.RichMessage && message.richMessage.blocks.length > 0
    ? parseRichMessage(message.richMessage)
    : undefined;
  const entities = !rich ? convertEntities(message.entities) : undefined;
  return {
    messageId: message.id,
    date: message.date,
    text: rich ? rich.plainText : message.message,
    ...(entities ? { entities } : {}),
    ...(rich ? { richContent: rich.content } : {}),
  };
};

interface AttachmentSendSpec {
  resolveFileName: (fileName: string | undefined) => string;
  supportsCaption: boolean;
  extraParams: () => Partial<Parameters<TelegramClient['sendFile']>[1]>;
}

const ATTACHMENT_SPECS: Record<SendMessageAttachment['type'], AttachmentSendSpec> = {
  photo: {
    resolveFileName: photoFileName,
    supportsCaption: true,
    extraParams: () => ({ forceDocument: false }),
  },
  document: {
    resolveFileName: name => name ?? 'document.bin',
    supportsCaption: true,
    extraParams: () => ({ forceDocument: true }),
  },
  video: {
    resolveFileName: name => name ?? 'video.bin',
    supportsCaption: true,
    extraParams: () => ({ forceDocument: false }),
  },
  audio: {
    resolveFileName: name => name ?? 'audio.bin',
    supportsCaption: true,
    extraParams: () => ({ forceDocument: false }),
  },
  voice: {
    resolveFileName: name => name ?? 'voice.ogg',
    supportsCaption: true,
    extraParams: () => ({ voiceNote: true }),
  },
  animation: {
    resolveFileName: name => name ?? 'animation.mp4',
    supportsCaption: true,
    extraParams: () => ({ attributes: [new Api.DocumentAttributeAnimated()] }),
  },
  video_note: {
    resolveFileName: name => name ?? 'video-note.mp4',
    supportsCaption: false,
    extraParams: () => ({ videoNote: true }),
  },
};

export const createBotClient = (options: BotClientOptions, logger: Logger): BotClient => {
  const log = logger.withContext('telegram:bot');
  const client = new TelegramClient(options.sessionPath ? new StoreSession(options.sessionPath) : new StringSession(''), options.apiId, options.apiHash, {
    connectionRetries: 3,
    catchUp: false,
    baseLogger: createTeleprotoLogger(log),
  });
  const resolveChatPeer = createChatPeerResolver(client);
  const userId = options.token.split(':')[0]!;
  let info: BotInfo | undefined;
  const warmedMentions = new Set<string>();

  const rememberWarmedMention = (key: string): void => {
    warmedMentions.delete(key);
    if (warmedMentions.size >= MAX_WARMED_MENTIONS) {
      const oldest = warmedMentions.values().next().value;
      if (oldest !== undefined) warmedMentions.delete(oldest);
    }
    warmedMentions.add(key);
  };

  /**
   * With `catchUp: false`, the bot may lack cached access hashes for channel
   * members. Without them, teleproto's `_replaceWithMention` cannot convert
   * `MessageEntityMentionName` (`tg://user?id=...`) to
   * `InputMessageEntityMentionName`; invoking `channels.GetParticipant`
   * populates the session entity cache as a side effect.
   */
  const warmMentionEntities = async (
    chatId: string,
    peer: Api.TypeInputPeer,
    userIds: readonly string[],
  ): Promise<void> => {
    if (userIds.length === 0 || !(peer instanceof Api.InputPeerChannel)) return;
    const pending = [...new Set(userIds)].filter(id => !warmedMentions.has(`${chatId}:${id}`));
    if (pending.length === 0) return;
    await Promise.all(pending.map(async targetUserId => {
      try {
        await client.invoke(new Api.channels.GetParticipant({
          channel: peer,
          participant: new Api.InputPeerUser({ userId: bigInt(targetUserId), accessHash: bigInt(0) }),
        }));
        rememberWarmedMention(`${chatId}:${targetUserId}`);
      } catch (error) {
        if (isParticipantLookupError(error)) {
          log.withError(error).withFields({ chatId, userId: targetUserId }).debug('Mention entity lookup skipped');
          return;
        }
        throw error;
      }
    }));
  };

  const stickers = createBotStickers({ client, resolveChatPeer, warmMentionEntities, toSent, namedBuffer });
  const reactions = createBotReactions({ client, resolveChatPeer, logger: log });
  const commands = createBotCommands({ client, resolveChatPeer, logger: log });

  const start = async () => {
    log.log('Starting bot...');
    await client.start({ botAuthToken: options.token });
    const me = await client.getMe();
    info = {
      id: Number(me.id),
      firstName: me.firstName ?? 'Bot',
      ...(me.lastName ? { lastName: me.lastName } : {}),
      username: me.username === '' ? undefined : me.username,
    };
    log.withFields({
      id: info.id,
      username: info.username,
      name: [me.firstName, me.lastName].filter(Boolean).join(' '),
    }).log('Bot authenticated');
  };

  const stop = async () => {
    log.log('Stopping bot...');
    await client.destroy();
    log.log('Bot stopped');
  };

  const sendMessage = async (chatId: string, text: string, opts?: SendOptions): Promise<SentMessage[]> => {
    const prepared = prepareTelegramHtml(text);
    const peer = await resolveChatPeer(chatId);
    await warmMentionEntities(chatId, peer, prepared.mentionUserIds);
    if (prepared.mode === 'rich') {
      const sent = await client.sendMessage(peer, {
        richMessage: Rich.html(prepared.html),
        replyTo: opts?.replyToMessageId,
        ...decideLinkPreviewOptions(prepared.plainText, prepared.linkUrls, chatId),
      });
      return [toSent(sent)];
    }
    const chunks = prepared.plainText.length <= TELEGRAM_MAX_MESSAGE_LENGTH
      ? [prepared.html]
      : splitTelegramPlainHtml(prepared.html);
    const sentMessages: SentMessage[] = [];
    for (let i = 0; i < chunks.length; i++) {
      const chunkHtml = chunks[i]!;
      const chunkMeta = chunks.length === 1 ? prepared : prepareTelegramHtml(chunkHtml);
      const sent = await client.sendMessage(peer, {
        message: chunkHtml,
        parseMode: 'html',
        replyTo: i === 0 ? opts?.replyToMessageId : undefined,
        ...decideLinkPreviewOptions(chunkMeta.plainText, chunkMeta.linkUrls, chatId),
      });
      sentMessages.push(toSent(sent));
    }
    return sentMessages;
  };

  const sendAttachment = async (
    chatId: string,
    attachment: BotAttachment,
    opts?: MediaSendOptions,
  ): Promise<SentMessage> => {
    const spec = ATTACHMENT_SPECS[attachment.type];
    const peer = await resolveChatPeer(chatId);
    const caption = spec.supportsCaption && opts?.caption
      ? prepareTelegramCaptionHtml(opts.caption)
      : undefined;
    if (caption) await warmMentionEntities(chatId, peer, caption.mentionUserIds);
    const sent = await client.sendFile(peer, {
      file: namedBuffer(attachment.buffer, spec.resolveFileName(opts?.fileName)),
      ...(spec.supportsCaption
        ? { caption: caption?.html, parseMode: 'html' as const }
        : {}),
      replyTo: opts?.replyToMessageId,
      ...spec.extraParams(),
    });
    return toSent(sent);
  };

  const sendMediaGroup = async (chatId: string, media: MediaGroupItem[], opts?: SendOptions): Promise<SentMessage[]> => {
    const peer = await resolveChatPeer(chatId);
    const preparedCaptions = media.map(item => (item.caption ? prepareTelegramCaptionHtml(item.caption) : undefined));
    await warmMentionEntities(chatId, peer, preparedCaptions.flatMap(c => c?.mentionUserIds ?? []));
    const sent = await client.sendFile(peer, {
      file: media.map((item, index) => namedBuffer(
        item.buffer,
        item.type === 'photo'
          ? photoFileName(item.fileName)
          : item.fileName ?? `${item.type}-${index}.bin`,
      )),
      caption: preparedCaptions.map(c => c?.html ?? ''),
      parseMode: 'html',
      replyTo: opts?.replyToMessageId,
    });
    const messages = Array.isArray(sent) ? sent : [sent];
    return messages.map(toSent);
  };

  const sendTypingAction = async (chatId: string) => {
    await client.setTyping(await resolveChatPeer(chatId));
  };

  const editMessage = async (
    chatId: string,
    messageId: number,
    text: string,
  ): Promise<BotEditMessageResult> => {
    const prepared = prepareTelegramHtml(text);
    if (prepared.mode === 'plain' && prepared.plainText.length > TELEGRAM_MAX_MESSAGE_LENGTH) {
      throw new Error(
        `Edited message text is too long (${prepared.plainText.length} chars; Telegram maximum is ${TELEGRAM_MAX_MESSAGE_LENGTH}).`,
      );
    }
    const peer = await resolveChatPeer(chatId);
    await warmMentionEntities(chatId, peer, prepared.mentionUserIds);
    const linkPreviewOpts = decideLinkPreviewOptions(prepared.plainText, prepared.linkUrls, chatId);
    try {
      const edited = prepared.mode === 'rich'
        ? await client.editMessage(peer, {
          message: messageId,
          richMessage: Rich.html(prepared.html),
          ...linkPreviewOpts,
        })
        : await client.editMessage(peer, {
          message: messageId,
          text: prepared.html,
          parseMode: 'html',
          ...linkPreviewOpts,
        });
      return {
        status: 'edited',
        message: toSent(edited),
        editDate: edited.editDate ?? Math.floor(Date.now() / 1000),
      };
    } catch (error) {
      if (error instanceof MessageNotModifiedError)
        return { status: 'unchanged' };
      throw error;
    }
  };

  const deleteMessage = async (chatId: string, messageId: number): Promise<void> => {
    const peer = await resolveChatPeer(chatId);
    if (peer instanceof Api.InputPeerChannel) {
      await client.invoke(new Api.channels.DeleteMessages({
        channel: peer,
        id: [messageId],
      }));
      return;
    }
    await client.invoke(new Api.messages.DeleteMessages({
      id: [messageId],
      revoke: true,
    }));
  };

  const forwardMessages = async (
    chatId: string,
    messageIds: readonly number[],
    opts?: ForwardMessagesOptions,
  ): Promise<ForwardedBotMessage[]> => {
    const peer = await resolveChatPeer(chatId);
    const forwarded = await client.forwardMessages(peer, {
      messages: [...messageIds],
      fromPeer: peer,
      ...(opts?.dropAuthor ? { dropAuthor: true } : {}),
    });
    const results: ForwardedBotMessage[] = [];
    for (const item of forwarded) {
      if (!(item instanceof Api.Message)) continue;
      const parsed = fromTeleprotoMessage(item);
      if (parsed) {
        results.push({
          messageId: parsed.messageId,
          date: parsed.date,
          text: parsed.text,
          ...(parsed.entities ? { entities: parsed.entities } : {}),
          ...(parsed.richContent ? { richContent: parsed.richContent } : {}),
          ...(parsed.richContentTruncated ? { richContentTruncated: true } : {}),
          ...(parsed.attachments && parsed.attachments.length > 0 ? { attachments: parsed.attachments } : {}),
          ...(parsed.forwardInfo ? { forwardInfo: parsed.forwardInfo } : {}),
          ...(parsed.mediaGroupId ? { mediaGroupId: parsed.mediaGroupId } : {}),
        });
      } else {
        results.push(toSent(item));
      }
    }
    return results;
  };

  return {
    start,
    stop,
    sendMessage,
    forwardMessages,
    editMessage,
    deleteMessage,
    sendAttachment,
    sendSticker: stickers.sendSticker,
    sendPackSticker: stickers.sendPackSticker,
    sendUploadedSticker: stickers.sendUploadedSticker,
    downloadPackSticker: stickers.downloadPackSticker,
    fetchStickerPack: stickers.fetchStickerPack,
    sendMediaGroup,
    sendTypingAction,
    setMessageReaction: reactions.setMessageReaction,
    getCustomEmojiInfo: stickers.getCustomEmojiInfo,
    registerCommands: commands.registerCommands,
    resolveChatPeer,
    raw: () => client,
    botUserId: () => userId,
    botInfo: () => info,
  };
};
