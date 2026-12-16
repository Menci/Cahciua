import type { ChatReactionKey, RichTextNode } from '@cahciua/contracts';

// --- Platform types (shared by telegram layer and db schema for JSON columns) ---

export type TelegramEntityType =
  | 'bold'
  | 'italic'
  | 'underline'
  | 'strikethrough'
  | 'spoiler'
  | 'blockquote'
  | 'code'
  | 'pre'
  | 'mention'
  | 'hashtag'
  | 'cashtag'
  | 'bot_command'
  | 'url'
  | 'email'
  | 'phone_number'
  | 'bank_card'
  | 'text_link'
  | 'text_mention'
  | 'custom_emoji'
  | 'unknown';

export interface MessageEntity {
  type: TelegramEntityType;
  offset: number;
  length: number;
  url?: string;
  language?: string;
  collapsed?: boolean;
  customEmojiId?: string;
  userId?: string;

  // Resolved at ingress for custom_emoji entities. MTProto only returns the
  // document, so the pack title and short name are looked up alongside the
  // message and stored here; downstream code never re-resolves.
  customEmojiSetName?: string;
  customEmojiSetShortName?: string;
}

export interface ForwardInfo {
  fromUserId?: string;
  fromChatId?: string;
  fromMessageId?: number;
  sender?: TelegramUser;
  senderName?: string; // for hidden forwards (privacy-protected sender)
  date?: number;
}

export interface ReplyQuote {
  text: string;
  entities?: MessageEntity[];
}

export interface ExternalReplyInfo {
  origin: ForwardInfo;
  quote?: ReplyQuote;
  mediaType?: string;
}

export interface Attachment {
  type: 'photo' | 'sticker' | 'document' | 'video' | 'audio' | 'voice' | 'video_note' | 'animation';

  // Media re-downloads are keyed off (chatId, messageId); MTProto file
  // references expire, so no downloadable handle is stored here.
  // documentId is the immutable Telegram document ID (stickers and animations),
  // used for pack lookup matching and bot-side document reuse caching.
  documentId?: string;
  fileName?: string;
  mimeType?: string;

  // Dimensions
  width?: number;
  height?: number;
  duration?: number;

  // Content-addressed hash into `media_blobs` for the low-res WebP thumbnail.
  thumbnailHash?: string;

  // Sticker-specific
  emoji?: string;
  // Opaque InputStickerSetID pair used at ingress to resolve pack metadata
  // (stickerSetName and stickerSetShortName); neither leaves the Telegram
  // message layer.
  stickerSetId?: string;
  stickerSetAccessHash?: string;
  // Human-readable pack title, resolved at ingress before entering the pipeline.
  stickerSetName?: string;
  // Telegram API short name (used by InputStickerSetShortName); extracted on
  // ingress when present or resolved alongside stickerSetName (cleared if invalid).
  stickerSetShortName?: string;
  isAnimatedSticker?: boolean;
  isVideoSticker?: boolean;
  customEmojiId?: string;

  // Populated by MediaDescriber.enrichInboundMedia for animated horizontal strips or media errors.
  frameTimestamps?: number[];
  mediaError?: string;
}

// --- Telegram message types ---

export type TelegramMemberRole = 'creator' | 'admin';

export interface TelegramUser {
  id: string;
  firstName: string;
  lastName?: string;
  username?: string;
  isBot: boolean;
  tag?: string;
  role?: TelegramMemberRole;
  avatarPhotoId?: string;
  /**
   * Account-scoped MTProto access hash for the identity that observed this
   * user. It is only valid for that identity, so it must stay tied to the
   * ingress message and never be reused by another client.
   */
  accessHash?: string;
}

export interface SharedContact {
  phoneNumber: string;
  firstName: string;
  lastName: string;
  /** Free-form vCard body; senders frequently stuff promotional text here. */
  vcard: string;
  /** Telegram account the contact belongs to, or 0 for a bare phone entry. */
  userId: string;
}

export interface TelegramWebPageReady {
  kind: 'ready';
  id: string;
  url: string;
  displayUrl?: string;
  siteName?: string;
  title?: string;
  description?: string;
  author?: string;
  hasPhoto: boolean;
}

export type TelegramWebPage =
  | TelegramWebPageReady
  | { kind: 'pending'; id: string; url?: string }
  | { kind: 'empty'; id: string; url?: string };

export type TelegramReactionChange =
  | { reaction: ChatReactionKey; actor: TelegramUser; count?: undefined }
  | { reaction: ChatReactionKey; actor?: undefined; count: number };

export interface TelegramReactionUpdate {
  chatId: string;
  messageId: number;
  added: TelegramReactionChange[];
  removed: TelegramReactionChange[];
}

export interface TelegramMessage {
  messageId: number;
  chatId: string;
  sender?: TelegramUser;
  date: number;
  editDate?: number;
  text: string;
  entities?: MessageEntity[];
  richContent?: RichTextNode[];
  /**
   * True when Telegram truncated a live `RichMessage` (`richMessage.part`).
   * Resolved before enrichment/persistence and cleared on the final record.
   */
  richContentTruncated?: boolean;
  replyToMessageId?: number;
  replyToTopId?: number;
  replyQuote?: ReplyQuote;
  externalReply?: ExternalReplyInfo;
  forwardInfo?: ForwardInfo;
  mediaGroupId?: string;
  viaBotId?: string;
  attachments?: Attachment[];
  initialReactions?: TelegramReactionChange[];
  webPage?: TelegramWebPage;
  /**
   * A contact card shared as message media. Messengers deliver it as structured
   * fields rather than text, so it needs its own slot; folding it into `text`
   * would lose the distinction between the shared name, the number, and the
   * free-form vCard the sender attached.
   */
  contact?: SharedContact;
  source: 'bot' | 'userbot';

  // Service message fields (mutually exclusive with regular text content)
  newChatMembers?: TelegramUser[];
  leftChatMember?: TelegramUser;
  newChatTitle?: string;
  newChatPhoto?: boolean;
  newChatPhotoId?: string;
  deleteChatPhoto?: boolean;
  pinnedMessage?: { messageId: number };
}

export interface TelegramMessageEdit {
  messageId: number;
  chatId: string;
  sender?: TelegramUser;
  date: number;
  editDate: number;
  text: string;
  entities?: MessageEntity[];
  richContent?: RichTextNode[];
  richContentTruncated?: boolean;
  replyToMessageId?: number;
  attachments?: Attachment[];
  webPage?: TelegramWebPage;
  contact?: SharedContact;
}

export interface TelegramMessageDelete {
  messageIds: number[];
  chatId: string;
}
