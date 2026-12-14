import { mapRichText, walkRichText } from '@cahciua/contracts';
import type { RichTextNode } from '@cahciua/contracts';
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

interface ResolvedStickerSet {
  readonly title: string;
  readonly shortName?: string;
}

const UNKNOWN_STICKER_SET: ResolvedStickerSet = { title: 'unknown' };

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

const collectPendingRichContentEmojiIds = (nodes: readonly RichTextNode[] | undefined): string[] => {
  if (!nodes) return [];
  const ids: string[] = [];
  walkRichText(nodes, node => {
    if (node.type === 'custom_emoji' && !node.pack) ids.push(node.id);
  });
  return ids;
};

export const createMetadataResolver = (client: TelegramClient): MetadataResolver => {
  const stickerSetCache = new Map<string, Promise<ResolvedStickerSet>>();
  const customEmojiSetCache = new Map<string, CustomEmojiEntry>();

  /**
   * A sticker set Telegram reports as invalid can never become valid on retry,
   * so it degrades to `UNKNOWN_STICKER_SET` to avoid wedging the chat; every
   * other failure (network, flood wait, auth) stays retriable.
   */
  const fetchStickerSetInfo = async (inputSet: Api.TypeInputStickerSet): Promise<ResolvedStickerSet> => {
    if (inputSet instanceof Api.InputStickerSetEmpty) return UNKNOWN_STICKER_SET;
    try {
      const set = await client.getStickerSet(inputSet);
      if (!(set instanceof Api.messages.StickerSet)) return UNKNOWN_STICKER_SET;
      const { title, shortName } = set.set;
      return {
        title,
        ...(shortName ? { shortName } : {}),
      };
    } catch (error) {
      if (error instanceof StickersetInvalidError) return UNKNOWN_STICKER_SET;
      throw error;
    }
  };

  const resolveStickerSetInfo = (
    inputSet: Api.TypeInputStickerSet,
    signal?: AbortSignal,
  ): Promise<ResolvedStickerSet> => {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (inputSet instanceof Api.InputStickerSetEmpty) return Promise.resolve(UNKNOWN_STICKER_SET);
    const key = inputSet instanceof Api.InputStickerSetID
      ? `id:${inputSet.id}:${inputSet.accessHash}`
      : inputSet instanceof Api.InputStickerSetShortName
        ? `short:${inputSet.shortName}`
        : undefined;
    if (!key)
      return raceWithAbort(fetchStickerSetInfo(inputSet), signal);
    const cached = stickerSetCache.get(key);
    if (cached) return raceWithAbort(cached, signal);
    const created = fetchStickerSetInfo(inputSet).catch(error => {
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
          return inputSet ? (await resolveStickerSetInfo(inputSet)).title : 'unknown';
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
      if (att.stickerSetName) return { ...att };
      let inputSet: Api.TypeInputStickerSet | undefined;
      if (att.stickerSetId && att.stickerSetAccessHash) {
        inputSet = new Api.InputStickerSetID({
          id: bigInt(att.stickerSetId),
          accessHash: bigInt(att.stickerSetAccessHash),
        });
      } else if (att.stickerSetShortName) {
        inputSet = new Api.InputStickerSetShortName({ shortName: att.stickerSetShortName });
      }
      if (!inputSet) return { ...att };
      const info = await resolveStickerSetInfo(inputSet, signal);
      const next: Attachment = { ...att, stickerSetName: info.title };
      if (info.shortName) next.stickerSetShortName = info.shortName;
      else delete next.stickerSetShortName;
      return next;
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

  const resolveRichContentCustomEmojis = async (
    nodes: readonly RichTextNode[] | undefined,
    signal?: AbortSignal,
  ): Promise<RichTextNode[] | undefined> => {
    if (!nodes) return undefined;
    const pendingIds = [...new Set(collectPendingRichContentEmojiIds(nodes))];
    const packs = pendingIds.length > 0
      ? new Map<string, string>(await Promise.all(
        pendingIds.map(async id => [id, await resolveCustomEmojiSetTitle(id, signal)] as const),
      ))
      : undefined;
    return mapRichText(nodes, node => {
      if (node.type !== 'custom_emoji' || node.pack) return node;
      const pack = packs?.get(node.id);
      return pack ? { ...node, pack } : node;
    });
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
      ...collectPendingRichContentEmojiIds(msg.richContent),
      ...collectPendingCustomEmojiIds(replyQuote?.entities),
      ...collectPendingCustomEmojiIds(externalReply?.quote?.entities),
    ]);

    const [attachments, entities, richContent, resolvedReplyQuote, resolvedExternalQuote] = await Promise.all([
      resolveAttachments(msg.attachments, signal),
      resolveCustomEmojiEntities(msg.entities, signal),
      resolveRichContentCustomEmojis(msg.richContent, signal),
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
      ...(richContent !== undefined ? { richContent } : {}),
      ...(resolvedReplyQuote !== undefined ? { replyQuote: resolvedReplyQuote } : {}),
      ...(resolvedExternalReply !== undefined ? { externalReply: resolvedExternalReply } : {}),
    };
  };

  return { resolveMessageMetadata };
};
