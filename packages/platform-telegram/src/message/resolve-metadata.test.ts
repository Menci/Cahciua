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
    expect(second.attachments![0]!.stickerSetName).toBe(TITLE);
    expect(rpc.getStickerSet).toHaveBeenCalledTimes(1);

    expect(firstInput.attachments![0]!.stickerSetName).toBeUndefined();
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
});
