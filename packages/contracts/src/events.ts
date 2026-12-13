export interface ChatUser {
  id: string;
  displayName: string;
  username?: string;
  isBot: boolean;
}

export type ChatAttachmentType =
  | 'photo'
  | 'sticker'
  | 'animation'
  | 'video'
  | 'video_note'
  | 'audio'
  | 'voice'
  | 'document';

export interface ChatAttachment {
  type: ChatAttachmentType;
  mimeType?: string;
  fileName?: string;
  width?: number;
  height?: number;
  duration?: number;
  thumbnailWebp?: string;
  animationHash?: string;
  stickerSetName?: string;
}

export interface ChatForwardInfo {
  sender?: ChatUser;
  senderName?: string;
  fromChatId?: string;
  fromUserId?: string;
}

export type RichTextNode =
  | { type: 'text'; text: string }
  | { type: 'code'; text: string }
  | { type: 'pre'; text: string; lang?: string }
  | { type: 'bold' | 'italic' | 'underline' | 'strike' | 'spoiler' | 'blockquote'; children: RichTextNode[] }
  | { type: 'link'; href: string; children: RichTextNode[] }
  | { type: 'mention'; uid?: string; children: RichTextNode[] }
  | { type: 'custom_emoji'; id: string; pack?: string; fallback: string }
  | { type: 'contact'; name: string; phone: string; uid?: string; vcard?: string };

export interface ChatExternalReply {
  origin: ChatForwardInfo;
  quote?: RichTextNode[];
  mediaType?: string;
}

export type ChatServiceAction =
  | { action: 'members_joined'; members: ChatUser[] }
  | { action: 'member_left'; member: ChatUser }
  | { action: 'chat_renamed'; newTitle: string }
  | { action: 'chat_photo_changed' }
  | { action: 'chat_photo_deleted' }
  | { action: 'message_pinned'; messageId: string };

export interface ChatMessagePayload {
  type: 'message';
  messageId: string;
  sender?: ChatUser;
  content: RichTextNode[];
  plainText: string;
  attachments: ChatAttachment[];
  replyToMessageId?: string;
  replyQuote?: RichTextNode[];
  externalReply?: ChatExternalReply;
  forwardInfo?: ChatForwardInfo;
  isSelfSent?: boolean;
}

export interface ChatEditPayload {
  type: 'edit';
  messageId: string;
  sender?: ChatUser;
  content: RichTextNode[];
  plainText: string;
  attachments: ChatAttachment[];
}

export interface ChatDeletePayload {
  type: 'delete';
  messageIds: string[];
}

export interface ChatServicePayload {
  type: 'service';
  actor?: ChatUser;
  action: ChatServiceAction;
}

export interface TaskCompletedPayload {
  type: 'task_completed';
  taskId: number;
  taskType: string;
  intention?: string;
  finalSummary: string;
  hasFullOutput: boolean;
}

export interface ToolCallPayload {
  type: 'tool_call';
  callId: string;
  name: string;
  args: string;
  result?: string;
}

export type ChatEventPayload =
  | ChatMessagePayload
  | ChatEditPayload
  | ChatDeletePayload
  | ChatServicePayload
  | TaskCompletedPayload
  | ToolCallPayload;

export type ChatEventType = ChatEventPayload['type'];

export interface ChatEvent<P extends ChatEventPayload = ChatEventPayload> {
  chatId: string;
  /** Local ingress timestamp captured before async transforms; ordering source of truth. */
  receivedAtMs: number;
  /** Platform server timestamp shown to the model. */
  timestampSec: number;
  /** Local UTC offset in minutes captured at ingress for rendered timestamps. */
  utcOffsetMin: number;
  payload: P;
}

export interface StoredChatEvent {
  id: number;
  event: ChatEvent;
}
