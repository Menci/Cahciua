import type { ToolDefinition } from '@cahciua/agent';
import { formatFileRef } from '@cahciua/contracts';
import type {
  ChatMemberEntry,
  ChatPlatform,
  SendMessageGuard,
  UserPresenceStatus,
  UserProfileBirthday,
} from '@cahciua/contracts';
import * as v from 'valibot';

export interface ChatOpsDeps {
  readonly chatId: string;
  readonly platform: ChatPlatform;
}

export interface PrimaryChatOpsDeps extends ChatOpsDeps {
  readonly sendGuard?: SendMessageGuard;
}

const formatIsoSec = (sec: number): string => new Date(sec * 1000).toISOString();

const formatFullName = (firstName: string, lastName?: string): string =>
  [firstName, lastName].filter((part): part is string => typeof part === 'string' && part.length > 0).join(' ');

const formatPresence = (status: UserPresenceStatus | undefined): string | undefined => {
  if (!status) return undefined;
  switch (status.state) {
  case 'online':
    return 'online';
  case 'offline':
    return formatIsoSec(status.wasOnlineSec);
  case 'recently':
  case 'within_week':
  case 'within_month':
  case 'hidden':
    return status.state;
  }
};

const formatBirthday = (birthday: UserProfileBirthday): string => {
  const mm = String(birthday.month).padStart(2, '0');
  const dd = String(birthday.day).padStart(2, '0');
  return birthday.year !== undefined
    ? `${String(birthday.year).padStart(4, '0')}-${mm}-${dd}`
    : `${mm}-${dd}`;
};

const formatMemberRow = (member: ChatMemberEntry): Record<string, unknown> => {
  const name = formatFullName(member.firstName, member.lastName);
  const lastSeen = formatPresence(member.lastSeen);
  return {
    user_id: member.userId,
    name,
    ...(member.contactName ? { contact_name: member.contactName } : {}),
    ...(member.username ? { username: member.username } : {}),
    role: member.role,
    ...(member.tag ? { tag: member.tag } : {}),
    is_bot: member.isBot,
    ...(member.isDeleted ? { is_deleted: true } : {}),
    ...(member.isVerified ? { is_verified: true } : {}),
    ...(member.isPremium ? { is_premium: true } : {}),
    ...(member.joinedAtSec !== undefined ? { joined_at: formatIsoSec(member.joinedAtSec) } : {}),
    ...(lastSeen ? { last_seen: lastSeen } : {}),
    ...(member.avatarPhotoId
      ? { avatar_file_id: formatFileRef({ kind: 'user_avatar', userId: member.userId, photoId: member.avatarPhotoId }) }
      : {}),
  };
};

const ListChatMembersSchema = v.object({
  filter: v.optional(v.pipe(
    v.picklist(['recent', 'admins', 'bots', 'search']),
    v.description('Member subset: "recent" (default), "admins", "bots", or "search" (requires `query`).'),
  )),
  query: v.optional(v.pipe(
    v.string(),
    v.description('Name or username substring to search (required when `filter="search"`).'),
  )),
  limit: v.optional(v.pipe(
    v.number(),
    v.integer(),
    v.minValue(1),
    v.maxValue(200),
    v.description('Maximum members to return (default 50, max 200).'),
  )),
  offset: v.optional(v.pipe(
    v.number(),
    v.integer(),
    v.minValue(0),
    v.description('Pagination offset (default 0).'),
  )),
});

export const createListChatMembersTool = (deps: ChatOpsDeps): ToolDefinition => ({
  name: 'list_chat_members',
  description: 'List or search members of the current chat, including roles, custom tags, last-seen presence, and avatar file IDs.',
  schema: ListChatMembersSchema,
  meta: { concurrency: 'parallel', recordEvent: true, truncateOutput: true },
  execute: async input => {
    const listChatMembers = deps.platform.listChatMembers;
    if (!listChatMembers)
      return { content: JSON.stringify({ error: 'Current platform does not support listing chat members.' }) };

    const { filter, query, limit, offset } = input as v.InferOutput<typeof ListChatMembersSchema>;
    const effectiveFilter = filter ?? 'recent';
    const trimmedQuery = query?.trim();
    if (effectiveFilter === 'search' && (!trimmedQuery || trimmedQuery.length === 0))
      return { content: JSON.stringify({ error: '`query` is required when `filter` is "search".' }) };

    const result = await listChatMembers(deps.chatId, {
      filter: effectiveFilter,
      ...(trimmedQuery ? { query: trimmedQuery } : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(offset !== undefined ? { offset } : {}),
    });

    return {
      content: JSON.stringify({
        filter: effectiveFilter,
        ...(result.totalCount !== undefined ? { total_count: result.totalCount } : {}),
        returned: result.members.length,
        has_more: result.hasMore,
        next_offset: result.nextOffset ?? null,
        members: result.members.map(formatMemberRow),
      }),
    };
  },
});

const GetUserProfileSchema = v.object({
  user_id: v.optional(v.pipe(
    v.string(),
    v.minLength(1),
    v.description('Numeric Telegram user ID. Provide exactly one of `user_id` or `username`.'),
  )),
  username: v.optional(v.pipe(
    v.string(),
    v.minLength(1),
    v.description('Telegram `@username` or bare username (resolves any reachable Telegram user). Provide exactly one of `user_id` or `username`.'),
  )),
  max_photos: v.optional(v.pipe(
    v.number(),
    v.integer(),
    v.minValue(0),
    v.maxValue(50),
    v.description('Maximum number of current and historical profile photos to include as `file_id`s for `read_image` (default 10, max 50).'),
  )),
});

export const createGetUserProfileTool = (deps: ChatOpsDeps): ToolDefinition => ({
  name: 'get_user_profile',
  description: 'Inspect any reachable Telegram user profile by `user_id` or `@username`, including bio, last-seen presence, current and historical avatar `file_id`s usable with `read_image`, and membership in the current chat.',
  schema: GetUserProfileSchema,
  meta: { concurrency: 'parallel', recordEvent: true, truncateOutput: true },
  execute: async input => {
    const getUserProfile = deps.platform.getUserProfile;
    if (!getUserProfile)
      return { content: JSON.stringify({ error: 'Current platform does not support inspecting user profiles.' }) };

    const { user_id, username, max_photos } = input as v.InferOutput<typeof GetUserProfileSchema>;
    const normalizedUserId = user_id?.trim();
    const normalizedUsername = username?.trim().replace(/^@+/, '');
    const hasUserId = normalizedUserId !== undefined && normalizedUserId.length > 0;
    const hasUsername = normalizedUsername !== undefined && normalizedUsername.length > 0;
    if (hasUserId === hasUsername)
      return { content: JSON.stringify({ error: 'Provide exactly one of `user_id` or `username`.' }) };
    if (hasUserId && !/^\d+$/.test(normalizedUserId))
      return { content: JSON.stringify({ error: `Invalid user_id "${normalizedUserId}". Expected digits only.` }) };

    const query = hasUserId
      ? { userId: normalizedUserId }
      : { username: normalizedUsername! };
    const profile = await getUserProfile(
      deps.chatId,
      query,
      max_photos !== undefined ? { maxPhotos: max_photos } : undefined,
    );
    if (!profile) {
      return {
        content: JSON.stringify({
          found: false,
          error: hasUserId
            ? `User ${normalizedUserId} could not be resolved.`
            : `No Telegram user found for "@${normalizedUsername}".`,
        }),
      };
    }

    const lastSeen = formatPresence(profile.lastSeen);
    const currentAvatarFileId = profile.currentAvatarPhotoId
      ? formatFileRef({ kind: 'user_avatar', userId: profile.userId, photoId: profile.currentAvatarPhotoId })
      : undefined;

    return {
      content: JSON.stringify({
        found: true,
        user_id: profile.userId,
        name: formatFullName(profile.firstName, profile.lastName),
        ...(profile.contactName ? { contact_name: profile.contactName } : {}),
        ...(profile.username ? { username: profile.username } : {}),
        ...(profile.additionalUsernames ? { additional_usernames: profile.additionalUsernames } : {}),
        is_bot: profile.isBot,
        ...(profile.isDeleted ? { is_deleted: true } : {}),
        ...(profile.isVerified ? { is_verified: true } : {}),
        ...(profile.isPremium ? { is_premium: true } : {}),
        ...(profile.isScam ? { is_scam: true } : {}),
        ...(profile.isFake ? { is_fake: true } : {}),
        ...(profile.about !== undefined ? { about: profile.about } : {}),
        ...(profile.birthday ? { birthday: formatBirthday(profile.birthday) } : {}),
        ...(profile.commonChatsCount !== undefined ? { common_chats_count: profile.commonChatsCount } : {}),
        ...(lastSeen ? { last_seen: lastSeen } : {}),
        ...(currentAvatarFileId ? { avatar_file_id: currentAvatarFileId } : {}),
        ...(profile.totalPhotosCount !== undefined ? { total_photos_count: profile.totalPhotosCount } : {}),
        photos: profile.photos.map(photo => ({
          file_id: formatFileRef({ kind: 'user_avatar', userId: profile.userId, photoId: photo.photoId }),
          date: formatIsoSec(photo.dateSec),
          ...(photo.photoId === profile.currentAvatarPhotoId ? { is_current: true } : {}),
          ...(photo.isVideo ? { is_video: true } : {}),
        })),
        ...(profile.currentChatMembership
          ? {
              current_chat: {
                in_chat: profile.currentChatMembership.inChat,
                ...(profile.currentChatMembership.role ? { role: profile.currentChatMembership.role } : {}),
                ...(profile.currentChatMembership.tag ? { tag: profile.currentChatMembership.tag } : {}),
                ...(profile.currentChatMembership.joinedAtSec !== undefined
                  ? { joined_at: formatIsoSec(profile.currentChatMembership.joinedAtSec) }
                  : {}),
              },
            }
          : {}),
      }),
    };
  },
});

const GetChatInfoSchema = v.object({
  max_pinned: v.optional(v.pipe(
    v.number(),
    v.integer(),
    v.minValue(0),
    v.maxValue(50),
    v.description('Maximum number of pinned messages to return, newest first (default 20, max 50).'),
  )),
});

export const createGetChatInfoTool = (deps: ChatOpsDeps): ToolDefinition => ({
  name: 'get_chat_info',
  description: 'Inspect current chat metadata: title, bio, member/online counts, slowmode, group sticker pack, all pinned messages, and the bot\'s own permissions.',
  schema: GetChatInfoSchema,
  meta: { concurrency: 'parallel', recordEvent: true, truncateOutput: true },
  execute: async input => {
    const getChatInfo = deps.platform.getChatInfo;
    if (!getChatInfo)
      return { content: JSON.stringify({ error: 'Current platform does not support inspecting chat info.' }) };

    const { max_pinned } = input as v.InferOutput<typeof GetChatInfoSchema>;
    const info = await getChatInfo(
      deps.chatId,
      max_pinned !== undefined ? { maxPinned: max_pinned } : undefined,
    );
    if (!info)
      return { content: JSON.stringify({ error: `Chat "${deps.chatId}" info is unavailable.` }) };

    const avatarFileId = info.avatarPhotoId
      ? formatFileRef({ kind: 'chat_avatar', chatId: info.chatId, photoId: info.avatarPhotoId })
      : undefined;

    return {
      content: JSON.stringify({
        chat_id: info.chatId,
        kind: info.kind,
        ...(info.title ? { title: info.title } : {}),
        ...(info.username ? { username: info.username } : {}),
        ...(info.additionalUsernames ? { additional_usernames: info.additionalUsernames } : {}),
        ...(info.about !== undefined ? { about: info.about } : {}),
        ...(info.memberCount !== undefined ? { member_count: info.memberCount } : {}),
        ...(info.onlineCount !== undefined ? { online_count: info.onlineCount } : {}),
        ...(info.adminsCount !== undefined ? { admins_count: info.adminsCount } : {}),
        ...(info.slowmodeSeconds !== undefined ? { slowmode_seconds: info.slowmodeSeconds } : {}),
        ...(info.isForum ? { is_forum: true } : {}),
        ...(info.participantsHidden ? { participants_hidden: true } : {}),
        ...(avatarFileId ? { avatar_file_id: avatarFileId } : {}),
        ...(info.groupStickerPackId ? { group_sticker_pack_id: info.groupStickerPackId } : {}),
        bot_permissions: {
          status: info.botPermissions.status,
          is_admin: info.botPermissions.isAdmin,
          ...(info.botPermissions.tag ? { tag: info.botPermissions.tag } : {}),
          can_delete_messages: info.botPermissions.canDeleteMessages,
          can_ban_users: info.botPermissions.canBanUsers,
          can_pin_messages: info.botPermissions.canPinMessages,
          can_invite_users: info.botPermissions.canInviteUsers,
          can_change_info: info.botPermissions.canChangeInfo,
          can_manage_topics: info.botPermissions.canManageTopics,
        },
        pinned_messages: info.pinnedMessages.map(msg => ({
          message_id: msg.messageId,
          sent_at: formatIsoSec(msg.dateSec),
          ...(msg.senderId ? { sender_id: msg.senderId } : {}),
          ...(msg.senderName || msg.senderUsername
            ? {
                sender: msg.senderName && msg.senderUsername
                  ? `${msg.senderName} (@${msg.senderUsername})`
                  : (msg.senderName ?? `@${msg.senderUsername}`),
              }
            : {}),
          text: msg.text,
          ...(msg.hasMedia ? { has_media: true } : {}),
        })),
      }),
    };
  },
});

const EditOwnMessageSchema = v.object({
  message_id: v.pipe(
    v.string(),
    v.minLength(1),
    v.description('Message ID of your own previously sent message in this chat.'),
  ),
  text: v.pipe(
    v.string(),
    v.minLength(1),
    v.description('Updated HTML-formatted message text or media caption (same HTML rules as `send_message`).'),
  ),
});

export const createEditOwnMessageTool = (deps: PrimaryChatOpsDeps): ToolDefinition => ({
  name: 'edit_own_message',
  description: 'Edit the text or caption of a message previously sent by you in this chat.',
  schema: EditOwnMessageSchema,
  meta: { concurrency: 'exclusive', recordEvent: true, truncateOutput: false },
  execute: async (input, ctx) => {
    const editOwnMessage = deps.platform.editOwnMessage;
    if (!editOwnMessage)
      return { content: JSON.stringify({ ok: false, error: 'Current platform does not support editing messages.' }) };

    const { message_id, text } = input as v.InferOutput<typeof EditOwnMessageSchema>;
    if (text.trim().length === 0)
      return { content: JSON.stringify({ ok: false, error: 'Provide non-empty `text` when editing a message.' }) };

    if (deps.sendGuard) {
      const verdict = await deps.sendGuard.review({ text, editingMessageId: message_id }, ctx.signal);
      if (!verdict.allow) {
        return {
          content: JSON.stringify({
            ok: false,
            blocked_by_guard: true,
            error: verdict.reason,
            ...(verdict.suggestion ? { suggestion: verdict.suggestion } : {}),
            next_step: 'Rewrite the updated text to address the feedback and call `edit_own_message` again, or leave the message unchanged.',
          }),
        };
      }
    }

    const result = await editOwnMessage(deps.chatId, message_id, text);
    if (result.status === 'rejected') {
      return {
        content: JSON.stringify({
          ok: false,
          reason: result.reason,
          error: result.message,
        }),
      };
    }

    return {
      content: JSON.stringify({
        ok: true,
        message_id: result.messageId,
        edited_at: formatIsoSec(result.editedAtSec),
        ...(result.unchanged ? { unchanged: true } : {}),
      }),
    };
  },
});

const DeleteOwnMessageSchema = v.object({
  message_id: v.pipe(
    v.string(),
    v.minLength(1),
    v.description('Message ID of your own previously sent message in this chat. Only messages authored by this bot can be deleted.'),
  ),
});

export const createDeleteOwnMessageTool = (deps: ChatOpsDeps): ToolDefinition => ({
  name: 'delete_own_message',
  description: 'Delete a message previously sent by you in this chat. Refuses to delete messages authored by other users.',
  schema: DeleteOwnMessageSchema,
  meta: { concurrency: 'exclusive', recordEvent: true, truncateOutput: false },
  execute: async input => {
    const deleteOwnMessage = deps.platform.deleteOwnMessage;
    if (!deleteOwnMessage)
      return { content: JSON.stringify({ ok: false, error: 'Current platform does not support deleting messages.' }) };

    const { message_id } = input as v.InferOutput<typeof DeleteOwnMessageSchema>;
    const result = await deleteOwnMessage(deps.chatId, message_id);
    if (result.status === 'rejected') {
      return {
        content: JSON.stringify({
          ok: false,
          reason: result.reason,
          error: result.message,
        }),
      };
    }

    return { content: JSON.stringify({ ok: true, message_id: result.messageId }) };
  },
});
