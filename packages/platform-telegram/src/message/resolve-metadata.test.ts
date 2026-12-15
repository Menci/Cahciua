import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { StickersetInvalidError } from 'teleproto/errors';
import { describe, expect, it, vi } from 'vitest';

import { createMetadataResolver } from './resolve-metadata';
import type { Attachment, TelegramMessage } from './types';

const TITLE = 'Pack';

const createDeferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const makeClient = (overrides: {
  getStickerSet?: (input: Api.TypeInputStickerSet) => Promise<unknown>;
  getCustomEmojiDocuments?: (ids: unknown[]) => Promise<Api.TypeDocument[]>;
} = {}) => ({
  getStickerSet: vi.fn(overrides.getStickerSet ?? (async () => reachable())),
  getCustomEmojiDocuments: vi.fn(overrides.getCustomEmojiDocuments ?? (async () => [])),
});

const stickerMessage = (messageId = 1): TelegramMessage => ({
  messageId,
  chatId: '-1001',
  date: 0,
  text: '',
  source: 'userbot',
  attachments: [{
    type: 'sticker',
    stickerSetId: '42',
    stickerSetAccessHash: '1',
  } satisfies Attachment],
});

const customEmojiMessage = (emojiId = '9001', messageId = 1): TelegramMessage => ({
  messageId,
  chatId: '-1001',
  date: 0,
  text: '😎',
  source: 'userbot',
  entities: [{
    type: 'custom_emoji',
    offset: 0,
    length: 2,
    customEmojiId: emojiId,
  }],
  replyQuote: {
    text: '😎',
    entities: [{
      type: 'custom_emoji',
      offset: 0,
      length: 2,
      customEmojiId: emojiId,
    }],
  },
  externalReply: {
    origin: { senderName: 'Chan' },
    quote: {
      text: '😎',
      entities: [{
        type: 'custom_emoji',
        offset: 0,
        length: 2,
        customEmojiId: emojiId,
      }],
    },
  },
});

const reachable = (title = TITLE) => new Api.messages.StickerSet({
  set: new Api.StickerSet({
    id: bigInt(42),
    accessHash: bigInt(1),
    title,
    shortName: 'pack',
    count: 1,
    hash: 0,
  }),
  packs: [],
  keywords: [],
  documents: [],
});

const customEmojiDocument = (emojiId: string, setId = 42, accessHash = 1) => new Api.Document({
  id: bigInt(emojiId),
  accessHash: bigInt(7),
  fileReference: Buffer.alloc(0),
  date: 0,
  mimeType: 'image/webp',
  size: bigInt(128),
  dcId: 1,
  attributes: [
    new Api.DocumentAttributeCustomEmoji({
      alt: '😎',
      stickerset: new Api.InputStickerSetID({ id: bigInt(setId), accessHash: bigInt(accessHash) }),
    }),
  ],
});

/** Build the error the way teleproto's RPC layer does, so `instanceof` matches. */
const stickerSetInvalid = () => new StickersetInvalidError({
  request: new Api.messages.GetStickerSet({
    stickerset: new Api.InputStickerSetID({ id: bigInt(42), accessHash: bigInt(1) }),
    hash: 0,
  }),
});

describe('ingress metadata resolution', () => {
  it('caches sticker pack titles across messages and leaves input objects immutable', async () => {
    const rpc = makeClient();
    const resolver = createMetadataResolver(rpc as never);

    const firstInput = stickerMessage(1);
    const secondInput = stickerMessage(2);

    const first = await resolver.resolveMessageMetadata(firstInput);
    const second = await resolver.resolveMessageMetadata(secondInput);

    expect(first.attachments![0]!.stickerSetName).toBe(TITLE);
    expect(first.attachments![0]!.stickerSetShortName).toBe('pack');
    expect(second.attachments![0]!.stickerSetName).toBe(TITLE);
    expect(second.attachments![0]!.stickerSetShortName).toBe('pack');
    expect(rpc.getStickerSet).toHaveBeenCalledTimes(1);

    expect(firstInput.attachments![0]!.stickerSetName).toBeUndefined();
    expect(firstInput.attachments![0]!.stickerSetShortName).toBeUndefined();
    expect(first.attachments).not.toBe(firstInput.attachments);
    expect(first.attachments![0]).not.toBe(firstInput.attachments![0]);
  });

  it('deduplicates concurrent in-flight lookups for both sticker sets and custom emojis', async () => {
    const stickerDeferred = createDeferred<Api.messages.StickerSet>();
    const emojiDeferred = createDeferred<Api.TypeDocument[]>();
    const rpc = makeClient({
      getStickerSet: () => stickerDeferred.promise,
      getCustomEmojiDocuments: () => emojiDeferred.promise,
    });
    const resolver = createMetadataResolver(rpc as never);

    const sticker1 = stickerMessage(1);
    const sticker2 = stickerMessage(2);
    const emoji1 = customEmojiMessage('9001', 3);
    const emoji2 = customEmojiMessage('9001', 4);

    const promises = Promise.all([
      resolver.resolveMessageMetadata(sticker1),
      resolver.resolveMessageMetadata(sticker2),
      resolver.resolveMessageMetadata(emoji1),
      resolver.resolveMessageMetadata(emoji2),
    ]);

    emojiDeferred.resolve([customEmojiDocument('9001', 42, 1)]);
    stickerDeferred.resolve(reachable('SharedPack'));

    const [resS1, resS2, resE1, resE2] = await promises;

    expect(rpc.getCustomEmojiDocuments).toHaveBeenCalledTimes(1);
    expect(rpc.getStickerSet).toHaveBeenCalledTimes(1);

    expect(resS1.attachments![0]!.stickerSetName).toBe('SharedPack');
    expect(resS2.attachments![0]!.stickerSetName).toBe('SharedPack');
    expect(resE1.entities![0]!.customEmojiSetName).toBe('SharedPack');
    expect(resE1.replyQuote!.entities![0]!.customEmojiSetName).toBe('SharedPack');
    expect(resE1.externalReply!.quote!.entities![0]!.customEmojiSetName).toBe('SharedPack');
    expect(resE2.entities![0]!.customEmojiSetName).toBe('SharedPack');

    expect(emoji1.entities![0]!.customEmojiSetName).toBeUndefined();
    expect(emoji1.replyQuote!.entities![0]!.customEmojiSetName).toBeUndefined();
    expect(emoji1.externalReply!.quote!.entities![0]!.customEmojiSetName).toBeUndefined();
    expect(resE1.entities).not.toBe(emoji1.entities);
    expect(resE1.replyQuote).not.toBe(emoji1.replyQuote);
    expect(resE1.externalReply).not.toBe(emoji1.externalReply);
  });

  it('degrades to unknown on StickersetInvalidError and caches the degraded result', async () => {
    const rpc = makeClient({
      getStickerSet: async () => { throw stickerSetInvalid(); },
    });
    const resolver = createMetadataResolver(rpc as never);

    const first = await resolver.resolveMessageMetadata(stickerMessage(1));
    const second = await resolver.resolveMessageMetadata(stickerMessage(2));

    expect(first.attachments![0]!.stickerSetName).toBe('unknown');
    expect(second.attachments![0]!.stickerSetName).toBe('unknown');
    expect(rpc.getStickerSet).toHaveBeenCalledTimes(1);
  });

  it('propagates transient sticker set errors and evicts the failed cache entry for retry', async () => {
    const failure = new Error('connection reset');
    const rpc = makeClient();
    rpc.getStickerSet
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce(reachable('RecoveredPack'));
    const resolver = createMetadataResolver(rpc as never);

    const input = stickerMessage();
    await expect(resolver.resolveMessageMetadata(input)).rejects.toBe(failure);
    expect(input.attachments![0]!.stickerSetName).toBeUndefined();

    const recovered = await resolver.resolveMessageMetadata(input);
    expect(recovered.attachments![0]!.stickerSetName).toBe('RecoveredPack');
    expect(rpc.getStickerSet).toHaveBeenCalledTimes(2);
  });

  it('propagates getCustomEmojiDocuments errors without stamping unknown and retries after cache eviction', async () => {
    const failure = new Error('FLOOD_WAIT_5');
    const rpc = makeClient();
    rpc.getCustomEmojiDocuments
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce([customEmojiDocument('9001', 42, 1)]);
    const resolver = createMetadataResolver(rpc as never);

    const input = customEmojiMessage('9001');
    await expect(resolver.resolveMessageMetadata(input)).rejects.toBe(failure);
    expect(input.entities![0]!.customEmojiSetName).toBeUndefined();

    const recovered = await resolver.resolveMessageMetadata(input);
    expect(recovered.entities![0]!.customEmojiSetName).toBe(TITLE);
    expect(rpc.getCustomEmojiDocuments).toHaveBeenCalledTimes(2);

    const cached = await resolver.resolveMessageMetadata(customEmojiMessage('9001', 2));
    expect(cached.entities![0]!.customEmojiSetName).toBe(TITLE);
    expect(rpc.getCustomEmojiDocuments).toHaveBeenCalledTimes(2);
  });

  it('degrades to unknown when a custom emoji document is missing from a successful response', async () => {
    const rpc = makeClient({
      getCustomEmojiDocuments: async () => [],
    });
    const resolver = createMetadataResolver(rpc as never);

    const input = customEmojiMessage('9999');
    const resolved = await resolver.resolveMessageMetadata(input);
    expect(resolved.entities![0]!.customEmojiSetName).toBe('unknown');
    expect(input.entities![0]!.customEmojiSetName).toBeUndefined();
  });

  it('aborts promptly on AbortSignal without poisoning co-waiters, leaking rejections, or issuing follow-up RPCs', async () => {
    // Pre-aborted signal issues zero RPCs.
    const idleRpc = makeClient();
    const idleResolver = createMetadataResolver(idleRpc as never);
    const preAborted = new AbortController();
    preAborted.abort(new Error('pre-aborted'));
    await expect(idleResolver.resolveMessageMetadata(stickerMessage(1), preAborted.signal))
      .rejects.toThrow('pre-aborted');
    await expect(idleResolver.resolveMessageMetadata(customEmojiMessage('9001', 2), preAborted.signal))
      .rejects.toThrow('pre-aborted');
    expect(idleRpc.getStickerSet).not.toHaveBeenCalled();
    expect(idleRpc.getCustomEmojiDocuments).not.toHaveBeenCalled();

    // Mid-flight sticker set abort unblocks immediately, silences late RPC disconnect rejection, and preserves retry.
    const stickerDeferred = createDeferred<Api.messages.StickerSet>();
    const stickerRpc = makeClient();
    stickerRpc.getStickerSet
      .mockImplementationOnce(() => stickerDeferred.promise)
      .mockResolvedValueOnce(reachable('AfterDisconnect'));
    const stickerResolver = createMetadataResolver(stickerRpc as never);

    const stickerAbort = new AbortController();
    const pendingSticker = stickerResolver.resolveMessageMetadata(stickerMessage(1), stickerAbort.signal);
    expect(stickerRpc.getStickerSet).toHaveBeenCalledTimes(1);
    stickerAbort.abort(new Error('shutdown'));
    await expect(pendingSticker).rejects.toThrow('shutdown');

    // Late rejection from orphaned teleproto RPC during disconnect must evict cache without unhandled rejection.
    stickerDeferred.reject(new Error('client destroyed'));
    await new Promise(resolve => setTimeout(resolve, 0));

    const recoveredSticker = await stickerResolver.resolveMessageMetadata(stickerMessage(2));
    expect(recoveredSticker.attachments![0]!.stickerSetName).toBe('AfterDisconnect');
    expect(stickerRpc.getStickerSet).toHaveBeenCalledTimes(2);

    // Aborting the sole custom-emoji waiter skips the follow-up getStickerSet RPC and evicts the cache entry.
    const emojiDeferred = createDeferred<Api.TypeDocument[]>();
    const emojiRpc = makeClient();
    emojiRpc.getCustomEmojiDocuments
      .mockImplementationOnce(() => emojiDeferred.promise)
      .mockResolvedValueOnce([customEmojiDocument('9001', 42, 1)]);
    const emojiResolver = createMetadataResolver(emojiRpc as never);

    const emojiAbort = new AbortController();
    const pendingEmoji = emojiResolver.resolveMessageMetadata(customEmojiMessage('9001', 1), emojiAbort.signal);
    expect(emojiRpc.getCustomEmojiDocuments).toHaveBeenCalledTimes(1);
    emojiAbort.abort(new Error('emoji cancelled'));
    await expect(pendingEmoji).rejects.toThrow('emoji cancelled');

    emojiDeferred.resolve([customEmojiDocument('9001', 42, 1)]);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(emojiRpc.getStickerSet).not.toHaveBeenCalled();

    const retriedEmoji = await emojiResolver.resolveMessageMetadata(customEmojiMessage('9001', 2));
    expect(retriedEmoji.entities![0]!.customEmojiSetName).toBe(TITLE);
    expect(emojiRpc.getCustomEmojiDocuments).toHaveBeenCalledTimes(2);
    expect(emojiRpc.getStickerSet).toHaveBeenCalledTimes(1);

    // Aborting one co-waiter does not poison another live caller sharing the same deduplicated lookup.
    const sharedEmojiDeferred = createDeferred<Api.TypeDocument[]>();
    const sharedStickerDeferred = createDeferred<Api.messages.StickerSet>();
    const sharedRpc = makeClient({
      getCustomEmojiDocuments: () => sharedEmojiDeferred.promise,
      getStickerSet: () => sharedStickerDeferred.promise,
    });
    const sharedResolver = createMetadataResolver(sharedRpc as never);

    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const waiter1 = sharedResolver.resolveMessageMetadata(customEmojiMessage('9002', 1), ac1.signal);
    const waiter2 = sharedResolver.resolveMessageMetadata(customEmojiMessage('9002', 2), ac2.signal);

    ac1.abort(new Error('waiter 1 cancelled'));
    await expect(waiter1).rejects.toThrow('waiter 1 cancelled');

    sharedEmojiDeferred.resolve([customEmojiDocument('9002', 99, 1)]);
    sharedStickerDeferred.resolve(reachable('LiveCoWaiterPack'));

    const res2 = await waiter2;
    expect(res2.entities![0]!.customEmojiSetName).toBe('LiveCoWaiterPack');
    expect(sharedRpc.getCustomEmojiDocuments).toHaveBeenCalledTimes(1);
    expect(sharedRpc.getStickerSet).toHaveBeenCalledTimes(1);
  });

  it('resolves custom_emoji pack names inside richContent immutably', async () => {
    const rpc = makeClient({
      getCustomEmojiDocuments: async () => [customEmojiDocument('9001', 42, 1)],
      getStickerSet: async () => reachable('RichPack'),
    });
    const resolver = createMetadataResolver(rpc as never);
    const input: TelegramMessage = {
      messageId: 10,
      chatId: '-1001',
      date: 0,
      text: '😎',
      source: 'userbot',
      richContent: [
        { type: 'bold', children: [{ type: 'custom_emoji', id: '9001', fallback: '😎' }] },
      ],
    };

    const resolved = await resolver.resolveMessageMetadata(input);
    expect(resolved.richContent).toEqual([
      { type: 'bold', children: [{ type: 'custom_emoji', id: '9001', pack: 'RichPack', packId: 'pack', fallback: '😎' }] },
    ]);
    expect(input.richContent).toEqual([
      { type: 'bold', children: [{ type: 'custom_emoji', id: '9001', fallback: '😎' }] },
    ]);
  });

  it('unifies custom emoji metadata resolution across message body and reactions in one batch call, populating pack and fallback', async () => {
    const rpc = makeClient({
      getCustomEmojiDocuments: async () => [
        customEmojiDocument('9001', 42, 1),
        new Api.Document({
          id: bigInt('9002'),
          accessHash: bigInt(8),
          fileReference: Buffer.alloc(0),
          date: 0,
          mimeType: 'image/webp',
          size: bigInt(64),
          dcId: 1,
          attributes: [
            new Api.DocumentAttributeCustomEmoji({
              alt: '🐱',
              stickerset: new Api.InputStickerSetID({ id: bigInt(42), accessHash: bigInt(1) }),
            }),
          ],
        }),
      ],
      getStickerSet: async () => reachable('CatPack'),
    });
    const resolver = createMetadataResolver(rpc as never);

    const msgWithInitialReactions: TelegramMessage = {
      messageId: 12,
      chatId: '-1001',
      date: 0,
      text: '😎',
      source: 'userbot',
      entities: [{ type: 'custom_emoji', offset: 0, length: 2, customEmojiId: '9001' }],
      initialReactions: [{
        reaction: { kind: 'custom_emoji', customEmoji: { id: '9002' } },
        actor: { id: 'u1', firstName: 'Alice', isBot: false },
      }],
    };

    const resolvedMsg = await resolver.resolveMessageMetadata(msgWithInitialReactions);
    expect(rpc.getCustomEmojiDocuments).toHaveBeenCalledTimes(1);
    expect(rpc.getStickerSet).toHaveBeenCalledTimes(1);
    expect(resolvedMsg.entities![0]!.customEmojiSetName).toBe('CatPack');
    expect(resolvedMsg.initialReactions).toEqual([{
      reaction: { kind: 'custom_emoji', customEmoji: { id: '9002', pack: 'CatPack', packId: 'pack', fallback: '🐱' } },
      actor: { id: 'u1', firstName: 'Alice', isBot: false },
    }]);

    const resolvedReactionUpdate = await resolver.resolveReactionMetadata({
      chatId: '-1001',
      messageId: 12,
      added: [{ reaction: { kind: 'custom_emoji', customEmoji: { id: '9002' } }, count: 1 }],
      removed: [],
    });
    expect(resolvedReactionUpdate.added).toEqual([{
      reaction: { kind: 'custom_emoji', customEmoji: { id: '9002', pack: 'CatPack', packId: 'pack', fallback: '🐱' } },
      count: 1,
    }]);
    expect(rpc.getCustomEmojiDocuments).toHaveBeenCalledTimes(1);
    expect(rpc.getStickerSet).toHaveBeenCalledTimes(1);
  });
});
