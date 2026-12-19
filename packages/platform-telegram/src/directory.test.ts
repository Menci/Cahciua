import bigInt from 'big-integer';
import { Api } from 'teleproto';
import {
  ChatAdminRequiredError,
  UsernameNotOccupiedError,
  UserNotParticipantError,
} from 'teleproto/errors';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { BotClient } from './bot';
import {
  createTelegramDirectory,
  extractAdditionalUsernames,
  extractBotPermissions,
  extractUserPresence,
} from './directory';
import type { UserbotClient } from './userbot';

const logger = {
  withContext: vi.fn(),
  withFields: vi.fn(),
  withError: vi.fn(),
  log: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
  error: vi.fn(),
};

describe('Telegram directory pure helpers', () => {
  it('maps Telegram UserStatus variants and omits presence for bots', () => {
    expect(extractUserPresence(new Api.UserStatusOnline({ expires: 2000 }), false)).toEqual({
      state: 'online',
      expiresAtSec: 2000,
    });
    expect(extractUserPresence(new Api.UserStatusOffline({ wasOnline: 1700000000 }), false)).toEqual({
      state: 'offline',
      wasOnlineSec: 1700000000,
    });
    expect(extractUserPresence(new Api.UserStatusRecently({ byMe: true }), false)).toEqual({
      state: 'recently',
      hiddenByViewer: true,
    });
    expect(extractUserPresence(new Api.UserStatusLastWeek({}), false)).toEqual({ state: 'within_week' });
    expect(extractUserPresence(new Api.UserStatusLastMonth({}), false)).toEqual({ state: 'within_month' });
    expect(extractUserPresence(new Api.UserStatusEmpty(), false)).toEqual({ state: 'hidden' });
    expect(extractUserPresence(undefined, true)).toBeUndefined();
  });

  it('extracts active collectible usernames excluding the primary username', () => {
    expect(extractAdditionalUsernames([
      new Api.Username({ username: 'alice', active: true }),
      new Api.Username({ username: 'alice_alt', active: true }),
      new Api.Username({ username: 'alice_off', active: false }),
    ], 'Alice')).toEqual(['alice_alt']);
    expect(extractAdditionalUsernames([], 'alice')).toBeUndefined();
  });

  it('maps bot participant types to granular ChatBotPermissions', () => {
    expect(extractBotPermissions(new Api.ChannelParticipantCreator({
      userId: bigInt(1),
      adminRights: new Api.ChatAdminRights({}),
      rank: 'Owner',
    }))).toEqual({
      status: 'creator',
      isAdmin: true,
      tag: 'Owner',
      canDeleteMessages: true,
      canBanUsers: true,
      canPinMessages: true,
      canInviteUsers: true,
      canChangeInfo: true,
      canManageTopics: true,
    });

    expect(extractBotPermissions(new Api.ChannelParticipantAdmin({
      userId: bigInt(2),
      promotedBy: bigInt(1),
      date: 100,
      adminRights: new Api.ChatAdminRights({ deleteMessages: true, banUsers: true, pinMessages: false }),
      rank: 'Mod',
    }))).toEqual({
      status: 'admin',
      isAdmin: true,
      tag: 'Mod',
      canDeleteMessages: true,
      canBanUsers: true,
      canPinMessages: false,
      canInviteUsers: false,
      canChangeInfo: false,
      canManageTopics: false,
    });

    expect(extractBotPermissions(new Api.ChannelParticipant({ userId: bigInt(3), date: 100 }))).toEqual({
      status: 'member',
      isAdmin: false,
      canDeleteMessages: false,
      canBanUsers: false,
      canPinMessages: false,
      canInviteUsers: false,
      canChangeInfo: false,
      canManageTopics: false,
    });

    expect(extractBotPermissions(undefined).status).toBe('unknown');
  });
});

describe('createTelegramDirectory', () => {
  const userbotRaw = {
    getInputEntity: vi.fn(),
    getEntity: vi.fn(),
    getMessages: vi.fn(),
    invoke: vi.fn(),
  };
  const botRaw = {
    invoke: vi.fn(),
  };
  const cachedUsers = new Map<string, Api.User>();
  const cachedPhotos: Array<{ userId: string; photoId: string }> = [];
  const cachedChatPhotos: string[] = [];

  const userbot = {
    raw: () => userbotRaw,
    cacheUserEntity: vi.fn((u: unknown) => {
      if (u instanceof Api.User) cachedUsers.set(String(u.id), u);
    }),
    getCachedUser: vi.fn((id: string) => cachedUsers.get(id)),
    cacheUserPhoto: vi.fn((userId: string, photo: Api.Photo) => {
      cachedPhotos.push({ userId, photoId: String(photo.id) });
    }),
    cacheChatPhoto: vi.fn((photo: Api.Photo) => {
      cachedChatPhotos.push(String(photo.id));
    }),
  } as unknown as UserbotClient;

  const bot = {
    raw: () => botRaw,
    resolveChatPeer: vi.fn(),
    botUserId: () => '999',
  } as unknown as BotClient;

  beforeEach(() => {
    vi.clearAllMocks();
    cachedUsers.clear();
    cachedPhotos.length = 0;
    cachedChatPhotos.length = 0;
    logger.withContext.mockReturnValue(logger);
    logger.withFields.mockReturnValue(logger);
    logger.withError.mockReturnValue(logger);
  });

  it('lists supergroup members with presence, tags, pagination, and caches user entities', async () => {
    const channelPeer = new Api.InputPeerChannel({ channelId: bigInt(100), accessHash: bigInt(7) });
    userbotRaw.getInputEntity.mockResolvedValueOnce(channelPeer);
    const alice = new Api.User({
      id: bigInt(42),
      accessHash: bigInt(555),
      firstName: 'Alice',
      lastName: 'Chen',
      username: 'alice',
      premium: true,
      status: new Api.UserStatusOffline({ wasOnline: 1700001000 }),
      photo: new Api.UserProfilePhoto({ photoId: bigInt(888), dcId: 2 }),
    });
    userbotRaw.invoke.mockResolvedValueOnce(new Api.channels.ChannelParticipants({
      count: 10,
      participants: [
        new Api.ChannelParticipantAdmin({
          userId: bigInt(42),
          promotedBy: bigInt(1),
          date: 1690000000,
          adminRights: new Api.ChatAdminRights({ deleteMessages: true }),
          rank: 'Admin',
        }),
      ],
      chats: [],
      users: [alice],
    }));

    const directory = createTelegramDirectory({
      userbot,
      bot,
      contactNames: new Map([['42', 'Alicia']]),
      logger: logger as never,
    });
    const res = await directory.listChatMembers('-100100', { filter: 'admins', limit: 1, offset: 0 });

    expect(res).toEqual({
      totalCount: 10,
      hasMore: true,
      nextOffset: 1,
      members: [{
        userId: '42',
        firstName: 'Alice',
        lastName: 'Chen',
        contactName: 'Alicia',
        username: 'alice',
        role: 'admin',
        tag: 'Admin',
        isBot: false,
        isPremium: true,
        joinedAtSec: 1690000000,
        avatarPhotoId: '888',
        lastSeen: { state: 'offline', wasOnlineSec: 1700001000 },
      }],
    });
    expect(cachedUsers.get('42')).toBe(alice);
  });

  it('surfaces a clear error when supergroup participants are restricted', async () => {
    userbotRaw.getInputEntity.mockResolvedValueOnce(new Api.InputPeerChannel({ channelId: bigInt(100), accessHash: bigInt(7) }));
    userbotRaw.invoke.mockRejectedValueOnce(new ChatAdminRequiredError({} as never));

    const directory = createTelegramDirectory({ userbot, bot, logger: logger as never });
    await expect(directory.listChatMembers('-100100')).rejects.toThrow(/Member list is hidden or restricted/);
  });

  it('resolves any Telegram user by @username with bio, birthday, presence, historical avatars, and non-member chat status', async () => {
    const stranger = new Api.User({
      id: bigInt(777),
      accessHash: bigInt(12345),
      firstName: 'Linus',
      username: 'linus',
      usernames: [new Api.Username({ username: 'linus_alt', active: true })],
      verified: true,
      status: new Api.UserStatusOnline({ expires: 1700005000 }),
      photo: new Api.UserProfilePhoto({ photoId: bigInt(5001), dcId: 2 }),
    });
    const currentPhoto = new Api.Photo({
      id: bigInt(5001),
      accessHash: bigInt(11),
      fileReference: Buffer.from('a'),
      date: 1700000200,
      sizes: [],
      dcId: 2,
    });
    const oldPhoto = new Api.Photo({
      id: bigInt(5000),
      accessHash: bigInt(10),
      fileReference: Buffer.from('b'),
      date: 1680000000,
      sizes: [],
      videoSizes: [new Api.VideoSize({ type: 'u', w: 640, h: 640, size: 1000 })],
      dcId: 2,
    });

    userbotRaw.getInputEntity.mockResolvedValue(new Api.InputPeerChannel({ channelId: bigInt(100), accessHash: bigInt(7) }));
    userbotRaw.invoke.mockImplementation(async (req: unknown) => {
      if (req instanceof Api.contacts.ResolveUsername) {
        return new Api.contacts.ResolvedPeer({
          peer: new Api.PeerUser({ userId: bigInt(777) }),
          chats: [],
          users: [stranger],
        });
      }
      if (req instanceof Api.users.GetFullUser) {
        return new Api.users.UserFull({
          fullUser: new Api.UserFull({
            id: bigInt(777),
            about: 'Kernel hacker',
            settings: new Api.PeerSettings({}),
            notifySettings: new Api.PeerNotifySettings({}),
            commonChatsCount: 2,
            birthday: new Api.Birthday({ day: 28, month: 12, year: 1969 }),
            profilePhoto: currentPhoto,
          }),
          chats: [],
          users: [stranger],
        });
      }
      if (req instanceof Api.photos.GetUserPhotos) {
        return new Api.photos.PhotosSlice({
          count: 5,
          photos: [currentPhoto, oldPhoto],
          users: [stranger],
        });
      }
      if (req instanceof Api.channels.GetParticipant)
        throw new UserNotParticipantError({} as never);
      throw new Error(`Unexpected request: ${String(req)}`);
    });

    const directory = createTelegramDirectory({ userbot, bot, logger: logger as never });
    const profile = await directory.getUserProfile('-100100', { username: '@linus' }, { maxPhotos: 5 });

    expect(profile).toEqual({
      userId: '777',
      firstName: 'Linus',
      username: 'linus',
      additionalUsernames: ['linus_alt'],
      isBot: false,
      isVerified: true,
      about: 'Kernel hacker',
      birthday: { day: 28, month: 12, year: 1969 },
      commonChatsCount: 2,
      lastSeen: { state: 'online', expiresAtSec: 1700005000 },
      currentAvatarPhotoId: '5001',
      totalPhotosCount: 5,
      photos: [
        { photoId: '5001', dateSec: 1700000200 },
        { photoId: '5000', dateSec: 1680000000, isVideo: true },
      ],
      currentChatMembership: { inChat: false },
    });
    expect(cachedPhotos).toEqual([
      { userId: '777', photoId: '5001' },
      { userId: '777', photoId: '5001' },
      { userId: '777', photoId: '5000' },
    ]);
  });

  it('returns null for unoccupied usernames and rejects channel usernames', async () => {
    const directory = createTelegramDirectory({ userbot, bot, logger: logger as never });
    userbotRaw.invoke.mockRejectedValueOnce(new UsernameNotOccupiedError({} as never));
    await expect(directory.getUserProfile('-100100', { username: 'nobody_here' })).resolves.toBeNull();

    userbotRaw.invoke.mockResolvedValueOnce(new Api.contacts.ResolvedPeer({
      peer: new Api.PeerChannel({ channelId: bigInt(123) }),
      chats: [],
      users: [],
    }));
    await expect(directory.getUserProfile('-100100', { username: 'some_channel' }))
      .rejects.toThrow(/belongs to a Telegram channel or group, not a user/);
  });

  it('returns supergroup chat info with pinned messages and bot permissions from bot client', async () => {
    const userbotPeer = new Api.InputPeerChannel({ channelId: bigInt(100), accessHash: bigInt(7) });
    const botPeer = new Api.InputPeerChannel({ channelId: bigInt(100), accessHash: bigInt(9) });
    userbotRaw.getInputEntity.mockResolvedValueOnce(userbotPeer);
    (bot.resolveChatPeer as ReturnType<typeof vi.fn>).mockResolvedValueOnce(botPeer);

    const chatPhoto = new Api.Photo({
      id: bigInt(3001),
      accessHash: bigInt(22),
      fileReference: Buffer.from('c'),
      date: 1700000000,
      sizes: [],
      dcId: 2,
    });
    const channelEntity = new Api.Channel({
      id: bigInt(100),
      accessHash: bigInt(7),
      title: 'Dev Group',
      username: 'devgroup',
      megagroup: true,
      forum: true,
      photo: new Api.ChatPhoto({ photoId: bigInt(3001), dcId: 2 }),
      date: 1600000000,
    });
    userbotRaw.invoke.mockResolvedValueOnce(new Api.messages.ChatFull({
      fullChat: new Api.ChannelFull({
        id: bigInt(100),
        about: 'Builders lounge',
        participantsCount: 120,
        onlineCount: 15,
        adminsCount: 4,
        slowmodeSeconds: 10,
        readInboxMaxId: 1,
        readOutboxMaxId: 1,
        unreadCount: 0,
        chatPhoto,
        notifySettings: new Api.PeerNotifySettings({}),
        botInfo: [],
        stickerset: new Api.StickerSet({
          id: bigInt(5),
          accessHash: bigInt(6),
          title: 'Group Pack',
          shortName: 'dev_pack',
          count: 10,
          hash: 1,
        }),
        pts: 1,
      }),
      chats: [channelEntity],
      users: [],
    }));

    const pinSender = new Api.User({ id: bigInt(10), accessHash: bigInt(1), firstName: 'Mod', username: 'moduser' });
    const pinMsg = new Api.Message({
      id: 42,
      date: 1700000100,
      peerId: new Api.PeerChannel({ channelId: bigInt(100) }),
      message: 'Pin #1: read rules',
    });
    Object.defineProperty(pinMsg, 'sender', { value: pinSender, configurable: true });
    userbotRaw.getMessages.mockResolvedValueOnce([pinMsg]);

    botRaw.invoke.mockResolvedValueOnce(new Api.channels.ChannelParticipant({
      participant: new Api.ChannelParticipantAdmin({
        userId: bigInt(999),
        promotedBy: bigInt(10),
        date: 1690000000,
        adminRights: new Api.ChatAdminRights({ deleteMessages: true, banUsers: true }),
        rank: 'Bot',
      }),
      chats: [],
      users: [],
    }));

    const directory = createTelegramDirectory({ userbot, bot, logger: logger as never });
    const info = await directory.getChatInfo('-100100', { maxPinned: 5 });

    expect(info).toEqual({
      chatId: '-100100',
      kind: 'supergroup',
      title: 'Dev Group',
      username: 'devgroup',
      about: 'Builders lounge',
      memberCount: 120,
      onlineCount: 15,
      adminsCount: 4,
      slowmodeSeconds: 10,
      isForum: true,
      avatarPhotoId: '3001',
      groupStickerPackId: 'dev_pack',
      pinnedMessages: [{
        messageId: '42',
        dateSec: 1700000100,
        senderId: '10',
        senderName: 'Mod',
        senderUsername: 'moduser',
        text: 'Pin #1: read rules',
      }],
      botPermissions: {
        status: 'admin',
        isAdmin: true,
        tag: 'Bot',
        canDeleteMessages: true,
        canBanUsers: true,
        canPinMessages: false,
        canInviteUsers: false,
        canChangeInfo: false,
        canManageTopics: false,
      },
    });
    expect(cachedChatPhotos).toEqual(['3001']);
  });
});
