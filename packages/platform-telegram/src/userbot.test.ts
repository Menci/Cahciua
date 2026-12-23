import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { FileReferenceExpiredError } from 'teleproto/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TelegramReactionUpdate } from './message';
import { createUserbotClient } from './userbot';
import type { TypingEvent } from './userbot';

const clientMock = vi.hoisted(() => {
  const handlers: Array<{ callback: (ev: unknown) => void; builder: unknown }> = [];
  return {
    handlers,
    connect: vi.fn(async () => {}),
    destroy: vi.fn(async () => {}),
    isUserAuthorized: vi.fn(async () => true),
    getMe: vi.fn(async () => ({ id: bigInt(100), username: 'me' })),
    getDialogs: vi.fn(async () => []),
    getInputEntity: vi.fn(async () => new Api.InputPeerChannel({ channelId: bigInt(1), accessHash: bigInt(2) })),
    getEntity: vi.fn(),
    getMessages: vi.fn(),
    getRichMessage: vi.fn(),
    downloadMedia: vi.fn(),
    downloadProfilePhoto: vi.fn(),
    invoke: vi.fn<(req?: unknown) => Promise<unknown>>(async () => true),
    addEventHandler: vi.fn((callback: (ev: unknown) => void, builder: unknown) => {
      handlers.push({ callback, builder });
    }),
  };
});

vi.mock('teleproto/sessions', () => ({ StringSession: class {} }));
vi.mock('teleproto', async importOriginal => ({
  ...(await importOriginal<typeof import('teleproto')>()),
  TelegramClient: class {
    connect = clientMock.connect;
    destroy = clientMock.destroy;
    isUserAuthorized = clientMock.isUserAuthorized;
    getMe = clientMock.getMe;
    getDialogs = clientMock.getDialogs;
    getInputEntity = clientMock.getInputEntity;
    getEntity = clientMock.getEntity;
    getMessages = clientMock.getMessages;
    getRichMessage = clientMock.getRichMessage;
    downloadMedia = clientMock.downloadMedia;
    downloadProfilePhoto = clientMock.downloadProfilePhoto;
    invoke = clientMock.invoke;
    addEventHandler = clientMock.addEventHandler;
  },
}));

const logger = {
  withContext: vi.fn(),
  withFields: vi.fn(),
  withError: vi.fn(),
  log: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
  error: vi.fn(),
};

const emitRawUpdate = (update: Api.TypeUpdate): void => {
  for (const { callback, builder } of clientMock.handlers) {
    const types = (builder as { types?: Array<new (...args: never[]) => unknown> }).types;
    if (types?.some(T => update instanceof T))
      callback(update);
  }
};

describe('createUserbotClient', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clientMock.handlers.length = 0;
    logger.withContext.mockReturnValue(logger);
    logger.withFields.mockReturnValue(logger);
    logger.withError.mockReturnValue(logger);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('diffs UpdateMessageReactions into added/removed changes with entity resolution and forwards typing isBot', async () => {
    const userbot = createUserbotClient({ apiId: 1, apiHash: 'h', session: {} as never }, logger as never);
    const reactions: TelegramReactionUpdate[] = [];
    const typings: TypingEvent[] = [];
    userbot.onReactionUpdate(r => reactions.push(r));
    userbot.onTyping(t => typings.push(t));
    await userbot.start();

    const bobEntity = new Api.User({
      id: bigInt(42),
      accessHash: bigInt(999),
      firstName: 'Bob',
      username: 'bob',
      bot: false,
    });
    const minBotEntity = new Api.User({
      id: bigInt(77),
      min: true,
      firstName: 'HelperBot',
      bot: true,
    });

    const u1 = new Api.UpdateMessageReactions({
      peer: new Api.PeerChannel({ channelId: bigInt(1) }),
      msgId: 123,
      reactions: new Api.MessageReactions({
        results: [
          new Api.ReactionCount({ reaction: new Api.ReactionEmoji({ emoticon: '👍' }), count: 1 }),
          new Api.ReactionCount({ reaction: new Api.ReactionCustomEmoji({ documentId: bigInt(555) }), count: 2 }),
        ],
        recentReactions: [
          new Api.MessagePeerReaction({
            peerId: new Api.PeerUser({ userId: bigInt(42) }),
            date: 1000,
            reaction: new Api.ReactionEmoji({ emoticon: '👍' }),
          }),
        ],
      }),
    });
    (u1 as { _entities?: Map<string, unknown> })._entities = new Map([
      ['42', bobEntity],
      ['77', minBotEntity],
    ]);
    emitRawUpdate(u1);

    expect(reactions).toEqual([{
      chatId: '-1001',
      messageId: 123,
      added: [
        {
          reaction: { kind: 'emoji', emoji: '👍' },
          actor: expect.objectContaining({ id: '42', firstName: 'Bob', username: 'bob', isBot: false }),
        },
        {
          reaction: { kind: 'custom_emoji', customEmoji: { id: '555' } },
          count: 2,
        },
      ],
      removed: [],
    }]);

    // Both typing updates omit _entities to verify lookup via the user cache populated by u1 (including min: true bots).
    const tBob = new Api.UpdateChannelUserTyping({
      channelId: bigInt(1),
      fromId: new Api.PeerUser({ userId: bigInt(42) }),
      action: new Api.SendMessageTypingAction(),
    });
    const tBot = new Api.UpdateChannelUserTyping({
      channelId: bigInt(1),
      fromId: new Api.PeerUser({ userId: bigInt(77) }),
      action: new Api.SendMessageTypingAction(),
    });
    emitRawUpdate(tBob);
    emitRawUpdate(tBot);

    expect(typings).toEqual([
      { chatId: '-1001', userId: '42', isBot: false },
      { chatId: '-1001', userId: '77', isBot: true },
    ]);

    await userbot.stop();
  });

  it('maintains a throttled account.UpdateStatus(offline=false) heartbeat while typing polling is active and clears it when inactive or stopped', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const userbot = createUserbotClient({ apiId: 1, apiHash: 'h', session: {} as never }, logger as never);
    await userbot.start();

    const onlineStatusCalls = () =>
      clientMock.invoke.mock.calls.filter(([req]) => req instanceof Api.account.UpdateStatus && req.offline === false);

    userbot.setTypingPolling('-1001', true);
    expect(clientMock.getInputEntity).toHaveBeenCalledWith('-1001');
    expect(onlineStatusCalls()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(20_000);
    userbot.setTypingPolling('-1001', false);
    await vi.advanceTimersByTimeAsync(10_000);
    userbot.setTypingPolling('-1001', true);
    expect(onlineStatusCalls()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(20_000);
    expect(onlineStatusCalls()).toHaveLength(2);

    userbot.setTypingPolling('-1001', false);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(onlineStatusCalls()).toHaveLength(2);

    userbot.setTypingPolling('-1002', true);
    expect(onlineStatusCalls()).toHaveLength(3);
    await userbot.stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(onlineStatusCalls()).toHaveLength(3);
  });

  it('downloads cached historical user avatars and refreshes via GetUserPhotos using cached accessHash on FileReferenceExpiredError', async () => {
    const userbot = createUserbotClient({ apiId: 1, apiHash: 'h', session: {} as never }, logger as never);
    const stranger = new Api.User({
      id: bigInt(777),
      accessHash: bigInt(987654),
      firstName: 'Stranger',
      photo: new Api.UserProfilePhoto({ photoId: bigInt(5002), dcId: 2 }),
    });
    const staleOldPhoto = new Api.Photo({
      id: bigInt(5001),
      accessHash: bigInt(11),
      fileReference: Buffer.from('stale'),
      date: 1690000000,
      sizes: [],
      dcId: 2,
    });
    const freshOldPhoto = new Api.Photo({
      id: bigInt(5001),
      accessHash: bigInt(11),
      fileReference: Buffer.from('fresh'),
      date: 1690000000,
      sizes: [],
      dcId: 2,
    });

    userbot.cacheUserEntity(stranger);
    userbot.cacheUserPhoto('777', staleOldPhoto);

    // First call hits cached photo directly without invoking GetUserPhotos or getEntity.
    clientMock.downloadMedia.mockResolvedValueOnce(Buffer.from('cached-jpeg'));
    await expect(userbot.downloadUserProfilePhoto('777', { photoId: '5001' }))
      .resolves.toEqual(Buffer.from('cached-jpeg'));
    expect(clientMock.getEntity).not.toHaveBeenCalled();
    expect(clientMock.invoke).not.toHaveBeenCalled();

    // When cached fileReference expires, refreshes via photos.GetUserPhotos using cached user's accessHash (never calling getEntity).
    clientMock.downloadMedia
      .mockRejectedValueOnce(new FileReferenceExpiredError({} as never))
      .mockResolvedValueOnce(Buffer.from('refreshed-jpeg'));
    clientMock.invoke.mockResolvedValueOnce(new Api.photos.Photos({
      photos: [freshOldPhoto],
      users: [stranger],
    }));

    await expect(userbot.downloadUserProfilePhoto('777', { photoId: '5001' }))
      .resolves.toEqual(Buffer.from('refreshed-jpeg'));
    expect(clientMock.getEntity).not.toHaveBeenCalled();
    expect(clientMock.invoke).toHaveBeenCalledWith(expect.any(Api.photos.GetUserPhotos));
  });

  it('downloads rich-message embedded media by attachmentIndex and refreshes via getMessages + fetchRichMessage on expiry', async () => {
    const userbot = createUserbotClient({ apiId: 1, apiHash: 'h', session: {} as never }, logger as never);
    const makePhoto = (id: number, ref: string) => new Api.Photo({
      id: bigInt(id),
      accessHash: bigInt(id),
      fileReference: Buffer.from(ref),
      date: 1700000000,
      sizes: [new Api.PhotoSize({ type: 'y', w: 400, h: 300, size: 500 })],
      dcId: 2,
    });
    const staleP0 = makePhoto(10, 'stale-0');
    const staleP1 = makePhoto(20, 'stale-1');
    const freshP1 = makePhoto(20, 'fresh-1');

    const fullMsg = new Api.Message({
      id: 88,
      peerId: new Api.PeerChannel({ channelId: bigInt(1001) }),
      date: 1700000000,
      message: '',
    });
    fullMsg.richMessage = new Api.RichMessage({
      blocks: [
        new Api.PageBlockPhoto({ photoId: bigInt(10), caption: new Api.PageCaption({ text: new Api.TextEmpty(), credit: new Api.TextEmpty() }) }),
        new Api.PageBlockPhoto({ photoId: bigInt(20), caption: new Api.PageCaption({ text: new Api.TextPlain({ text: 'second' }), credit: new Api.TextEmpty() }) }),
      ],
      photos: [staleP0, staleP1],
      documents: [],
    });

    clientMock.getRichMessage.mockResolvedValueOnce(fullMsg);
    const fetched = await userbot.fetchRichMessageContent('-1001001', 88);
    expect(fetched?.attachments).toHaveLength(2);
    expect(fetched?.richContent).toEqual([
      { type: 'attachment', index: 0 },
      { type: 'text', text: '\n\n' },
      { type: 'attachment', index: 1, caption: [{ type: 'text', text: 'second' }] },
    ]);

    // Downloads index 1 directly from cached rich-message media handles without getMessages.
    clientMock.downloadMedia.mockResolvedValueOnce(Buffer.from('photo-1-bytes'));
    await expect(userbot.downloadMessageMedia('-1001001', 88, 1)).resolves.toEqual(Buffer.from('photo-1-bytes'));
    expect(clientMock.getMessages).not.toHaveBeenCalled();

    // Expired fileReference refetches message + fetchRichMessage() and retries cleanly.
    const refreshedMsg = new Api.Message({
      id: 88,
      peerId: new Api.PeerChannel({ channelId: bigInt(1001) }),
      date: 1700000000,
      message: '',
    });
    refreshedMsg.richMessage = new Api.RichMessage({ part: true, blocks: [], photos: [], documents: [] });
    refreshedMsg.fetchRichMessage = vi.fn(async () => {
      refreshedMsg.richMessage = new Api.RichMessage({
        part: false,
        blocks: fullMsg.richMessage!.blocks,
        photos: [staleP0, freshP1],
        documents: [],
      });
      return refreshedMsg;
    });
    clientMock.getMessages.mockResolvedValueOnce([refreshedMsg]);
    clientMock.downloadMedia
      .mockRejectedValueOnce(new FileReferenceExpiredError({} as never))
      .mockResolvedValueOnce(Buffer.from('refreshed-photo-1'));

    await expect(userbot.downloadMessageMedia('-1001001', 88, 1)).resolves.toEqual(Buffer.from('refreshed-photo-1'));
    expect(refreshedMsg.fetchRichMessage).toHaveBeenCalledTimes(1);
  });
});
