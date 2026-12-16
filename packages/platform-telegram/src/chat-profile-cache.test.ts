import bigInt from 'big-integer';
import { Api } from 'teleproto';
import {
  ChatAdminRequiredError,
  ChatIdInvalidError,
  FileReferenceExpiredError,
  FloodWaitError,
  MessageIdInvalidError,
  ServerError,
} from 'teleproto/errors';
import { describe, expect, it } from 'vitest';

import {
  chatProfilesEqual,
  createChatProfileCache,
  isChatProfileEmpty,
  withChatAvatar,
  withChatPinnedMessage,
  withChatTitle,
} from './chat-profile-cache';
import {
  getTelegramRetryAfterMs,
  isInaccessibleChatError,
  isPermanentTelegramError,
  isTransientTelegramError,
} from './telegram-errors';
import {
  extractChatProfileForTesting,
  fromTeleprotoPinnedUpdateForTesting,
  shouldCacheUserEntityForTesting,
  toInputUserForTesting,
} from './userbot';

describe('chat-profile-cache and teleproto chat profile helpers', () => {
  it('stores per-chat ChatProfile snapshots and computes pure title, avatar, and pin updates', () => {
    const cache = createChatProfileCache();
    expect(cache.get('-1001')).toBeUndefined();

    cache.seedIfAbsent('-1001', { title: 'Initial', avatarPhotoId: 'p1' });
    cache.seedIfAbsent('-1001', { title: 'Stale' });
    expect(cache.get('-1001')).toEqual({ title: 'Initial', avatarPhotoId: 'p1' });

    const renamed = withChatTitle(cache.get('-1001'), 'Renamed');
    expect(renamed).toEqual({ title: 'Renamed', avatarPhotoId: 'p1' });
    cache.set('-1001', renamed);

    const pinned = withChatPinnedMessage(cache.get('-1001'), {
      messageId: '42',
      sender: { id: 'u1', displayName: 'Alice', isBot: false },
      plainText: 'Rules',
      timestampSec: 100,
    });
    expect(pinned.pinnedMessage?.messageId).toBe('42');

    const clearedPhoto = withChatAvatar(pinned, undefined);
    expect(clearedPhoto.avatarPhotoId).toBeUndefined();

    const clearedPin = withChatPinnedMessage(clearedPhoto, undefined);
    expect(clearedPin).toEqual({ title: 'Renamed' });

    expect(chatProfilesEqual({ title: 'A' }, { title: 'A' })).toBe(true);
    expect(chatProfilesEqual({ title: 'A' }, { title: 'B' })).toBe(false);
    expect(isChatProfileEmpty({})).toBe(true);
    expect(isChatProfileEmpty({ title: 'A' })).toBe(false);
  });

  it('extracts title, avatarPhotoId, and pinnedMessageId from ChannelFull and ChatFull responses', () => {
    const channelFull = new Api.messages.ChatFull({
      fullChat: new Api.ChannelFull({
        id: bigInt(12345),
        about: 'desc',
        readInboxMaxId: 1,
        readOutboxMaxId: 1,
        unreadCount: 0,
        chatPhoto: new Api.Photo({
          id: bigInt('777888999'),
          accessHash: bigInt(1),
          fileReference: Buffer.alloc(0),
          date: 100,
          sizes: [],
          dcId: 2,
        }),
        notifySettings: new Api.PeerNotifySettings({}),
        botInfo: [],
        pts: 1,
        pinnedMsgId: 55,
      }),
      chats: [
        new Api.Channel({
          id: bigInt(12345),
          title: 'Supergroup',
          photo: new Api.ChatPhoto({ photoId: bigInt('777888999'), dcId: 2 }),
          date: 100,
        }),
      ],
      users: [],
    });
    expect(extractChatProfileForTesting(channelFull)).toEqual({
      title: 'Supergroup',
      avatarPhotoId: '777888999',
      pinnedMessageId: 55,
    });

    const basicChatFull = new Api.messages.ChatFull({
      fullChat: new Api.ChatFull({
        id: bigInt(999),
        about: '',
        participants: new Api.ChatParticipantsForbidden({ chatId: bigInt(999) }),
        notifySettings: new Api.PeerNotifySettings({}),
        chatPhoto: new Api.PhotoEmpty({ id: bigInt(0) }),
      }),
      chats: [
        new Api.Chat({
          id: bigInt(999),
          title: 'Basic Group',
          photo: new Api.ChatPhoto({ photoId: bigInt('333444'), dcId: 1 }),
          participantsCount: 3,
          date: 100,
          version: 1,
        }),
      ],
      users: [],
    });
    expect(extractChatProfileForTesting(basicChatFull)).toEqual({
      title: 'Basic Group',
      avatarPhotoId: '333444',
    });
  });

  it('converts UpdatePinnedChannelMessages and UpdatePinnedMessages updates', () => {
    expect(fromTeleprotoPinnedUpdateForTesting(new Api.UpdatePinnedChannelMessages({
      channelId: bigInt(12345),
      pinned: true,
      messages: [10, 20],
      pts: 1,
      ptsCount: 1,
    }))).toEqual({
      chatId: '-10012345',
      pinned: true,
      messageIds: [10, 20],
    });

    expect(fromTeleprotoPinnedUpdateForTesting(new Api.UpdatePinnedMessages({
      peer: new Api.PeerChat({ chatId: bigInt(777) }),
      pinned: false,
      messages: [42],
      pts: 2,
      ptsCount: 1,
    }))).toEqual({
      chatId: '-777',
      pinned: false,
      messageIds: [42],
    });
  });

  it('classifies typed teleproto inaccessible-chat errors via instanceof and skips min/hashless users in cacheUserEntity', () => {
    const req = new Api.channels.GetParticipants({
      channel: new Api.InputChannel({ channelId: bigInt(1), accessHash: bigInt(0) }),
      filter: new Api.ChannelParticipantsAdmins(),
      offset: 0,
      limit: 1,
      hash: bigInt(0),
    });
    expect(isInaccessibleChatError(new ChatAdminRequiredError({ request: req }))).toBe(true);
    expect(isInaccessibleChatError(new ChatIdInvalidError({ request: req }))).toBe(true);
    expect(isInaccessibleChatError(new Error('CHAT_ADMIN_REQUIRED'))).toBe(false);

    expect(isPermanentTelegramError(new MessageIdInvalidError({ request: req }))).toBe(true);
    expect(isPermanentTelegramError(new FileReferenceExpiredError({ request: req }))).toBe(false);
    expect(isTransientTelegramError(new FileReferenceExpiredError({ request: req }))).toBe(true);
    expect(isTransientTelegramError(new ServerError('INTERNAL', req, 500))).toBe(true);
    const flood = new FloodWaitError({ request: req, capture: 42 });
    expect(isTransientTelegramError(flood)).toBe(true);
    expect(getTelegramRetryAfterMs(flood)).toBe(42_000);

    const minUser = new Api.User({ id: bigInt(1), min: true, accessHash: bigInt(99) });
    const hashlessUser = new Api.User({ id: bigInt(2), min: false, self: false });
    const selfUser = new Api.User({ id: bigInt(3), min: false, self: true });
    const fullUser = new Api.User({ id: bigInt(4), min: false, accessHash: bigInt(123) });

    expect(shouldCacheUserEntityForTesting(minUser)).toBe(false);
    expect(shouldCacheUserEntityForTesting(hashlessUser)).toBe(false);
    expect(shouldCacheUserEntityForTesting(selfUser)).toBe(true);
    expect(shouldCacheUserEntityForTesting(fullUser)).toBe(true);

    expect(toInputUserForTesting(selfUser)).toBeInstanceOf(Api.InputUserSelf);
    expect(toInputUserForTesting(hashlessUser)).toBeUndefined();
    const inputFull = toInputUserForTesting(fullUser);
    expect(inputFull).toBeInstanceOf(Api.InputUser);
    expect((inputFull as Api.InputUser).accessHash.toString()).toBe('123');
  });
});
