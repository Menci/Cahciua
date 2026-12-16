import { isTransientError, NonRetriableEnrichmentError, retryTransient } from '@cahciua/contracts';
import type {
  CustomEmojiMedia,
  PlatformCommandRegistration,
  RemoteStickerPackFetchResult,
  RemoteStickerPackItem,
  RichTextNode,
  SendMessageAttachment,
  StickerMediaFormat,
  StickerOrAnimationAttachment,
} from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';
import bigInt from 'big-integer';
import { Api, Rich, TelegramClient } from 'teleproto';
import { CustomFile } from 'teleproto/client/uploads';
import {
  ChannelInvalidError,
  ChannelPrivateError,
  ChatAdminRequiredError,
  FileReferenceExpiredError,
  ParticipantIdInvalidError,
  ReactionInvalidError,
  StickersetInvalidError,
  UserIdInvalidError,
  UserNotParticipantError,
} from 'teleproto/errors';
import { StoreSession, StringSession } from 'teleproto/sessions';

import {
  prepareTelegramCaptionHtml,
  prepareTelegramHtml,
  splitTelegramPlainHtml,
  TELEGRAM_MAX_MESSAGE_LENGTH,
} from './html';
import { decideLinkPreviewOptions } from './link-preview';
import { getLru, setLru } from './lru';
import type { MessageEntity } from './message';
import { parseRichMessage } from './message/rich-message';
import { convertEntities } from './message/teleproto';
import { createChatPeerResolver } from './peer';
import { createTeleprotoLogger } from './teleproto-logger';
import { isInaccessibleChatError, isPermanentTelegramError } from './userbot';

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
  entities?: MessageEntity[];
  richContent?: RichTextNode[];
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

export class DisallowedReactionError extends Error {
  readonly chatId: string;
  readonly emoji: string;
  readonly allowedEmojis?: readonly string[];

  constructor(
    chatId: string,
    emoji: string,
    message: string,
    allowedEmojis?: readonly string[],
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'DisallowedReactionError';
    this.chatId = chatId;
    this.emoji = emoji;
    if (allowedEmojis) this.allowedEmojis = allowedEmojis;
  }
}

export interface BotClient {
  start(): Promise<void>;
  stop(): Promise<void>;
  sendMessage(chatId: string, text: string, options?: SendOptions): Promise<SentMessage[]>;
  sendAttachment(chatId: string, attachment: BotAttachment, options?: MediaSendOptions): Promise<SentMessage>;
  sendSticker(chatId: string, sticker: BotSticker, options?: StickerSendOptions): Promise<SentMessage>;
  sendPackSticker(chatId: string, sticker: { packId: string; documentId: string }, options?: SendOptions): Promise<SentMessage>;
  downloadPackSticker(packId: string, documentId: string): Promise<Buffer | undefined>;
  fetchStickerPack(packId: string, knownHash?: number): Promise<RemoteStickerPackFetchResult>;
  sendMediaGroup(chatId: string, media: MediaGroupItem[], options?: SendOptions): Promise<SentMessage[]>;
  sendTypingAction(chatId: string): Promise<void>;
  setMessageReaction(chatId: string, messageId: number, emoji: string | undefined): Promise<void>;
  getCustomEmojiInfo(customEmojiIds: string[]): Promise<CustomEmojiMedia[]>;
  registerCommands(registration: PlatformCommandRegistration): Promise<void>;
  raw(): TelegramClient;
  botUserId(): string;
  botInfo(): BotInfo | undefined;
}

const IMAGE_EXTENSIONS = /\.(png|jpe?g)$/i;
const MAX_CACHED_STICKER_SETS = 128;
const MAX_CACHED_BOT_DOCUMENTS = 512;
const MAX_CACHED_CHAT_REACTIONS = 256;
const AVAILABLE_REACTIONS_TTL_MS = 30 * 60 * 1000;
const ALLOWED_REACTION_SAMPLE_LIMIT = 15;
const COMMON_STANDARD_REACTIONS = ['👍', '👎', '❤️', '🔥', '🥰', '👏', '😁', '🤔', '🤯', '😱', '🤬', '😢', '🎉', '🤩', '🤮', '💩', '🙏', '👌', '🕊', '🤡'] as const;

type ChatReactionsPolicy =
  | { kind: 'all' }
  | { kind: 'none' }
  | { kind: 'some'; emojis: string[]; canonicalByNormalized: Map<string, string> }
  | { kind: 'unknown' };

const normalizeReactionEmoji = (emoji: string): string => emoji.replace(/\uFE0F/g, '');

const extractChatReactionsPolicy = (result: Pick<Api.messages.ChatFull, 'fullChat'>): ChatReactionsPolicy => {
  const { fullChat } = result;
  if (!(fullChat instanceof Api.ChannelFull) && !(fullChat instanceof Api.ChatFull))
    return { kind: 'unknown' };
  const available = fullChat.availableReactions;
  if (available instanceof Api.ChatReactionsNone) return { kind: 'none' };
  if (available instanceof Api.ChatReactionsAll) return { kind: 'all' };
  if (available instanceof Api.ChatReactionsSome) {
    const emojis: string[] = [];
    const canonicalByNormalized = new Map<string, string>();
    for (const reaction of available.reactions) {
      if (reaction instanceof Api.ReactionEmoji && reaction.emoticon !== '') {
        emojis.push(reaction.emoticon);
        const normalized = normalizeReactionEmoji(reaction.emoticon);
        if (!canonicalByNormalized.has(normalized))
          canonicalByNormalized.set(normalized, reaction.emoticon);
      }
    }
    return { kind: 'some', emojis, canonicalByNormalized };
  }
  return { kind: 'unknown' };
};

const buildDisallowedReactionError = (
  chatId: string,
  emoji: string,
  policy: ChatReactionsPolicy,
  options?: ErrorOptions,
): DisallowedReactionError => {
  if (policy.kind === 'none')
    return new DisallowedReactionError(chatId, emoji, 'Reactions are disabled in this chat.', [], options);
  if (policy.kind === 'some') {
    if (policy.emojis.length === 0) {
      return new DisallowedReactionError(
        chatId,
        emoji,
        'No standard emoji reactions are enabled in this chat.',
        [],
        options,
      );
    }
    const sample = policy.emojis.slice(0, ALLOWED_REACTION_SAMPLE_LIMIT);
    const remaining = policy.emojis.length - sample.length;
    const suffix = remaining > 0 ? ` (and ${remaining} more)` : '';
    return new DisallowedReactionError(
      chatId,
      emoji,
      `Reaction "${emoji}" is not allowed in this chat. Allowed reactions: ${sample.join(' ')}${suffix}.`,
      policy.emojis,
      options,
    );
  }
  return new DisallowedReactionError(
    chatId,
    emoji,
    `Reaction "${emoji}" is not supported as a Telegram reaction in this chat. Try a standard reaction such as ${COMMON_STANDARD_REACTIONS.join(' ')}.`,
    undefined,
    options,
  );
};

const previewOptionsFor = (plainText: string, linkUrls: readonly string[], chatId: string) =>
  decideLinkPreviewOptions(
    plainText,
    linkUrls.map(url => new Api.MessageEntityTextUrl({ offset: 0, length: 0, url })),
    chatId,
  );

/**
 * teleproto decides photo-vs-document purely from the file name extension and
 * only recognizes png/jpg/jpeg, so an image without one of those suffixes would
 * be sent as a document. Callers supply names for display, not for typing.
 */
const photoFileName = (fileName: string | undefined): string =>
  fileName && IMAGE_EXTENSIONS.test(fileName) ? fileName : 'photo.jpg';

const animationFileName = (attachment: StickerOrAnimationAttachment): string => {
  const expectedExtension = attachment.mimeType === 'image/gif' ? /\.gif$/i : /\.mp4$/i;
  if (attachment.fileName && expectedExtension.test(attachment.fileName))
    return attachment.fileName;
  return attachment.mimeType === 'image/gif' ? 'animation.gif' : 'animation.mp4';
};

const stickerFileName = (mimeType: string | undefined): string => {
  if (mimeType === 'application/x-tgsticker') return 'sticker.tgs';
  if (mimeType === 'video/webm') return 'sticker.webm';
  return 'sticker.webp';
};

const detectDocumentStickerFormat = (mimeType?: string): StickerMediaFormat =>
  mimeType === 'application/x-tgsticker'
    ? 'animated'
    : mimeType === 'video/webm'
      ? 'video'
      : 'static';

const toInputDocument = (doc: Api.Document): Api.InputDocument => new Api.InputDocument({
  id: doc.id,
  accessHash: doc.accessHash,
  fileReference: doc.fileReference,
});

const extractSentDocument = (sent: Api.Message): Api.Document | undefined =>
  sent.media instanceof Api.MessageMediaDocument && sent.media.document instanceof Api.Document
    ? sent.media.document
    : undefined;

const buildReuploadAttributes = (attachment: StickerOrAnimationAttachment): Api.TypeDocumentAttribute[] => {
  if (attachment.type === 'animation') {
    const attrs: Api.TypeDocumentAttribute[] = [new Api.DocumentAttributeAnimated()];
    if (attachment.width != null && attachment.height != null) {
      attrs.push(new Api.DocumentAttributeVideo({
        w: attachment.width,
        h: attachment.height,
        duration: attachment.duration ?? 0,
        supportsStreaming: true,
      }));
    }
    return attrs;
  }

  const attrs: Api.TypeDocumentAttribute[] = [
    new Api.DocumentAttributeSticker({
      alt: attachment.emoji ?? '',
      stickerset: new Api.InputStickerSetEmpty(),
    }),
  ];
  if (attachment.width != null && attachment.height != null) {
    if (attachment.mimeType === 'video/webm') {
      attrs.push(new Api.DocumentAttributeVideo({
        w: attachment.width,
        h: attachment.height,
        duration: attachment.duration ?? 0,
      }));
    } else {
      attrs.push(new Api.DocumentAttributeImageSize({
        w: attachment.width,
        h: attachment.height,
      }));
    }
  }
  return attrs;
};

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

const isExpectedMentionLookupError = (error: unknown): boolean =>
  error instanceof UserNotParticipantError
  || error instanceof ParticipantIdInvalidError
  || error instanceof UserIdInvalidError
  || error instanceof ChatAdminRequiredError
  || error instanceof ChannelInvalidError
  || error instanceof ChannelPrivateError;

const MAX_WARMED_MENTIONS = 4096;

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
  const stickerSetCache = new Map<string, Map<string, Api.Document>>();
  const botDocumentCache = new Map<string, Api.InputDocument>();
  const availableReactionsCache = new Map<string, { policy: ChatReactionsPolicy; expiresAt: number }>();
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
        if (isExpectedMentionLookupError(error)) {
          log.withError(error).withFields({ chatId, userId: targetUserId }).debug('Mention entity lookup skipped');
          return;
        }
        throw error;
      }
    }));
  };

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

  const sendMessage = async (chatId: string, text: string, opts?: SendOptions): Promise<SentMessage[]> => {
    const prepared = prepareTelegramHtml(text);
    const peer = await resolveChatPeer(chatId);
    await warmMentionEntities(chatId, peer, prepared.mentionUserIds);
    if (prepared.mode === 'rich') {
      const sent = await client.sendMessage(peer, {
        richMessage: Rich.html(prepared.html),
        replyTo: opts?.replyToMessageId,
        ...previewOptionsFor(prepared.plainText, prepared.linkUrls, chatId),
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
        ...previewOptionsFor(chunkMeta.plainText, chunkMeta.linkUrls, chatId),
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

  const indexStickerSetDocuments = (
    set: Api.messages.StickerSet,
    requestedKey: string,
  ): Map<string, Api.Document> => {
    const docs = new Map<string, Api.Document>();
    for (const doc of set.documents) {
      if (doc instanceof Api.Document)
        docs.set(String(doc.id), doc);
    }
    const canonicalKey = set.set.shortName || requestedKey;
    setLru(stickerSetCache, canonicalKey, docs, MAX_CACHED_STICKER_SETS);
    if (requestedKey !== canonicalKey)
      setLru(stickerSetCache, requestedKey, docs, MAX_CACHED_STICKER_SETS);
    return docs;
  };

  const fetchStickerSetDocs = async (shortName: string): Promise<Map<string, Api.Document> | undefined> => {
    let set: Api.messages.TypeStickerSet;
    try {
      set = await client.getStickerSet(new Api.InputStickerSetShortName({ shortName }));
    } catch (error) {
      if (error instanceof StickersetInvalidError) {
        stickerSetCache.delete(shortName);
        return undefined;
      }
      throw error;
    }
    if (!(set instanceof Api.messages.StickerSet)) {
      stickerSetCache.delete(shortName);
      return undefined;
    }
    return indexStickerSetDocuments(set, shortName);
  };

  const withPackDocument = async <T>(
    packId: string,
    documentId: string,
    run: (doc: Api.Document) => Promise<T>,
  ): Promise<{ found: true; value: T } | { found: false; cause?: unknown }> => {
    const cachedDoc = getLru(stickerSetCache, packId)?.get(documentId);
    const fromCache = cachedDoc !== undefined;
    const doc = cachedDoc ?? (await fetchStickerSetDocs(packId))?.get(documentId);
    if (!doc) return { found: false };
    try {
      return { found: true, value: await run(doc) };
    } catch (error) {
      if (!(error instanceof FileReferenceExpiredError) || !fromCache) throw error;
      stickerSetCache.delete(packId);
      const refreshed = (await fetchStickerSetDocs(packId))?.get(documentId);
      if (!refreshed) return { found: false, cause: error };
      return { found: true, value: await run(refreshed) };
    }
  };

  const cacheBotDocument = (sourceDocId: string | undefined, sent: Api.Message): void => {
    const sentDoc = extractSentDocument(sent);
    if (!sentDoc) return;
    const inputDoc = toInputDocument(sentDoc);
    if (sourceDocId) setLru(botDocumentCache, sourceDocId, inputDoc, MAX_CACHED_BOT_DOCUMENTS);
    setLru(botDocumentCache, String(sentDoc.id), inputDoc, MAX_CACHED_BOT_DOCUMENTS);
  };

  const sendSticker = async (
    chatId: string,
    sticker: BotSticker,
    opts?: StickerSendOptions,
  ): Promise<SentMessage> => {
    const { attachment } = sticker;
    const peer = await resolveChatPeer(chatId);
    const caption = attachment.type === 'animation' && opts?.caption
      ? prepareTelegramCaptionHtml(opts.caption)
      : undefined;
    if (caption) await warmMentionEntities(chatId, peer, caption.mentionUserIds);
    const captionParams = caption
      ? { caption: caption.html, parseMode: 'html' as const }
      : {};
    const sendInputDocument = (id: Api.InputDocument) => client.sendFile(peer, {
      file: new Api.InputMediaDocument({ id }),
      ...captionParams,
      replyTo: opts?.replyToMessageId,
    });

    if (attachment.type === 'sticker' && attachment.stickerSetShortName && attachment.documentId) {
      const sentFromPack = await withPackDocument(
        attachment.stickerSetShortName,
        attachment.documentId,
        async doc => toSent(await sendInputDocument(toInputDocument(doc))),
      );
      if (sentFromPack.found) return sentFromPack.value;
    }

    const docId = attachment.documentId;
    if (docId) {
      const cached = getLru(botDocumentCache, docId);
      if (cached) {
        try {
          const sent = await sendInputDocument(cached);
          cacheBotDocument(docId, sent);
          return toSent(sent);
        } catch (error) {
          if (!(error instanceof FileReferenceExpiredError)) throw error;
          botDocumentCache.delete(docId);
        }
      }
    }

    const buffer = await sticker.downloadMedia();
    if (!buffer)
      throw new Error(`Failed to download ${attachment.type} media from source message`);

    const fileName = attachment.type === 'animation'
      ? animationFileName(attachment)
      : stickerFileName(attachment.mimeType);
    const attributes = buildReuploadAttributes(attachment);

    // teleproto infers MIME types from filename via `mime`, which does not know `.tgs`
    // and would fall back to `application/octet-stream`, breaking animated stickers.
    let sent: Api.Message;
    if (attachment.type === 'sticker' && attachment.mimeType === 'application/x-tgsticker') {
      const uploaded = await client.uploadFile({
        file: new CustomFile(fileName, buffer.length, '', buffer),
        workers: 1,
      });
      const media = new Api.InputMediaUploadedDocument({
        file: uploaded,
        mimeType: 'application/x-tgsticker',
        attributes: [new Api.DocumentAttributeFilename({ fileName }), ...attributes],
      });
      sent = await client.sendFile(peer, { file: media, replyTo: opts?.replyToMessageId });
    } else {
      sent = await client.sendFile(peer, {
        file: namedBuffer(buffer, fileName),
        attributes,
        ...captionParams,
        replyTo: opts?.replyToMessageId,
      });
    }

    cacheBotDocument(docId, sent);
    return toSent(sent);
  };

  const sendPackSticker: BotClient['sendPackSticker'] = async (chatId, { packId, documentId }, opts) => {
    const peer = await resolveChatPeer(chatId);
    const result = await withPackDocument(packId, documentId, async doc => toSent(await client.sendFile(peer, {
      file: new Api.InputMediaDocument({ id: toInputDocument(doc) }),
      replyTo: opts?.replyToMessageId,
    })));
    if (!result.found)
      throw new Error(`Sticker document ${documentId} not found in pack "${packId}"`, result.cause ? { cause: result.cause } : undefined);
    return result.value;
  };

  const downloadPackSticker: BotClient['downloadPackSticker'] = async (packId, documentId) => {
    const result = await withPackDocument(packId, documentId, async doc => {
      const downloaded = await client.downloadMedia(new Api.MessageMediaDocument({ document: doc }), {});
      return Buffer.isBuffer(downloaded) ? downloaded : undefined;
    });
    return result.found ? result.value : undefined;
  };

  const fetchStickerPack: BotClient['fetchStickerPack'] = async (requestedPackId, knownHash) => {
    let result: Api.messages.TypeStickerSet;
    try {
      result = await client.invoke(new Api.messages.GetStickerSet({
        stickerset: new Api.InputStickerSetShortName({ shortName: requestedPackId }),
        hash: knownHash ?? 0,
      }));
    } catch (error) {
      if (error instanceof StickersetInvalidError) {
        stickerSetCache.delete(requestedPackId);
        return { status: 'not_found' };
      }
      throw error;
    }

    if (result instanceof Api.messages.StickerSetNotModified)
      return { status: 'not_modified' };

    const setInfo = result.set;
    const packId = setInfo.shortName || requestedPackId;
    const docsById = indexStickerSetDocuments(result, requestedPackId);
    const emojiByDocId = new Map<string, string>();
    for (const pack of result.packs) {
      if (!pack.emoticon) continue;
      for (const docId of pack.documents) {
        const key = String(docId);
        if (!emojiByDocId.has(key)) emojiByDocId.set(key, pack.emoticon);
      }
    }

    const stickers: RemoteStickerPackItem[] = [];
    for (const rawDoc of result.documents) {
      if (!(rawDoc instanceof Api.Document)) continue;
      const docId = String(rawDoc.id);

      const stickerAttr = rawDoc.attributes.find(
        (a): a is Api.DocumentAttributeSticker => a instanceof Api.DocumentAttributeSticker,
      );
      const customEmojiAttr = rawDoc.attributes.find(
        (a): a is Api.DocumentAttributeCustomEmoji => a instanceof Api.DocumentAttributeCustomEmoji,
      );
      const imageSizeAttr = rawDoc.attributes.find(
        (a): a is Api.DocumentAttributeImageSize => a instanceof Api.DocumentAttributeImageSize,
      );
      const videoAttr = rawDoc.attributes.find(
        (a): a is Api.DocumentAttributeVideo => a instanceof Api.DocumentAttributeVideo,
      );

      const altEmoji = [stickerAttr?.alt, customEmojiAttr?.alt, emojiByDocId.get(docId)].find(Boolean);
      const width = videoAttr?.w ?? imageSizeAttr?.w;
      const height = videoAttr?.h ?? imageSizeAttr?.h;
      const durationSec = videoAttr && videoAttr.duration > 0 ? videoAttr.duration : undefined;

      stickers.push({
        index: stickers.length + 1,
        documentId: docId,
        format: detectDocumentStickerFormat(rawDoc.mimeType),
        ...(altEmoji ? { emoji: altEmoji } : {}),
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
        ...(durationSec !== undefined ? { durationSec } : {}),
        download: async () => {
          const downloaded = await client.downloadMedia(new Api.MessageMediaDocument({ document: rawDoc }), {});
          if (!Buffer.isBuffer(downloaded))
            throw new Error(`Failed to download sticker document ${docId} from pack "${packId}"`);
          return downloaded;
        },
      });
    }

    const thumbDoc = setInfo.thumbDocumentId !== undefined
      ? docsById.get(String(setInfo.thumbDocumentId))
      : undefined;
    const downloadableThumb = setInfo.thumbs?.find(
      (t): t is Api.PhotoSize | Api.PhotoSizeProgressive =>
        t instanceof Api.PhotoSize || t instanceof Api.PhotoSizeProgressive,
    );

    const downloadThumb = thumbDoc
      ? async () => {
        const downloaded = await client.downloadMedia(new Api.MessageMediaDocument({ document: thumbDoc }), {});
        return Buffer.isBuffer(downloaded)
          ? { buffer: downloaded, format: detectDocumentStickerFormat(thumbDoc.mimeType) }
          : undefined;
      }
      : (downloadableThumb && setInfo.thumbVersion !== undefined
          ? async () => {
            const location = new Api.InputStickerSetThumb({
              stickerset: new Api.InputStickerSetID({ id: setInfo.id, accessHash: setInfo.accessHash }),
              thumbVersion: setInfo.thumbVersion!,
            });
            const downloaded = await client.downloadFile(location, {
              ...(setInfo.thumbDcId !== undefined ? { dcId: setInfo.thumbDcId } : {}),
            });
            if (!Buffer.isBuffer(downloaded)) return undefined;
            const format: StickerMediaFormat = downloadableThumb.type === 'a'
              ? 'animated'
              : downloadableThumb.type === 'v'
                ? 'video'
                : 'static';
            return { buffer: downloaded, format };
          }
          : undefined);

    return {
      status: 'ok',
      pack: {
        packId,
        title: setInfo.title,
        hash: setInfo.hash,
        ...(setInfo.thumbVersion !== undefined ? { thumbVersion: setInfo.thumbVersion } : {}),
        ...(downloadThumb ? { downloadThumb } : {}),
        stickers,
      },
    };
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

  const getCachedChatReactionsPolicy = (chatId: string): ChatReactionsPolicy | undefined => {
    const cached = getLru(availableReactionsCache, chatId);
    return cached && cached.expiresAt > Date.now() ? cached.policy : undefined;
  };

  const fetchChatReactionsPolicy = async (
    chatId: string,
    peer: Api.TypeInputPeer,
  ): Promise<ChatReactionsPolicy> => {
    const request = peer instanceof Api.InputPeerChannel
      ? new Api.channels.GetFullChannel({ channel: peer })
      : peer instanceof Api.InputPeerChat
        ? new Api.messages.GetFullChat({ chatId: peer.chatId })
        : undefined;
    if (!request) return { kind: 'all' };

    let policy: ChatReactionsPolicy;
    try {
      policy = extractChatReactionsPolicy(await client.invoke(request));
    } catch (error) {
      if (
        error instanceof ChatAdminRequiredError
        || (peer instanceof Api.InputPeerChannel && (error instanceof ChannelPrivateError || error instanceof ChannelInvalidError))
      ) {
        log.withError(error).withFields({ chatId }).debug('Available reactions lookup skipped');
        return { kind: 'unknown' };
      }
      throw error;
    }

    if (policy.kind !== 'unknown')
      setLru(availableReactionsCache, chatId, { policy, expiresAt: Date.now() + AVAILABLE_REACTIONS_TTL_MS }, MAX_CACHED_CHAT_REACTIONS);
    return policy;
  };

  const setMessageReaction = async (chatId: string, messageId: number, emoji: string | undefined) => {
    const peer = await resolveChatPeer(chatId);
    if (!emoji) {
      await client.sendReaction(peer, messageId, []);
      return;
    }

    const cachedPolicy = getCachedChatReactionsPolicy(chatId);
    const policy = cachedPolicy ?? await fetchChatReactionsPolicy(chatId, peer);
    if (policy.kind === 'none')
      throw buildDisallowedReactionError(chatId, emoji, policy);

    let emoticon = emoji;
    if (policy.kind === 'some') {
      const canonical = policy.canonicalByNormalized.get(normalizeReactionEmoji(emoji));
      if (!canonical)
        throw buildDisallowedReactionError(chatId, emoji, policy);
      emoticon = canonical;
    }

    try {
      await client.sendReaction(peer, messageId, [new Api.ReactionEmoji({ emoticon })]);
    } catch (error) {
      if (!(error instanceof ReactionInvalidError)) throw error;
      availableReactionsCache.delete(chatId);
      let fresh: ChatReactionsPolicy = policy;
      if (cachedPolicy) {
        try {
          fresh = await fetchChatReactionsPolicy(chatId, peer);
        } catch (refreshError) {
          log.withError(refreshError).withFields({ chatId }).warn('Failed to refresh available reactions after ReactionInvalidError');
          fresh = { kind: 'unknown' };
        }
      }
      throw buildDisallowedReactionError(chatId, emoji, fresh, { cause: error });
    }
  };

  const getCustomEmojiInfo = async (customEmojiIds: string[]): Promise<CustomEmojiMedia[]> => {
    if (customEmojiIds.length === 0) return [];
    let documents: Api.TypeDocument[];
    try {
      documents = await client.getCustomEmojiDocuments(customEmojiIds.map(id => bigInt(id)));
    } catch (error) {
      if (isPermanentTelegramError(error))
        throw new NonRetriableEnrichmentError(error instanceof Error ? error.message : String(error), { cause: error });
      throw error;
    }
    return documents.flatMap((document): CustomEmojiMedia[] => {
      if (!(document instanceof Api.Document)) return [];
      return [{
        customEmojiId: String(document.id),
        format: detectDocumentStickerFormat(document.mimeType),
        download: async () => {
          const media = new Api.MessageMediaDocument({ document });
          let result: Buffer | string | undefined;
          try {
            result = await client.downloadMedia(media, {});
          } catch (error) {
            if (isPermanentTelegramError(error))
              throw new NonRetriableEnrichmentError(error instanceof Error ? error.message : String(error), { cause: error });
            throw error;
          }
          if (!Buffer.isBuffer(result)) throw new Error(`Failed to download custom emoji ${document.id}`);
          return result;
        },
      }];
    });
  };

  const invokeCommandRpc = <T>(label: string, run: () => Promise<T>): Promise<T> =>
    retryTransient(run, {
      maxRetries: 2,
      baseDelayMs: 500,
      maxDelayMs: 3_000,
      shouldRetry: error => !isPermanentTelegramError(error) && isTransientError(error),
      onRetry: ({ error, attempt, maxRetries, delayMs }) => {
        log.withError(error).withFields({ label, attempt, maxRetries, delayMs })
          .warn('Transient Telegram bot command RPC error; retrying');
      },
    });

  const applyScopedCommands = async (
    label: string,
    scope: Api.TypeBotCommandScope,
    commands: Api.BotCommand[],
  ): Promise<void> => {
    if (commands.length === 0) {
      await invokeCommandRpc(label, () =>
        client.invoke(new Api.bots.ResetBotCommands({ scope, langCode: '' })));
      return;
    }
    await invokeCommandRpc(label, () =>
      client.invoke(new Api.bots.SetBotCommands({ scope, langCode: '', commands })));
  };

  const toInputUserFromList = (users: readonly Api.TypeUser[], targetUserId: string): Api.InputUser | undefined => {
    const found = users.find(
      (user): user is Api.User => user instanceof Api.User && String(user.id) === targetUserId,
    );
    if (!found) return undefined;
    return new Api.InputUser({
      userId: found.id,
      accessHash: found.accessHash ?? bigInt(0),
    });
  };

  const registerCommands = async (registration: PlatformCommandRegistration): Promise<void> => {
    const commands = registration.operatorCommands.map(
      cmd => new Api.BotCommand({ command: cmd.command, description: cmd.description }),
    );

    // Clear public scopes so non-operator members do not see restricted commands in `/`.
    await applyScopedCommands('reset:default', new Api.BotCommandScopeDefault(), []);
    await applyScopedCommands('reset:chats', new Api.BotCommandScopeChats(), []);
    await applyScopedCommands('reset:users', new Api.BotCommandScopeUsers(), []);

    // Expose operator commands to all group/supergroup administrators automatically.
    await applyScopedCommands('set:chat_admins', new Api.BotCommandScopeChatAdmins(), commands);

    // Expose operator commands to configured privileged UIDs in each configured chat so they
    // still get `/` autocomplete in groups where they are not Telegram administrators.
    let operatorScopes = 0;
    for (const [chatId, userIds] of registration.operatorUserIdsByChat) {
      if (userIds.size === 0) continue;
      let peer: Api.TypeInputPeer;
      try {
        peer = await invokeCommandRpc(`resolve:${chatId}`, () => resolveChatPeer(chatId));
      } catch (error) {
        if (isInaccessibleChatError(error)) {
          log.withError(error).withFields({ chatId }).warn('Skipping command registration for inaccessible chat');
          continue;
        }
        throw error;
      }

      if (peer instanceof Api.InputPeerChannel) {
        for (const targetUserId of userIds) {
          let inputUser: Api.InputUser | undefined;
          try {
            const participant = await invokeCommandRpc(`participant:${chatId}:${targetUserId}`, () =>
              client.invoke(new Api.channels.GetParticipant({
                channel: peer,
                participant: new Api.InputPeerUser({ userId: bigInt(targetUserId), accessHash: bigInt(0) }),
              })));
            inputUser = toInputUserFromList(participant.users, targetUserId);
          } catch (error) {
            if (isExpectedMentionLookupError(error)) {
              log.withError(error).withFields({ chatId, userId: targetUserId })
                .debug('Operator command scope skipped; user not resolved in channel');
              continue;
            }
            throw error;
          }
          if (!inputUser) continue;
          await applyScopedCommands(
            `set:peer_user:${chatId}:${targetUserId}`,
            new Api.BotCommandScopePeerUser({ peer, userId: inputUser }),
            commands,
          );
          operatorScopes++;
        }
      } else if (peer instanceof Api.InputPeerChat) {
        const fullChat = await invokeCommandRpc(`full_chat:${chatId}`, () =>
          client.invoke(new Api.messages.GetFullChat({ chatId: peer.chatId })));
        for (const targetUserId of userIds) {
          const inputUser = toInputUserFromList(fullChat.users, targetUserId);
          if (!inputUser) continue;
          await applyScopedCommands(
            `set:peer_user:${chatId}:${targetUserId}`,
            new Api.BotCommandScopePeerUser({ peer, userId: inputUser }),
            commands,
          );
          operatorScopes++;
        }
      } else if (peer instanceof Api.InputPeerUser && userIds.has(chatId)) {
        await applyScopedCommands(
          `set:peer:${chatId}`,
          new Api.BotCommandScopePeer({ peer }),
          commands,
        );
        operatorScopes++;
      }
    }

    log.withFields({
      commands: registration.operatorCommands.map(c => c.command),
      operatorScopes,
    }).log('Registered Telegram bot commands');
  };

  return {
    start,
    stop,
    sendMessage,
    sendAttachment,
    sendSticker,
    sendPackSticker,
    downloadPackSticker,
    fetchStickerPack,
    sendMediaGroup,
    sendTypingAction,
    setMessageReaction,
    getCustomEmojiInfo,
    registerCommands,
    raw: () => client,
    botUserId: () => userId,
    botInfo: () => info,
  };
};
