import type {
  ChatAttachment,
  ChatEvent,
  ChatLinkPreview,
  ChatPinnedMessage,
  ChatProfile,
  RichTextNode,
} from './events';
import type { CustomEmojiMedia } from './media';
import type { ResolvedPackSticker, StickerMediaFormat, StickerPackSticker } from './sticker-packs';

export interface SendMessageAttachment {
  path: string;
  type: 'photo' | 'document' | 'video' | 'audio' | 'voice' | 'animation' | 'video_note';
  fileName?: string;
}

export type StickerOrAnimationAttachment = ChatAttachment & { type: 'sticker' | 'animation' };

export type SendStickerTarget =
  | {
    readonly kind: 'message';
    readonly sourceMessageId: string;
    readonly attachment: StickerOrAnimationAttachment;
  }
  | ({ readonly kind: 'pack' } & ResolvedPackSticker);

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
  downloadMessageMedia: (chatId: string, messageId: string) => Promise<Buffer | undefined>;
  downloadWebPagePhoto?: (chatId: string, messageId: string) => Promise<Buffer | undefined>;
  downloadUserAvatar?: (userId: string, photoId: string) => Promise<Buffer | undefined>;
  downloadChatAvatar?: (chatId: string, photoId: string) => Promise<Buffer | undefined>;
  getCustomEmojiInfo?: (customEmojiIds: string[]) => Promise<CustomEmojiMedia[]>;
  fetchStickerPack?: (packId: string, knownHash?: number) => Promise<RemoteStickerPackFetchResult>;
  getMessageLinkPrefix?: (chatId: string) => string | undefined;
  registerCommands?: (registration: PlatformCommandRegistration) => Promise<void>;
  banSpammer: (chatId: string, messageId: string) => Promise<BanSpammerResult>;
}

export interface PlatformArchiveUser {
  id: string;
  firstName: string;
  lastName?: string;
  username?: string;
  isBot: boolean;
}

export interface PlatformArchiveMessage {
  chatId: string;
  messageId: string;
  sender?: PlatformArchiveUser;
  date: number;
  editDate?: number;
  text?: string;
  replyToMessageId?: string;
  attachments?: unknown[];
  raw: unknown;
}

export interface PlatformArchiveMessageEdit {
  chatId: string;
  messageId: string;
  sender?: PlatformArchiveUser;
  editDate: number;
  text?: string;
  attachments?: unknown[];
  raw: unknown;
}

export interface PlatformArchiveMessageDelete {
  chatId: string;
  messageIds: string[];
  receivedAtMs: number;
}

export interface PlatformStore {
  inTransaction: <T>(fn: () => T) => T;
  messageExists: (chatId: string, messageId: string) => boolean;
  persistMessage: (msg: PlatformArchiveMessage, options?: { synthetic?: boolean }) => void;
  persistMessageEdit: (edit: PlatformArchiveMessageEdit) => void;
  persistMessageDelete: (del: PlatformArchiveMessageDelete) => void;
  persistEvent: (event: ChatEvent) => { id: number; deduplicatedEcho: boolean };
  loadKnownChatIds: () => string[];
  loadArchivedTopMessageId: (chatId: string) => number | undefined;
  loadLatestEventContent: (chatId: string, messageId: string) => { content: RichTextNode[]; attachments: ChatAttachment[] } | undefined;
  loadMessageLinkPreviews: (chatId: string, messageId: string) => ChatLinkPreview[] | undefined;
  loadLatestChatProfile: (chatId: string) => ChatProfile | undefined;
  loadPinnedMessage: (chatId: string, messageId: string) => ChatPinnedMessage | undefined;
  findModerationAuthor: (chatId: string, messageId: string) => { userId: string } | undefined;
  loadModerationMessageIds: (chatId: string, userId: string) => string[];
}
