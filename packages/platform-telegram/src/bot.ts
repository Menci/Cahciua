import type { CustomEmojiMedia, SendMessageAttachment } from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';
import bigInt from 'big-integer';
import { Api, Rich, TelegramClient } from 'teleproto';
import { HTMLParser } from 'teleproto/extensions/html';
import { StoreSession, StringSession } from 'teleproto/sessions';

import { decideLinkPreviewOptions } from './link-preview';
import { hasRichOnlyMarkup, renderMarkdownToTelegramHTML } from './markdown';
import { createChatPeerResolver } from './peer';
import { createTeleprotoLogger } from './teleproto-logger';

export interface BotClientOptions {
  apiId: number;
  apiHash: string;
  token: string;
  sessionPath: string;
}

export interface BotInfo {
  id: number;
  firstName: string;
  username?: string;
}

export interface SentMessage {
  messageId: number;
  date: number;
  text: string;
}

export interface SendOptions {
  replyToMessageId?: number;
}

export interface MediaSendOptions extends SendOptions {
  fileName?: string;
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

export interface BotClient {
  start(): Promise<void>;
  stop(): Promise<void>;
  sendMessage(chatId: string, text: string, options?: SendOptions): Promise<SentMessage>;
  sendAttachment(chatId: string, attachment: BotAttachment, options?: MediaSendOptions): Promise<SentMessage>;
  sendMediaGroup(chatId: string, media: MediaGroupItem[], options?: SendOptions): Promise<SentMessage[]>;
  sendTypingAction(chatId: string): Promise<void>;
  setMessageReaction(chatId: string, messageId: number, emoji: string | undefined): Promise<void>;
  getCustomEmojiInfo(customEmojiIds: string[]): Promise<CustomEmojiMedia[]>;
  raw(): TelegramClient;
  botUserId(): string;
  botInfo(): BotInfo | undefined;
}

const IMAGE_EXTENSIONS = /\.(png|jpe?g)$/i;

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

const renderOptionalCaption = (caption: string | undefined): string | undefined =>
  caption ? renderMarkdownToTelegramHTML(caption) : undefined;

const toSent = (message: Api.Message): SentMessage => ({
  messageId: message.id,
  date: message.date,
  text: message.message,
});

const richMessageFor = (html: string): RichContentInput | undefined =>
  hasRichOnlyMarkup(html) ? Rich.html(html) : undefined;

type RichContentInput = Api.TypeInputRichMessage;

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

  const start = async () => {
    log.log('Starting bot...');
    await client.start({ botAuthToken: options.token });
    const me = await client.getMe();
    info = {
      id: Number(me.id),
      firstName: me.firstName ?? 'Bot',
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

  const sendMessage = async (chatId: string, text: string, opts?: SendOptions): Promise<SentMessage> => {
    const html = renderMarkdownToTelegramHTML(text);
    const richMessage = richMessageFor(html);
    const prepared = richMessage
      ? { richMessage }
      : { message: html, parseMode: 'html' as const };
    const [plainText, entities] = richMessage ? [html, []] : HTMLParser.parse(html);
    const sent = await client.sendMessage(await resolveChatPeer(chatId), {
      ...prepared,
      replyTo: opts?.replyToMessageId,
      ...decideLinkPreviewOptions(plainText, entities, chatId),
    });
    return toSent(sent);
  };

  const sendAttachment = async (
    chatId: string,
    attachment: BotAttachment,
    opts?: MediaSendOptions,
  ): Promise<SentMessage> => {
    const spec = ATTACHMENT_SPECS[attachment.type];
    const sent = await client.sendFile(await resolveChatPeer(chatId), {
      file: namedBuffer(attachment.buffer, spec.resolveFileName(opts?.fileName)),
      ...(spec.supportsCaption
        ? { caption: renderOptionalCaption(opts?.caption), parseMode: 'html' as const }
        : {}),
      replyTo: opts?.replyToMessageId,
      ...spec.extraParams(),
    });
    return toSent(sent);
  };

  const sendMediaGroup = async (chatId: string, media: MediaGroupItem[], opts?: SendOptions): Promise<SentMessage[]> => {
    const sent = await client.sendFile(await resolveChatPeer(chatId), {
      file: media.map((item, index) => namedBuffer(
        item.buffer,
        item.type === 'photo'
          ? photoFileName(item.fileName)
          : item.fileName ?? `${item.type}-${index}.bin`,
      )),
      caption: media.map(item => renderOptionalCaption(item.caption) ?? ''),
      parseMode: 'html',
      replyTo: opts?.replyToMessageId,
    });
    const messages = Array.isArray(sent) ? sent : [sent];
    return messages.map(toSent);
  };

  const sendTypingAction = async (chatId: string) => {
    await client.setTyping(await resolveChatPeer(chatId));
  };

  const setMessageReaction = async (chatId: string, messageId: number, emoji: string | undefined) => {
    await client.sendReaction(
      await resolveChatPeer(chatId),
      messageId,
      emoji ? [new Api.ReactionEmoji({ emoticon: emoji })] : [],
    );
  };

  const getCustomEmojiInfo = async (customEmojiIds: string[]): Promise<CustomEmojiMedia[]> => {
    if (customEmojiIds.length === 0) return [];
    const documents = await client.getCustomEmojiDocuments(customEmojiIds.map(id => bigInt(id)));
    return documents.flatMap((document): CustomEmojiMedia[] => {
      if (!(document instanceof Api.Document)) return [];
      return [{
        customEmojiId: String(document.id),
        format: document.mimeType === 'application/x-tgsticker'
          ? 'animated' : document.mimeType === 'video/webm' ? 'video' : 'static',
        download: async () => {
          const media = new Api.MessageMediaDocument({ document });
          const result = await client.downloadMedia(media, {});
          if (!Buffer.isBuffer(result)) throw new Error(`Failed to download custom emoji ${document.id}`);
          return result;
        },
      }];
    });
  };

  return {
    start,
    stop,
    sendMessage,
    sendAttachment,
    sendMediaGroup,
    sendTypingAction,
    setMessageReaction,
    getCustomEmojiInfo,
    raw: () => client,
    botUserId: () => userId,
    botInfo: () => info,
  };
};
