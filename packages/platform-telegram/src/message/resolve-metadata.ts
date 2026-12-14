import bigInt from 'big-integer';
import { Api, type TelegramClient } from 'teleproto';
import { StickersetInvalidError } from 'teleproto/errors';

import type { Attachment, MessageEntity, ReplyQuote, TelegramMessage, TelegramMessageEdit } from './types';

export interface MetadataResolver {
  resolveMessageMetadata: <T extends TelegramMessage | TelegramMessageEdit>(
    msg: T,
    signal?: AbortSignal,
  ) => Promise<T>;
}

interface CustomEmojiEntry {
  readonly promise: Promise<string>;
  readonly state: { waiters: number; settled: boolean };
}

const raceWithAbort = <T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> => {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      error => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
};

const collectPendingCustomEmojiIds = (entities: MessageEntity[] | undefined): string[] =>
  (entities ?? [])
    .filter(e => e.type === 'custom_emoji' && e.customEmojiId && !e.customEmojiSetName)
    .map(e => e.customEmojiId!);

export const createMetadataResolver = (client: TelegramClient): MetadataResolver => {
  const stickerSetCache = new Map<string, Promise<string>>();
  const customEmojiSetCache = new Map<string, CustomEmojiEntry>();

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

  const resolveStickerSetTitle = (
    inputSet: Api.TypeInputStickerSet,
    signal?: AbortSignal,
  ): Promise<string> => {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (inputSet instanceof Api.InputStickerSetEmpty) return Promise.resolve('unknown');
    if (!(inputSet instanceof Api.InputStickerSetID))
      return raceWithAbort(fetchStickerSetTitle(inputSet), signal);
    const key = `${inputSet.id}:${inputSet.accessHash}`;
    const cached = stickerSetCache.get(key);
    if (cached) return raceWithAbort(cached, signal);
    const created = fetchStickerSetTitle(inputSet).catch(error => {
      if (stickerSetCache.get(key) === created) stickerSetCache.delete(key);
      throw error;
    });
    // Teleproto RPCs cannot be cancelled natively; silence late rejections from orphaned calls.
    void created.catch(() => undefined);
    stickerSetCache.set(key, created);
    return raceWithAbort(created, signal);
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
    void batchDocuments.catch(() => undefined);

    for (const id of missingIds) {
      const state = { waiters: 0, settled: false };
      const promise = batchDocuments
        .then(async docsById => {
          // Avoid issuing a follow-up getStickerSet RPC when all callers already aborted.
          if (state.waiters === 0)
            throw new DOMException('Aborted', 'AbortError');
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
        .then(
          title => {
            state.settled = true;
            return title;
          },
          error => {
            if (customEmojiSetCache.get(id)?.promise === promise) customEmojiSetCache.delete(id);
            throw error;
          },
        );
      void promise.catch(() => undefined);
      customEmojiSetCache.set(id, { promise, state });
    }
  };

  const resolveCustomEmojiSetTitle = (id: string, signal?: AbortSignal): Promise<string> => {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (!customEmojiSetCache.has(id)) primeCustomEmojiCache([id]);
    const entry = customEmojiSetCache.get(id)!;
    entry.state.waiters++;

    if (!signal) {
      return entry.promise.finally(() => {
        entry.state.waiters--;
      });
    }

    return new Promise<string>((resolve, reject) => {
      let settled = false;
      const detach = (): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        entry.state.waiters--;
      };
      const onAbort = (): void => {
        detach();
        if (entry.state.waiters === 0 && !entry.state.settled && customEmojiSetCache.get(id) === entry)
          customEmojiSetCache.delete(id);
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      entry.promise.then(
        value => {
          if (settled) return;
          detach();
          resolve(value);
        },
        error => {
          if (settled) return;
          detach();
          reject(error);
        },
      );
    });
  };

  const resolveAttachments = async (
    attachments: Attachment[] | undefined,
    signal?: AbortSignal,
  ): Promise<Attachment[] | undefined> => {
    if (!attachments) return undefined;
    signal?.throwIfAborted();
    return await Promise.all(attachments.map(async att => {
      if (!att.stickerSetId || !att.stickerSetAccessHash || att.stickerSetName) return { ...att };
      const stickerSetName = await resolveStickerSetTitle(new Api.InputStickerSetID({
        id: bigInt(att.stickerSetId),
        accessHash: bigInt(att.stickerSetAccessHash),
      }), signal);
      return { ...att, stickerSetName };
    }));
  };

  const resolveCustomEmojiEntities = async (
    entities: MessageEntity[] | undefined,
    signal?: AbortSignal,
  ): Promise<MessageEntity[] | undefined> => {
    if (!entities) return undefined;
    signal?.throwIfAborted();
    return await Promise.all(entities.map(async entity => {
      if (entity.type !== 'custom_emoji' || !entity.customEmojiId || entity.customEmojiSetName)
        return { ...entity };
      const customEmojiSetName = await resolveCustomEmojiSetTitle(entity.customEmojiId, signal);
      return { ...entity, customEmojiSetName };
    }));
  };

  const resolveQuote = async (
    quote: ReplyQuote | undefined,
    signal?: AbortSignal,
  ): Promise<ReplyQuote | undefined> => {
    if (!quote) return undefined;
    const entities = await resolveCustomEmojiEntities(quote.entities, signal);
    return {
      ...quote,
      ...(entities !== undefined ? { entities } : {}),
    };
  };

  const resolveMessageMetadata = async <T extends TelegramMessage | TelegramMessageEdit>(
    msg: T,
    signal?: AbortSignal,
  ): Promise<T> => {
    signal?.throwIfAborted();
    const replyQuote = 'replyQuote' in msg ? msg.replyQuote : undefined;
    const externalReply = 'externalReply' in msg ? msg.externalReply : undefined;

    primeCustomEmojiCache([
      ...collectPendingCustomEmojiIds(msg.entities),
      ...collectPendingCustomEmojiIds(replyQuote?.entities),
      ...collectPendingCustomEmojiIds(externalReply?.quote?.entities),
    ]);

    const [attachments, entities, resolvedReplyQuote, resolvedExternalQuote] = await Promise.all([
      resolveAttachments(msg.attachments, signal),
      resolveCustomEmojiEntities(msg.entities, signal),
      resolveQuote(replyQuote, signal),
      resolveQuote(externalReply?.quote, signal),
    ]);
    signal?.throwIfAborted();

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
