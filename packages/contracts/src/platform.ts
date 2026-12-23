import type {
  ChatAttachment,
  ChatEvent,
  ChatForwardInfo,
  ChatLinkPreview,
  ChatPinnedMessage,
  ChatProfile,
  ChatUser,
  ChatUserRole,
  RichTextNode,
} from './events';
import type { CustomEmojiMedia } from './media';
import type { ResolvedPackSticker, StickerMediaFormat, StickerPackSticker } from './sticker-packs';

export type SendMessageAttachment = {
  readonly type: 'photo' | 'document' | 'video' | 'audio' | 'voice' | 'animation' | 'video_note';
  readonly fileName?: string;
} & (
  | { readonly path: string; readonly buffer?: undefined }
  | { readonly buffer: Buffer; readonly path?: undefined }
);

export type StickerOrAnimationAttachment = ChatAttachment & { type: 'sticker' | 'animation' };

export type SendStickerTarget =
  | {
    readonly kind: 'message';
    readonly sourceMessageId: string;
    readonly attachmentIndex?: number;
    readonly attachment: StickerOrAnimationAttachment;
  }
  | ({ readonly kind: 'pack' } & ResolvedPackSticker)
  | {
    readonly kind: 'upload';
    readonly buffer: Buffer;
    readonly width: number;
    readonly height: number;
  };

export interface RemoteStickerPackItem extends StickerPackSticker {
  readonly download: (signal?: AbortSignal) => Promise<Buffer>;
}

export interface RemoteStickerPack {
  readonly packId: string;
  readonly title: string;
  readonly hash: number;
  readonly thumbVersion?: number;
  readonly downloadThumb?: (
    signal?: AbortSignal,
  ) => Promise<{ readonly buffer: Buffer; readonly format: StickerMediaFormat } | undefined>;
  readonly stickers: readonly RemoteStickerPackItem[];
}

export type RemoteStickerPackFetchResult =
  | { readonly status: 'not_modified' }
  | { readonly status: 'not_found' }
  | { readonly status: 'ok'; readonly pack: RemoteStickerPack };

export type ModerationRejection =
  | 'disabled_chat'
  | 'unknown_message'
  | 'unsupported_chat'
  | 'protected_user'
  | 'message_limit';

export type BanOutcome =
  | { status: 'banned' }
  | { status: 'unresolved' }
  | { status: 'protected' }
  | { status: 'missing_permissions' };

export interface DeletionOutcome {
  deletedMessageIds: string[];
  unavailableMessageIds: string[];
  notDeletableMessageIds: string[];
  failedMessageIds: string[];
}

export type BanSpammerResult =
  | {
    status: 'rejected';
    reason: ModerationRejection;
  }
  | {
    status: 'completed' | 'partial';
    userId: string;
    ban: BanOutcome;
    deletion: DeletionOutcome;
  };

export interface BotCommandDefinition {
  readonly command: string;
  readonly description: string;
}

export interface PlatformCommandRegistration {
  /** Commands exposed to chat administrators and configured privileged operators. */
  readonly operatorCommands: readonly BotCommandDefinition[];
  /** Per-chat privileged operator UIDs who receive command menus even without chat admin status. */
  readonly operatorUserIdsByChat: ReadonlyMap<string, ReadonlySet<string>>;
}

export type UserPresenceStatus =
  | { readonly state: 'online'; readonly expiresAtSec?: number }
  | { readonly state: 'offline'; readonly wasOnlineSec: number }
  | { readonly state: 'recently'; readonly hiddenByViewer?: boolean }
  | { readonly state: 'within_week'; readonly hiddenByViewer?: boolean }
  | { readonly state: 'within_month'; readonly hiddenByViewer?: boolean }
  | { readonly state: 'hidden' };

export type ChatMemberFilter = 'recent' | 'admins' | 'bots' | 'search';

export interface ListChatMembersOptions {
  readonly filter?: ChatMemberFilter;
  readonly query?: string;
  readonly limit?: number;
  readonly offset?: number;
}

export interface ChatMemberEntry {
  readonly userId: string;
  readonly firstName: string;
  readonly lastName?: string;
  readonly contactName?: string;
  readonly username?: string;
  readonly role: ChatUserRole | 'member';
  readonly tag?: string;
  readonly isBot: boolean;
  readonly isDeleted?: boolean;
  readonly isVerified?: boolean;
  readonly isPremium?: boolean;
  readonly joinedAtSec?: number;
  readonly avatarPhotoId?: string;
  readonly lastSeen?: UserPresenceStatus;
}

export interface ListChatMembersResult {
  readonly members: readonly ChatMemberEntry[];
  readonly totalCount?: number;
  readonly nextOffset?: number;
  readonly hasMore: boolean;
}

export type UserProfileQuery =
  | { readonly userId: string }
  | { readonly username: string };

export interface UserProfilePhoto {
  readonly photoId: string;
  readonly dateSec: number;
  readonly isVideo?: boolean;
}

export interface UserProfileBirthday {
  readonly day: number;
  readonly month: number;
  readonly year?: number;
}

export interface UserChatMembership {
  readonly inChat: boolean;
  readonly role?: ChatUserRole | 'member';
  readonly tag?: string;
  readonly joinedAtSec?: number;
}

export interface UserProfileDetail {
  readonly userId: string;
  readonly firstName: string;
  readonly lastName?: string;
  readonly contactName?: string;
  readonly username?: string;
  readonly additionalUsernames?: readonly string[];
  readonly isBot: boolean;
  readonly isDeleted?: boolean;
  readonly isVerified?: boolean;
  readonly isPremium?: boolean;
  readonly isScam?: boolean;
  readonly isFake?: boolean;
  readonly about?: string;
  readonly birthday?: UserProfileBirthday;
  readonly commonChatsCount?: number;
  readonly lastSeen?: UserPresenceStatus;
  readonly currentAvatarPhotoId?: string;
  readonly photos: readonly UserProfilePhoto[];
  readonly totalPhotosCount?: number;
  readonly currentChatMembership?: UserChatMembership;
}

export interface ChatPinnedSummary {
  readonly messageId: string;
  readonly dateSec: number;
  readonly senderId?: string;
  readonly senderName?: string;
  readonly senderUsername?: string;
  readonly text: string;
  readonly hasMedia?: boolean;
}

export interface ChatBotPermissions {
  readonly status: 'creator' | 'admin' | 'member' | 'restricted' | 'left' | 'unknown';
  readonly isAdmin: boolean;
  readonly tag?: string;
  readonly canDeleteMessages: boolean;
  readonly canBanUsers: boolean;
  readonly canPinMessages: boolean;
  readonly canInviteUsers: boolean;
  readonly canChangeInfo: boolean;
  readonly canManageTopics: boolean;
}

export interface ChatInfoDetail {
  readonly chatId: string;
  readonly kind: 'supergroup' | 'channel' | 'group' | 'unknown';
  readonly title?: string;
  readonly username?: string;
  readonly additionalUsernames?: readonly string[];
  readonly about?: string;
  readonly memberCount?: number;
  readonly onlineCount?: number;
  readonly adminsCount?: number;
  readonly slowmodeSeconds?: number;
  readonly isForum?: boolean;
  readonly participantsHidden?: boolean;
  readonly avatarPhotoId?: string;
  readonly groupStickerPackId?: string;
  readonly pinnedMessages: readonly ChatPinnedSummary[];
  readonly botPermissions: ChatBotPermissions;
}

export type EditOwnMessageResult =
  | { readonly status: 'edited'; readonly messageId: string; readonly editedAtSec: number; readonly unchanged?: boolean }
  | {
    readonly status: 'rejected';
    readonly reason: 'not_own_message' | 'unknown_message' | 'not_editable' | 'edit_time_expired' | 'message_not_found';
    readonly message: string;
  };

export type DeleteOwnMessageResult =
  | { readonly status: 'deleted'; readonly messageId: string }
  | {
    readonly status: 'rejected';
    readonly reason: 'not_own_message' | 'unknown_message' | 'delete_forbidden' | 'message_not_found';
    readonly message: string;
  };

export interface ForwardMessagesOptions {
  readonly dropAuthor?: boolean;
}

export interface ForwardedMessage {
  readonly messageId: string;
  readonly date: number;
}

export type ForwardMessagesResult =
  | { readonly status: 'forwarded'; readonly messages: readonly ForwardedMessage[] }
  | {
    readonly status: 'rejected';
    readonly reason: 'unknown_message' | 'forwards_restricted' | 'not_forwardable';
    readonly message: string;
  };

export interface ForwardSourceSnapshot {
  readonly content: RichTextNode[];
  readonly plainText: string;
  readonly attachments: ChatAttachment[];
  readonly sender?: ChatUser;
  readonly forwardInfo?: ChatForwardInfo;
  readonly linkPreviews?: ChatLinkPreview[];
}

export interface ChatPlatformHandlers {
  onEvent: (chatId: string, eventId: number, event: ChatEvent) => void;
  onTyping: (chatId: string, userId: string, isBot?: boolean) => void;
}

export interface ChatPlatform {
  readonly channelName: string;
  readonly botUserId: string;
  readonly botUsername?: string;
  start: (handlers: ChatPlatformHandlers) => Promise<void>;
  stop: () => Promise<void>;
  sendMessage: (
    chatId: string,
    text: string,
    replyToMessageId?: string,
    attachments?: SendMessageAttachment[],
  ) => Promise<{ messageId: string; date: number }>;
  sendSticker: (
    chatId: string,
    sticker: SendStickerTarget,
    replyToMessageId?: string,
    caption?: string,
  ) => Promise<{ messageId: string; date: number }>;
  setMessageReaction: (chatId: string, messageId: string, emoji: string | undefined) => Promise<void>;
  sendTypingAction: (chatId: string) => Promise<void>;
  setTypingPolling: (chatId: string, active: boolean) => void;
  downloadMessageMedia: (
    chatId: string,
    messageId: string,
    attachmentIndex?: number,
  ) => Promise<Buffer | undefined>;
  downloadWebPagePhoto?: (chatId: string, messageId: string) => Promise<Buffer | undefined>;
  downloadUserAvatar?: (userId: string, photoId: string) => Promise<Buffer | undefined>;
  downloadChatAvatar?: (chatId: string, photoId: string) => Promise<Buffer | undefined>;
  getCustomEmojiInfo?: (customEmojiIds: string[]) => Promise<CustomEmojiMedia[]>;
  fetchStickerPack?: (packId: string, knownHash?: number) => Promise<RemoteStickerPackFetchResult>;
  downloadPackSticker?: (packId: string, documentId: string, signal?: AbortSignal) => Promise<Buffer | undefined>;
  registerCommands?: (registration: PlatformCommandRegistration) => Promise<void>;
  banSpammer: (chatId: string, messageId: string) => Promise<BanSpammerResult>;
  listChatMembers?: (chatId: string, options?: ListChatMembersOptions) => Promise<ListChatMembersResult>;
  getUserProfile?: (
    chatId: string,
    query: UserProfileQuery,
    options?: { readonly maxPhotos?: number },
  ) => Promise<UserProfileDetail | null>;
  getChatInfo?: (chatId: string, options?: { readonly maxPinned?: number }) => Promise<ChatInfoDetail | null>;
  editOwnMessage?: (chatId: string, messageId: string, text: string) => Promise<EditOwnMessageResult>;
  deleteOwnMessage?: (chatId: string, messageId: string) => Promise<DeleteOwnMessageResult>;
  forwardMessages?: (
    chatId: string,
    messageIds: readonly string[],
    options?: ForwardMessagesOptions,
  ) => Promise<ForwardMessagesResult>;
}

export interface PlatformStore {
  messageExists: (chatId: string, messageId: string) => boolean;
  persistEvent: (event: ChatEvent) => { id: number; deduplicatedEcho: boolean };
  loadKnownChatIds: () => string[];
  loadTopMessageId: (chatId: string) => number | undefined;
  loadLatestEventContent: (chatId: string, messageId: string) => { content: RichTextNode[]; attachments: ChatAttachment[] } | undefined;
  loadForwardSource: (chatId: string, messageId: string) => ForwardSourceSnapshot | undefined;
  loadMessageLinkPreviews: (chatId: string, messageId: string) => ChatLinkPreview[] | undefined;
  loadLatestChatProfile: (chatId: string) => ChatProfile | undefined;
  loadPinnedMessage: (chatId: string, messageId: string) => ChatPinnedMessage | undefined;
  findModerationAuthor: (chatId: string, messageId: string) => { userId: string } | undefined;
  loadModerationMessageIds: (chatId: string, userId: string) => string[];
}
