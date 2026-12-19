import type {
  ChatBotPermissions,
  ChatInfoDetail,
  ChatMemberEntry,
  ChatMemberFilter,
  ChatPinnedSummary,
  ChatPlatform,
  ChatUserRole,
  ListChatMembersOptions,
  ListChatMembersResult,
  UserChatMembership,
  UserPresenceStatus,
  UserProfileDetail,
  UserProfilePhoto,
  UserProfileQuery,
} from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';
import bigInt from 'big-integer';
import { Api } from 'teleproto';
import {
  ChatAdminRequiredError,
  ParticipantIdInvalidError,
  PeerIdInvalidError,
  UserIdInvalidError,
  UsernameInvalidError,
  UsernameNotOccupiedError,
  UserNotParticipantError,
} from 'teleproto/errors';

import type { BotClient } from './bot';
import { isInaccessibleChatError, isParticipantLookupError } from './telegram-errors';
import type { UserbotClient } from './userbot';

const DEFAULT_MEMBER_LIMIT = 50;
const MAX_MEMBER_LIMIT = 200;
const DEFAULT_USER_PHOTOS_LIMIT = 10;
const MAX_USER_PHOTOS_LIMIT = 50;
const DEFAULT_PINNED_LIMIT = 20;
const MAX_PINNED_LIMIT = 50;

const clampInt = (value: number | undefined, fallback: number, min: number, max: number): number => {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
};

const toInputUser = (user: Api.User): Api.TypeInputUser | undefined => {
  if (user.self === true) return new Api.InputUserSelf();
  if (user.accessHash != null)
    return new Api.InputUser({ userId: user.id, accessHash: user.accessHash });
  return undefined;
};

const toInputPeerUser = (user: Api.User): Api.TypeInputPeer | undefined => {
  if (user.self === true) return new Api.InputPeerSelf();
  if (user.accessHash != null)
    return new Api.InputPeerUser({ userId: user.id, accessHash: user.accessHash });
  return undefined;
};

const isEntityNotFoundError = (error: unknown): boolean =>
  error instanceof UserIdInvalidError
  || error instanceof PeerIdInvalidError
  || (error instanceof Error && error.message.startsWith('Could not find the input entity'));

export const extractUserPresence = (
  status: Api.TypeUserStatus | undefined,
  isBot: boolean,
): UserPresenceStatus | undefined => {
  if (isBot) return undefined;
  if (status instanceof Api.UserStatusOnline)
    return { state: 'online', expiresAtSec: status.expires };
  if (status instanceof Api.UserStatusOffline)
    return { state: 'offline', wasOnlineSec: status.wasOnline };
  if (status instanceof Api.UserStatusRecently)
    return { state: 'recently', ...(status.byMe ? { hiddenByViewer: true } : {}) };
  if (status instanceof Api.UserStatusLastWeek)
    return { state: 'within_week', ...(status.byMe ? { hiddenByViewer: true } : {}) };
  if (status instanceof Api.UserStatusLastMonth)
    return { state: 'within_month', ...(status.byMe ? { hiddenByViewer: true } : {}) };
  return { state: 'hidden' };
};

export const extractAdditionalUsernames = (
  usernames: readonly Api.TypeUsername[] | undefined,
  primaryUsername?: string,
): string[] | undefined => {
  if (!usernames || usernames.length === 0) return undefined;
  const primaryLower = primaryUsername?.toLowerCase();
  const extras: string[] = [];
  for (const item of usernames) {
    if (!(item instanceof Api.Username) || !item.active || item.username === '') continue;
    if (primaryLower !== undefined && item.username.toLowerCase() === primaryLower) continue;
    extras.push(item.username);
  }
  return extras.length > 0 ? extras : undefined;
};

const EMPTY_ADMIN_RIGHTS = {
  canDeleteMessages: false,
  canBanUsers: false,
  canPinMessages: false,
  canInviteUsers: false,
  canChangeInfo: false,
  canManageTopics: false,
} as const;

export const extractBotPermissions = (
  participant: Api.TypeChannelParticipant | Api.TypeChatParticipant | undefined,
): ChatBotPermissions => {
  if (!participant)
    return { status: 'unknown', isAdmin: false, ...EMPTY_ADMIN_RIGHTS };

  if (participant instanceof Api.ChannelParticipantCreator || participant instanceof Api.ChatParticipantCreator) {
    return {
      status: 'creator',
      isAdmin: true,
      ...(participant.rank ? { tag: participant.rank } : {}),
      canDeleteMessages: true,
      canBanUsers: true,
      canPinMessages: true,
      canInviteUsers: true,
      canChangeInfo: true,
      canManageTopics: participant instanceof Api.ChannelParticipantCreator,
    };
  }

  if (participant instanceof Api.ChannelParticipantAdmin) {
    const rights = participant.adminRights;
    return {
      status: 'admin',
      isAdmin: true,
      ...(participant.rank ? { tag: participant.rank } : {}),
      canDeleteMessages: rights.deleteMessages === true,
      canBanUsers: rights.banUsers === true,
      canPinMessages: rights.pinMessages === true,
      canInviteUsers: rights.inviteUsers === true,
      canChangeInfo: rights.changeInfo === true,
      canManageTopics: rights.manageTopics === true,
    };
  }

  if (participant instanceof Api.ChatParticipantAdmin) {
    return {
      status: 'admin',
      isAdmin: true,
      ...(participant.rank ? { tag: participant.rank } : {}),
      canDeleteMessages: true,
      canBanUsers: true,
      canPinMessages: true,
      canInviteUsers: true,
      canChangeInfo: true,
      canManageTopics: false,
    };
  }

  if (participant instanceof Api.ChannelParticipantBanned)
    return { status: 'restricted', isAdmin: false, ...EMPTY_ADMIN_RIGHTS };

  if (participant instanceof Api.ChannelParticipantLeft)
    return { status: 'left', isAdmin: false, ...EMPTY_ADMIN_RIGHTS };

  const rank = 'rank' in participant && typeof participant.rank === 'string' && participant.rank !== ''
    ? participant.rank
    : undefined;
  return {
    status: 'member',
    isAdmin: false,
    ...(rank ? { tag: rank } : {}),
    ...EMPTY_ADMIN_RIGHTS,
  };
};

const participantRoleAndMeta = (
  participant: Api.TypeChannelParticipant | Api.TypeChatParticipant,
): { role: ChatUserRole | 'member'; tag?: string; joinedAtSec?: number; inChat: boolean } => {
  if (participant instanceof Api.ChannelParticipantLeft || participant instanceof Api.ChannelParticipantBanned)
    return { role: 'member', inChat: false };

  if (participant instanceof Api.ChannelParticipantCreator || participant instanceof Api.ChatParticipantCreator) {
    return {
      role: 'creator',
      ...(participant.rank ? { tag: participant.rank } : {}),
      inChat: true,
    };
  }

  if (participant instanceof Api.ChannelParticipantAdmin || participant instanceof Api.ChatParticipantAdmin) {
    return {
      role: 'admin',
      ...(participant.rank ? { tag: participant.rank } : {}),
      ...(participant.date > 0 ? { joinedAtSec: participant.date } : {}),
      inChat: true,
    };
  }

  return {
    role: 'member',
    ...(participant.rank ? { tag: participant.rank } : {}),
    ...(participant.date > 0 ? { joinedAtSec: participant.date } : {}),
    inChat: true,
  };
};

const mapMemberEntry = (
  userId: string,
  user: Api.User | undefined,
  participant: Api.TypeChannelParticipant | Api.TypeChatParticipant,
  contactNames?: ReadonlyMap<string, string>,
): ChatMemberEntry => {
  const meta = participantRoleAndMeta(participant);
  const isBot = user?.bot === true;
  const username = user?.username && user.username !== '' ? user.username : undefined;
  const avatarPhotoId = user?.photo instanceof Api.UserProfilePhoto
    ? String(user.photo.photoId)
    : undefined;
  const contactName = contactNames?.get(userId);
  const lastSeen = user ? extractUserPresence(user.status, isBot) : undefined;

  return {
    userId,
    firstName: user?.firstName ?? '',
    ...(user?.lastName ? { lastName: user.lastName } : {}),
    ...(contactName ? { contactName } : {}),
    ...(username ? { username } : {}),
    role: meta.role,
    ...(meta.tag ? { tag: meta.tag } : {}),
    isBot,
    ...(user?.deleted ? { isDeleted: true } : {}),
    ...(user?.verified ? { isVerified: true } : {}),
    ...(user?.premium ? { isPremium: true } : {}),
    ...(meta.joinedAtSec !== undefined ? { joinedAtSec: meta.joinedAtSec } : {}),
    ...(avatarPhotoId ? { avatarPhotoId } : {}),
    ...(lastSeen ? { lastSeen } : {}),
  };
};

const buildChannelParticipantsFilter = (
  filter: ChatMemberFilter,
  query: string | undefined,
): Api.TypeChannelParticipantsFilter => {
  switch (filter) {
  case 'recent':
    return new Api.ChannelParticipantsRecent();
  case 'admins':
    return new Api.ChannelParticipantsAdmins();
  case 'bots':
    return new Api.ChannelParticipantsBots();
  case 'search': {
    const trimmed = query?.trim() ?? '';
    if (trimmed.length === 0)
      throw new Error('`query` is required when `filter` is `"search"`.');
    return new Api.ChannelParticipantsSearch({ q: trimmed });
  }
  }
};

const matchesMemberSearch = (member: ChatMemberEntry, needle: string): boolean => {
  const fullName = [member.firstName, member.lastName].filter(Boolean).join(' ').toLowerCase();
  if (fullName.includes(needle)) return true;
  if (member.contactName?.toLowerCase().includes(needle)) return true;
  if (member.username?.toLowerCase().includes(needle)) return true;
  return member.userId === needle;
};

const formatDisplayName = (firstName: string | undefined, lastName: string | undefined): string =>
  [firstName, lastName].filter((s): s is string => typeof s === 'string' && s.length > 0).join(' ');

export interface TelegramDirectoryDeps {
  readonly userbot: UserbotClient;
  readonly bot: BotClient;
  readonly contactNames?: ReadonlyMap<string, string>;
  readonly logger: Logger;
}

export interface TelegramDirectory {
  readonly listChatMembers: NonNullable<ChatPlatform['listChatMembers']>;
  readonly getUserProfile: NonNullable<ChatPlatform['getUserProfile']>;
  readonly getChatInfo: NonNullable<ChatPlatform['getChatInfo']>;
}

/** Read-only Telegram MTProto directory queries (chat members, arbitrary user profiles, chat info & bot permissions). */
export const createTelegramDirectory = (deps: TelegramDirectoryDeps): TelegramDirectory => {
  const { userbot, bot, contactNames } = deps;
  const log = deps.logger.withContext('telegram:directory');
  const userbotClient = userbot.raw();

  const listChatMembers = async (
    chatId: string,
    options?: ListChatMembersOptions,
  ): Promise<ListChatMembersResult> => {
    const filter: ChatMemberFilter = options?.filter ?? 'recent';
    const limit = clampInt(options?.limit, DEFAULT_MEMBER_LIMIT, 1, MAX_MEMBER_LIMIT);
    const offset = clampInt(options?.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    const searchQuery = options?.query?.trim();
    if (filter === 'search' && (!searchQuery || searchQuery.length === 0))
      throw new Error('`query` is required when `filter` is `"search"`.');

    const inputPeer = await userbotClient.getInputEntity(chatId);

    if (inputPeer instanceof Api.InputPeerChannel) {
      let result: Api.channels.TypeChannelParticipants;
      try {
        result = await userbotClient.invoke(new Api.channels.GetParticipants({
          channel: inputPeer,
          filter: buildChannelParticipantsFilter(filter, searchQuery),
          offset,
          limit,
          hash: bigInt(0),
        }));
      } catch (error) {
        if (error instanceof ChatAdminRequiredError)
          throw new Error('Member list is hidden or restricted by chat administrators.', { cause: error });
        throw error;
      }
      if (!(result instanceof Api.channels.ChannelParticipants))
        return { members: [], hasMore: false };

      const usersById = new Map<string, Api.User>();
      for (const candidate of result.users) {
        if (candidate instanceof Api.User) {
          userbot.cacheUserEntity(candidate);
          usersById.set(String(candidate.id), candidate);
        }
      }

      const members: ChatMemberEntry[] = [];
      for (const participant of result.participants) {
        if (!('userId' in participant)) continue;
        const userId = String(participant.userId);
        members.push(mapMemberEntry(userId, usersById.get(userId), participant, contactNames));
      }

      const totalCount = result.count;
      const hasMore = members.length > 0 && offset + members.length < totalCount;
      return {
        members,
        totalCount,
        ...(hasMore ? { nextOffset: offset + members.length } : {}),
        hasMore,
      };
    }

    if (inputPeer instanceof Api.InputPeerChat) {
      const result = await userbotClient.invoke(new Api.messages.GetFullChat({ chatId: inputPeer.chatId }));
      const usersById = new Map<string, Api.User>();
      for (const candidate of result.users) {
        if (candidate instanceof Api.User) {
          userbot.cacheUserEntity(candidate);
          usersById.set(String(candidate.id), candidate);
        }
      }
      const participants = result.fullChat instanceof Api.ChatFull
        && result.fullChat.participants instanceof Api.ChatParticipants
        ? result.fullChat.participants.participants
        : [];
      let all = participants.map(participant => {
        const userId = String(participant.userId);
        return mapMemberEntry(userId, usersById.get(userId), participant, contactNames);
      });
      if (filter === 'admins')
        all = all.filter(m => m.role === 'creator' || m.role === 'admin');
      else if (filter === 'bots')
        all = all.filter(m => m.isBot);
      else if (filter === 'search') {
        const needle = searchQuery!.toLowerCase();
        all = all.filter(m => matchesMemberSearch(m, needle));
      }

      const slice = all.slice(offset, offset + limit);
      const hasMore = offset + slice.length < all.length;
      return {
        members: slice,
        totalCount: all.length,
        ...(hasMore ? { nextOffset: offset + slice.length } : {}),
        hasMore,
      };
    }

    throw new Error(`Chat "${chatId}" does not support listing members.`);
  };

  const resolveUserById = async (chatId: string, userId: string): Promise<Api.User | null> => {
    if (!/^\d+$/.test(userId))
      throw new Error(`Invalid Telegram user ID: "${userId}". Expected digits only.`);

    const cached = userbot.getCachedUser(userId);
    if (cached && toInputUser(cached)) return cached;

    try {
      const entity = await userbotClient.getEntity(bigInt(userId));
      if (entity instanceof Api.User && toInputUser(entity)) {
        userbot.cacheUserEntity(entity);
        return entity;
      }
    } catch (error) {
      if (!isEntityNotFoundError(error)) throw error;
    }

    // Current-chat fallback: Telegram resolves a supergroup/basic-group member
    // by bare numeric userId even when the userbot has no cached access hash.
    try {
      const chatPeer = await userbotClient.getInputEntity(chatId);
      if (chatPeer instanceof Api.InputPeerChannel) {
        const res = await userbotClient.invoke(new Api.channels.GetParticipant({
          channel: chatPeer,
          participant: new Api.InputPeerUser({ userId: bigInt(userId), accessHash: bigInt(0) }),
        }));
        const user = res.users.find((u): u is Api.User => u instanceof Api.User && String(u.id) === userId);
        if (user) {
          userbot.cacheUserEntity(user);
          return user;
        }
      } else if (chatPeer instanceof Api.InputPeerChat) {
        const res = await userbotClient.invoke(new Api.messages.GetFullChat({ chatId: chatPeer.chatId }));
        const user = res.users.find((u): u is Api.User => u instanceof Api.User && String(u.id) === userId);
        if (user) {
          userbot.cacheUserEntity(user);
          return user;
        }
      }
    } catch (error) {
      if (!isParticipantLookupError(error) && !isInaccessibleChatError(error))
        throw error;
    }

    return null;
  };

  const resolveUserByUsername = async (rawUsername: string): Promise<Api.User | null> => {
    const username = rawUsername.trim().replace(/^@+/, '');
    if (username.length === 0)
      throw new Error('`username` must be non-empty.');

    let resolved: Api.contacts.ResolvedPeer;
    try {
      resolved = await userbotClient.invoke(new Api.contacts.ResolveUsername({ username }));
    } catch (error) {
      if (error instanceof UsernameNotOccupiedError || error instanceof UsernameInvalidError)
        return null;
      throw error;
    }

    if (!(resolved.peer instanceof Api.PeerUser))
      throw new Error(`"@${username}" belongs to a Telegram channel or group, not a user.`);

    const targetId = String(resolved.peer.userId);
    const user = resolved.users.find((u): u is Api.User => u instanceof Api.User && String(u.id) === targetId);
    if (!user) return null;
    userbot.cacheUserEntity(user);
    return user;
  };

  const lookupCurrentChatMembership = async (
    chatId: string,
    user: Api.User,
  ): Promise<UserChatMembership | undefined> => {
    const userId = String(user.id);
    try {
      const chatPeer = await userbotClient.getInputEntity(chatId);
      if (chatPeer instanceof Api.InputPeerChannel) {
        const inputPeerUser = toInputPeerUser(user);
        if (!inputPeerUser) return undefined;
        try {
          const res = await userbotClient.invoke(new Api.channels.GetParticipant({
            channel: chatPeer,
            participant: inputPeerUser,
          }));
          const meta = participantRoleAndMeta(res.participant);
          if (!meta.inChat) return { inChat: false };
          return {
            inChat: true,
            role: meta.role,
            ...(meta.tag ? { tag: meta.tag } : {}),
            ...(meta.joinedAtSec !== undefined ? { joinedAtSec: meta.joinedAtSec } : {}),
          };
        } catch (error) {
          if (error instanceof UserNotParticipantError || error instanceof ParticipantIdInvalidError)
            return { inChat: false };
          if (error instanceof ChatAdminRequiredError || isInaccessibleChatError(error))
            return undefined;
          throw error;
        }
      }

      if (chatPeer instanceof Api.InputPeerChat) {
        const res = await userbotClient.invoke(new Api.messages.GetFullChat({ chatId: chatPeer.chatId }));
        const participants = res.fullChat instanceof Api.ChatFull
          && res.fullChat.participants instanceof Api.ChatParticipants
          ? res.fullChat.participants.participants
          : [];
        const match = participants.find(p => String(p.userId) === userId);
        if (!match) return { inChat: false };
        const meta = participantRoleAndMeta(match);
        return {
          inChat: true,
          role: meta.role,
          ...(meta.tag ? { tag: meta.tag } : {}),
          ...(meta.joinedAtSec !== undefined ? { joinedAtSec: meta.joinedAtSec } : {}),
        };
      }
      return undefined;
    } catch (error) {
      if (isInaccessibleChatError(error)) return undefined;
      log.withError(error).withFields({ chatId, userId }).debug('Current-chat membership lookup skipped');
      return undefined;
    }
  };

  const getUserProfile = async (
    chatId: string,
    query: UserProfileQuery,
    options?: { readonly maxPhotos?: number },
  ): Promise<UserProfileDetail | null> => {
    const maxPhotos = clampInt(options?.maxPhotos, DEFAULT_USER_PHOTOS_LIMIT, 0, MAX_USER_PHOTOS_LIMIT);
    const resolvedUser = 'username' in query
      ? await resolveUserByUsername(query.username)
      : await resolveUserById(chatId, query.userId);
    if (!resolvedUser) return null;

    const userId = String(resolvedUser.id);
    const inputUser = toInputUser(resolvedUser);
    if (!inputUser) return null;

    const [fullRes, photosRes, currentChatMembership] = await Promise.all([
      userbotClient.invoke(new Api.users.GetFullUser({ id: inputUser })),
      maxPhotos > 0
        ? userbotClient.invoke(new Api.photos.GetUserPhotos({
            userId: inputUser,
            offset: 0,
            maxId: bigInt(0),
            limit: maxPhotos,
          }))
        : Promise.resolve(undefined),
      lookupCurrentChatMembership(chatId, resolvedUser),
    ]);

    const freshUser = fullRes.users.find(
      (u): u is Api.User => u instanceof Api.User && String(u.id) === userId,
    ) ?? resolvedUser;
    userbot.cacheUserEntity(freshUser);

    const fullUser = fullRes.fullUser;
    for (const candidate of [fullUser.profilePhoto, fullUser.personalPhoto, fullUser.fallbackPhoto]) {
      if (candidate instanceof Api.Photo) userbot.cacheUserPhoto(userId, candidate);
    }

    const photos: UserProfilePhoto[] = [];
    const seenPhotoIds = new Set<string>();
    if (photosRes) {
      for (const item of photosRes.photos) {
        if (!(item instanceof Api.Photo)) continue;
        userbot.cacheUserPhoto(userId, item);
        const photoId = String(item.id);
        seenPhotoIds.add(photoId);
        photos.push({
          photoId,
          dateSec: item.date,
          ...(item.videoSizes && item.videoSizes.length > 0 ? { isVideo: true } : {}),
        });
      }
    }

    if (
      maxPhotos > 0
      && fullUser.profilePhoto instanceof Api.Photo
      && !seenPhotoIds.has(String(fullUser.profilePhoto.id))
    ) {
      photos.unshift({
        photoId: String(fullUser.profilePhoto.id),
        dateSec: fullUser.profilePhoto.date,
        ...(fullUser.profilePhoto.videoSizes && fullUser.profilePhoto.videoSizes.length > 0 ? { isVideo: true } : {}),
      });
    }

    const totalPhotosCount = photosRes instanceof Api.photos.PhotosSlice
      ? photosRes.count
      : (photosRes ? photos.length : undefined);

    const currentAvatarPhotoId = freshUser.photo instanceof Api.UserProfilePhoto
      ? String(freshUser.photo.photoId)
      : (fullUser.profilePhoto instanceof Api.Photo ? String(fullUser.profilePhoto.id) : undefined);

    const isBot = freshUser.bot === true;
    const primaryUsername = freshUser.username && freshUser.username !== '' ? freshUser.username : undefined;
    const additionalUsernames = extractAdditionalUsernames(freshUser.usernames, primaryUsername);
    const contactName = contactNames?.get(userId);
    const lastSeen = extractUserPresence(freshUser.status, isBot);
    const birthday = fullUser.birthday instanceof Api.Birthday
      ? {
          day: fullUser.birthday.day,
          month: fullUser.birthday.month,
          ...(fullUser.birthday.year !== undefined ? { year: fullUser.birthday.year } : {}),
        }
      : undefined;

    return {
      userId,
      firstName: freshUser.firstName ?? '',
      ...(freshUser.lastName ? { lastName: freshUser.lastName } : {}),
      ...(contactName ? { contactName } : {}),
      ...(primaryUsername ? { username: primaryUsername } : {}),
      ...(additionalUsernames ? { additionalUsernames } : {}),
      isBot,
      ...(freshUser.deleted ? { isDeleted: true } : {}),
      ...(freshUser.verified ? { isVerified: true } : {}),
      ...(freshUser.premium ? { isPremium: true } : {}),
      ...(freshUser.scam ? { isScam: true } : {}),
      ...(freshUser.fake ? { isFake: true } : {}),
      ...(fullUser.about && fullUser.about.length > 0 ? { about: fullUser.about } : {}),
      ...(birthday ? { birthday } : {}),
      ...(Number.isFinite(fullUser.commonChatsCount) ? { commonChatsCount: fullUser.commonChatsCount } : {}),
      ...(lastSeen ? { lastSeen } : {}),
      ...(currentAvatarPhotoId ? { currentAvatarPhotoId } : {}),
      photos,
      ...(totalPhotosCount !== undefined ? { totalPhotosCount } : {}),
      ...(currentChatMembership ? { currentChatMembership } : {}),
    };
  };

  const fetchBotPermissions = async (chatId: string): Promise<ChatBotPermissions> => {
    try {
      const peer = await bot.resolveChatPeer(chatId);
      if (peer instanceof Api.InputPeerChannel) {
        const res = await bot.raw().invoke(new Api.channels.GetParticipant({
          channel: peer,
          participant: new Api.InputPeerSelf(),
        }));
        return extractBotPermissions(res.participant);
      }
      if (peer instanceof Api.InputPeerChat) {
        const res = await bot.raw().invoke(new Api.messages.GetFullChat({ chatId: peer.chatId }));
        const participants = res.fullChat instanceof Api.ChatFull
          && res.fullChat.participants instanceof Api.ChatParticipants
          ? res.fullChat.participants.participants
          : [];
        const selfId = bot.botUserId();
        const found = participants.find(p => String(p.userId) === selfId);
        return extractBotPermissions(found);
      }
      return extractBotPermissions(undefined);
    } catch (error) {
      if (error instanceof UserNotParticipantError)
        return { status: 'left', isAdmin: false, ...EMPTY_ADMIN_RIGHTS };
      if (isParticipantLookupError(error) || isInaccessibleChatError(error))
        return extractBotPermissions(undefined);
      throw error;
    }
  };

  const fetchPinnedSummaries = async (
    chatId: string,
    maxPinned: number,
  ): Promise<ChatPinnedSummary[]> => {
    if (maxPinned <= 0) return [];
    const messages = await userbotClient.getMessages(chatId, {
      filter: new Api.InputMessagesFilterPinned(),
      limit: maxPinned,
    });
    const out: ChatPinnedSummary[] = [];
    for (const msg of messages) {
      if (!(msg instanceof Api.Message)) continue;
      const sender = msg.sender;
      let senderId: string | undefined;
      let senderName: string | undefined;
      let senderUsername: string | undefined;
      if (sender instanceof Api.User) {
        userbot.cacheUserEntity(sender);
        senderId = String(sender.id);
        senderName = formatDisplayName(sender.firstName, sender.lastName) || undefined;
        senderUsername = sender.username && sender.username !== '' ? sender.username : undefined;
      } else if (sender instanceof Api.Channel || sender instanceof Api.Chat) {
        senderId = sender instanceof Api.Channel ? `-100${sender.id}` : `-${sender.id}`;
        senderName = sender.title || undefined;
        senderUsername = sender instanceof Api.Channel && sender.username ? sender.username : undefined;
      }
      out.push({
        messageId: String(msg.id),
        dateSec: msg.date,
        ...(senderId ? { senderId } : {}),
        ...(senderName ? { senderName } : {}),
        ...(senderUsername ? { senderUsername } : {}),
        text: msg.message ?? '',
        ...(msg.media ? { hasMedia: true } : {}),
      });
    }
    return out;
  };

  const getChatInfo = async (
    chatId: string,
    options?: { readonly maxPinned?: number },
  ): Promise<ChatInfoDetail | null> => {
    const maxPinned = clampInt(options?.maxPinned, DEFAULT_PINNED_LIMIT, 0, MAX_PINNED_LIMIT);

    const inputPeer = await userbotClient.getInputEntity(chatId);
    const fullChatPromise = inputPeer instanceof Api.InputPeerChannel
      ? userbotClient.invoke(new Api.channels.GetFullChannel({ channel: inputPeer }))
      : inputPeer instanceof Api.InputPeerChat
        ? userbotClient.invoke(new Api.messages.GetFullChat({ chatId: inputPeer.chatId }))
        : Promise.resolve(null);

    const [fullRes, pinnedMessages, botPermissions] = await Promise.all([
      fullChatPromise,
      fetchPinnedSummaries(chatId, maxPinned),
      fetchBotPermissions(chatId),
    ]);
    if (!fullRes) return null;

    for (const u of fullRes.users) userbot.cacheUserEntity(u);

    const fullChat = fullRes.fullChat;
    if (!(fullChat instanceof Api.ChannelFull) && !(fullChat instanceof Api.ChatFull))
      return null;

    if (fullChat.chatPhoto instanceof Api.Photo)
      userbot.cacheChatPhoto(fullChat.chatPhoto);

    const chatEntity = fullRes.chats.find(
      (chat): chat is Api.Channel | Api.Chat =>
        (chat instanceof Api.Channel || chat instanceof Api.Chat) && chat.id.eq(fullChat.id),
    );
    const title = chatEntity && chatEntity.title !== '' ? chatEntity.title : undefined;
    const avatarPhotoId = fullChat.chatPhoto instanceof Api.Photo
      ? String(fullChat.chatPhoto.id)
      : (chatEntity?.photo instanceof Api.ChatPhoto ? String(chatEntity.photo.photoId) : undefined);

    if (fullChat instanceof Api.ChannelFull) {
      const channel = chatEntity instanceof Api.Channel ? chatEntity : undefined;
      const username = channel?.username && channel.username !== '' ? channel.username : undefined;
      const additionalUsernames = extractAdditionalUsernames(channel?.usernames, username);
      const groupStickerPackId = fullChat.stickerset instanceof Api.StickerSet
        && fullChat.stickerset.shortName !== ''
        ? fullChat.stickerset.shortName
        : undefined;
      const kind = channel?.megagroup
        ? 'supergroup'
        : channel?.broadcast
          ? 'channel'
          : 'supergroup';

      return {
        chatId,
        kind,
        ...(title ? { title } : {}),
        ...(username ? { username } : {}),
        ...(additionalUsernames ? { additionalUsernames } : {}),
        ...(fullChat.about ? { about: fullChat.about } : {}),
        ...(fullChat.participantsCount !== undefined ? { memberCount: fullChat.participantsCount } : {}),
        ...(fullChat.onlineCount !== undefined ? { onlineCount: fullChat.onlineCount } : {}),
        ...(fullChat.adminsCount !== undefined ? { adminsCount: fullChat.adminsCount } : {}),
        ...(fullChat.slowmodeSeconds !== undefined ? { slowmodeSeconds: fullChat.slowmodeSeconds } : {}),
        ...(channel?.forum ? { isForum: true } : {}),
        ...(fullChat.participantsHidden ? { participantsHidden: true } : {}),
        ...(avatarPhotoId ? { avatarPhotoId } : {}),
        ...(groupStickerPackId ? { groupStickerPackId } : {}),
        pinnedMessages,
        botPermissions,
      };
    }

    const memberCount = fullChat.participants instanceof Api.ChatParticipants
      ? fullChat.participants.participants.length
      : (chatEntity instanceof Api.Chat ? chatEntity.participantsCount : undefined);
    const adminsCount = fullChat.participants instanceof Api.ChatParticipants
      ? fullChat.participants.participants.filter(
        p => p instanceof Api.ChatParticipantCreator || p instanceof Api.ChatParticipantAdmin,
      ).length
      : undefined;

    return {
      chatId,
      kind: 'group',
      ...(title ? { title } : {}),
      ...(fullChat.about ? { about: fullChat.about } : {}),
      ...(memberCount !== undefined ? { memberCount } : {}),
      ...(adminsCount !== undefined ? { adminsCount } : {}),
      ...(avatarPhotoId ? { avatarPhotoId } : {}),
      pinnedMessages,
      botPermissions,
    };
  };

  return {
    listChatMembers,
    getUserProfile,
    getChatInfo,
  };
};
