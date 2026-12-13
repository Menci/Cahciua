import bigInt from 'big-integer';
import { Api, type TelegramClient } from 'teleproto';
import { StickersetInvalidError } from 'teleproto/errors';

import type { Attachment, MessageEntity, ReplyQuote, TelegramMessage, TelegramMessageEdit } from './types';

export interface MetadataResolver {
  resolveMessageMetadata: <T extends TelegramMessage | TelegramMessageEdit>(msg: T) => Promise<T>;
}

const collectPendingCustomEmojiIds = (entities: MessageEntity[] | undefined): string[] =>
  (entities ?? [])
    .filter(e => e.type === 'custom_emoji' && e.customEmojiId && !e.customEmojiSetName)
    .map(e => e.customEmojiId!);

export const createMetadataResolver = (client: TelegramClient): MetadataResolver => {
  const stickerSetCache = new Map<string, Promise<string>>();
  const customEmojiSetCache = new Map<string, Promise<string>>();

  /**
   * Pack titles are display metadata. A set Telegram reports as invalid can never
   * become valid on retry, so it degrades to `'unknown'` instead of wedging the
   * chat; every other failure (network, flood wait, auth) stays retriable.
   */
  const fetchStickerSetTitle = async (inputSet: Api.TypeInputStickerSet): Promise<string> => {
    if (inputSet instanceof Api.InputStickerSetEmpty) return 'unknown';
    try {
      const set = await client.getStickerSet(inputSet);
      return set instanceof Api.messages.StickerSet ? set.set.title : 'unknown';
    } catch (error) {
      if (error instanceof StickersetInvalidError) return 'unknown';
      throw error;
    }
  };

  const resolveStickerSetTitle = (inputSet: Api.TypeInputStickerSet): Promise<string> => {
    if (inputSet instanceof Api.InputStickerSetEmpty) return Promise.resolve('unknown');
    if (!(inputSet instanceof Api.InputStickerSetID)) return fetchStickerSetTitle(inputSet);
    const key = `${inputSet.id}:${inputSet.accessHash}`;
    const cached = stickerSetCache.get(key);
    if (cached) return cached;
    const pending = fetchStickerSetTitle(inputSet).catch(error => {
      if (stickerSetCache.get(key) === pending) stickerSetCache.delete(key);
      throw error;
    });
    stickerSetCache.set(key, pending);
    return pending;
  };

  const primeCustomEmojiCache = (ids: Iterable<string>): void => {
    const missingIds = [...new Set(ids)].filter(id => !customEmojiSetCache.has(id));
    if (missingIds.length === 0) return;

    const batchDocuments = client
      .getCustomEmojiDocuments(missingIds.map(id => bigInt(id)))
      .then(documents => new Map(
        documents
          .filter((doc): doc is Api.Document => doc instanceof Api.Document)
          .map(doc => [String(doc.id), doc]),
      ));

    for (const id of missingIds) {
      const pending = batchDocuments
        .then(async docsById => {
          const document = docsById.get(id);
          if (!document) return 'unknown';
          const custom = document.attributes.find(
            (a): a is Api.DocumentAttributeCustomEmoji => a instanceof Api.DocumentAttributeCustomEmoji,
          );
          const sticker = document.attributes.find(
            (a): a is Api.DocumentAttributeSticker => a instanceof Api.DocumentAttributeSticker,
          );
          const inputSet = custom?.stickerset ?? sticker?.stickerset;
          return inputSet ? await resolveStickerSetTitle(inputSet) : 'unknown';
        })
        .catch(error => {
          if (customEmojiSetCache.get(id) === pending) customEmojiSetCache.delete(id);
          throw error;
        });
      customEmojiSetCache.set(id, pending);
    }
  };

  const resolveCustomEmojiSetTitle = (id: string): Promise<string> => {
    if (!customEmojiSetCache.has(id)) primeCustomEmojiCache([id]);
    return customEmojiSetCache.get(id)!;
  };

  const resolveAttachments = async (
    attachments: Attachment[] | undefined,
  ): Promise<Attachment[] | undefined> => {
    if (!attachments) return undefined;
    return await Promise.all(attachments.map(async att => {
      if (!att.stickerSetId || !att.stickerSetAccessHash || att.stickerSetName) return { ...att };
      const stickerSetName = await resolveStickerSetTitle(new Api.InputStickerSetID({
        id: bigInt(att.stickerSetId),
        accessHash: bigInt(att.stickerSetAccessHash),
      }));
      return { ...att, stickerSetName };
    }));
  };

  const resolveCustomEmojiEntities = async (
    entities: MessageEntity[] | undefined,
  ): Promise<MessageEntity[] | undefined> => {
    if (!entities) return undefined;
    return await Promise.all(entities.map(async entity => {
      if (entity.type !== 'custom_emoji' || !entity.customEmojiId || entity.customEmojiSetName)
        return { ...entity };
      const customEmojiSetName = await resolveCustomEmojiSetTitle(entity.customEmojiId);
      return { ...entity, customEmojiSetName };
    }));
  };

  const resolveQuote = async (quote: ReplyQuote | undefined): Promise<ReplyQuote | undefined> => {
    if (!quote) return undefined;
    const entities = await resolveCustomEmojiEntities(quote.entities);
    return {
      ...quote,
      ...(entities !== undefined ? { entities } : {}),
    };
  };

  const resolveMessageMetadata = async <T extends TelegramMessage | TelegramMessageEdit>(msg: T): Promise<T> => {
    const replyQuote = 'replyQuote' in msg ? msg.replyQuote : undefined;
    const externalReply = 'externalReply' in msg ? msg.externalReply : undefined;

    primeCustomEmojiCache([
      ...collectPendingCustomEmojiIds(msg.entities),
      ...collectPendingCustomEmojiIds(replyQuote?.entities),
      ...collectPendingCustomEmojiIds(externalReply?.quote?.entities),
    ]);

    const [attachments, entities, resolvedReplyQuote, resolvedExternalQuote] = await Promise.all([
      resolveAttachments(msg.attachments),
      resolveCustomEmojiEntities(msg.entities),
      resolveQuote(replyQuote),
      resolveQuote(externalReply?.quote),
    ]);

    const resolvedExternalReply = externalReply
      ? {
          ...externalReply,
          ...(resolvedExternalQuote !== undefined ? { quote: resolvedExternalQuote } : {}),
        }
      : undefined;

    return {
      ...msg,
      ...(attachments !== undefined ? { attachments } : {}),
      ...(entities !== undefined ? { entities } : {}),
      ...(resolvedReplyQuote !== undefined ? { replyQuote: resolvedReplyQuote } : {}),
      ...(resolvedExternalReply !== undefined ? { externalReply: resolvedExternalReply } : {}),
    };
  };

  return { resolveMessageMetadata };
};
