import { NonRetriableEnrichmentError } from '@cahciua/contracts';
import type {
  CustomEmojiMedia,
  RemoteStickerPackFetchResult,
  RemoteStickerPackItem,
  StickerMediaFormat,
  StickerOrAnimationAttachment,
} from '@cahciua/contracts';
import bigInt from 'big-integer';
import { Api, type TelegramClient } from 'teleproto';
import { CustomFile } from 'teleproto/client/uploads';
import { FileReferenceExpiredError, StickersetInvalidError } from 'teleproto/errors';

import type { BotSticker, SendOptions, SentMessage, StickerSendOptions } from './bot';
import { prepareTelegramCaptionHtml } from './html';
import { getLru, setLru } from './lru';
import { isPermanentTelegramError } from './telegram-errors';

const MAX_CACHED_STICKER_SETS = 128;
const MAX_CACHED_BOT_DOCUMENTS = 512;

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

export interface BotStickersDeps {
  readonly client: TelegramClient;
  readonly resolveChatPeer: (chatId: string) => Promise<Api.TypeInputPeer>;
  readonly warmMentionEntities: (chatId: string, peer: Api.TypeInputPeer, userIds: readonly string[]) => Promise<void>;
  readonly toSent: (message: Api.Message) => SentMessage;
  readonly namedBuffer: (buffer: Buffer, fileName: string) => Buffer;
}

export const createBotStickers = (deps: BotStickersDeps) => {
  const { client, resolveChatPeer, warmMentionEntities, toSent, namedBuffer } = deps;
  const stickerSetCache = new Map<string, Map<string, Api.Document>>();
  const botDocumentCache = new Map<string, Api.InputDocument>();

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

  const sendPackSticker = async (
    chatId: string,
    { packId, documentId }: { packId: string; documentId: string },
    opts?: SendOptions,
  ): Promise<SentMessage> => {
    const peer = await resolveChatPeer(chatId);
    const result = await withPackDocument(packId, documentId, async doc => toSent(await client.sendFile(peer, {
      file: new Api.InputMediaDocument({ id: toInputDocument(doc) }),
      replyTo: opts?.replyToMessageId,
    })));
    if (!result.found)
      throw new Error(`Sticker document ${documentId} not found in pack "${packId}"`, result.cause ? { cause: result.cause } : undefined);
    return result.value;
  };

  const sendUploadedSticker = async (
    chatId: string,
    sticker: { readonly buffer: Buffer; readonly width: number; readonly height: number },
    opts?: SendOptions,
  ): Promise<SentMessage> => {
    const peer = await resolveChatPeer(chatId);
    const sent = await client.sendFile(peer, {
      file: namedBuffer(sticker.buffer, 'sticker.webp'),
      attributes: [
        new Api.DocumentAttributeSticker({
          alt: '',
          stickerset: new Api.InputStickerSetEmpty(),
        }),
        new Api.DocumentAttributeImageSize({
          w: sticker.width,
          h: sticker.height,
        }),
      ],
      replyTo: opts?.replyToMessageId,
    });
    return toSent(sent);
  };

  const downloadPackSticker = async (
    packId: string,
    documentId: string,
    signal?: AbortSignal,
  ): Promise<Buffer | undefined> => {
    const result = await withPackDocument(packId, documentId, async doc => {
      const downloaded = await client.downloadMedia(
        new Api.MessageMediaDocument({ document: doc }),
        signal ? { signal } : {},
      );
      return Buffer.isBuffer(downloaded) ? downloaded : undefined;
    });
    return result.found ? result.value : undefined;
  };

  const fetchStickerPack = async (
    requestedPackId: string,
    knownHash?: number,
  ): Promise<RemoteStickerPackFetchResult> => {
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
        download: async signal => {
          const downloaded = await client.downloadMedia(
            new Api.MessageMediaDocument({ document: rawDoc }),
            signal ? { signal } : {},
          );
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
      ? async (signal?: AbortSignal) => {
        const downloaded = await client.downloadMedia(
          new Api.MessageMediaDocument({ document: thumbDoc }),
          signal ? { signal } : {},
        );
        return Buffer.isBuffer(downloaded)
          ? { buffer: downloaded, format: detectDocumentStickerFormat(thumbDoc.mimeType) }
          : undefined;
      }
      : (downloadableThumb && setInfo.thumbVersion !== undefined
          ? async (signal?: AbortSignal) => {
            const location = new Api.InputStickerSetThumb({
              stickerset: new Api.InputStickerSetID({ id: setInfo.id, accessHash: setInfo.accessHash }),
              thumbVersion: setInfo.thumbVersion!,
            });
            const downloaded = await client.downloadFile(location, {
              ...(setInfo.thumbDcId !== undefined ? { dcId: setInfo.thumbDcId } : {}),
              ...(signal ? { signal } : {}),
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
        download: async signal => {
          const media = new Api.MessageMediaDocument({ document });
          let result: Buffer | string | undefined;
          try {
            result = await client.downloadMedia(media, signal ? { signal } : {});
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

  return {
    sendSticker,
    sendPackSticker,
    sendUploadedSticker,
    downloadPackSticker,
    fetchStickerPack,
    getCustomEmojiInfo,
  };
};
