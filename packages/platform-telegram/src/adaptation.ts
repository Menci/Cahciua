import { appendRichTextNodes } from '@cahciua/contracts';
import type {
  ChatAttachment,
  ChatDeletePayload,
  ChatEditPayload,
  ChatEvent,
  ChatExternalReply,
  ChatForwardInfo,
  ChatLinkPreview,
  ChatMessageEnrichPayload,
  ChatMessagePayload,
  ChatPinnedMessage,
  ChatReactionChange,
  ChatReactionPayload,
  ChatServiceAction,
  ChatServicePayload,
  ChatUser,
  RichTextNode,
} from '@cahciua/contracts';

import type {
  IngressMetadata,
  IngressTelegramMessage,
  IngressTelegramMessageDelete,
  IngressTelegramMessageEdit,
  IngressTelegramReactionUpdate,
} from './ingress-meta';
import type {
  Attachment,
  ExternalReplyInfo,
  ForwardInfo,
  MessageEntity,
  SharedContact,
  TelegramMessage,
  TelegramReactionChange,
  TelegramUser,
} from './message';

export const adaptUser = (user: TelegramUser): ChatUser => {
  const name = [user.firstName, user.lastName].filter(Boolean).join(' ');
  return {
    id: user.id,
    displayName: name !== '' ? name : (user.username ?? user.id),
    ...(user.username ? { username: user.username } : {}),
    isBot: user.isBot,
    ...(user.rank ? { rank: user.rank } : {}),
    ...(user.role ? { role: user.role } : {}),
    ...(user.avatarPhotoId ? { avatarPhotoId: user.avatarPhotoId } : {}),
  };
};

const adaptAttachments = (attachments?: Attachment[]): ChatAttachment[] => {
  if (!attachments || attachments.length === 0) return [];
  return attachments.map(({
    type,
    mimeType,
    fileName,
    width,
    height,
    duration,
    thumbnailWebp,
    frameTimestamps,
    mediaError,
    stickerSetName,
    stickerSetShortName,
    documentId,
    emoji,
  }) => ({
    type,
    ...(mimeType ? { mimeType } : {}),
    ...(fileName ? { fileName } : {}),
    ...(width != null ? { width } : {}),
    ...(height != null ? { height } : {}),
    ...(duration != null ? { duration } : {}),
    ...(thumbnailWebp ? { thumbnailWebp } : {}),
    ...(frameTimestamps && frameTimestamps.length > 0 ? { frameTimestamps } : {}),
    ...(mediaError ? { mediaError } : {}),
    ...(stickerSetName ? { stickerSetName } : {}),
    ...(stickerSetShortName ? { stickerSetShortName } : {}),
    ...(documentId ? { documentId } : {}),
    ...(emoji ? { emoji } : {}),
  }));
};

const adaptForwardInfo = (info?: ForwardInfo): ChatForwardInfo | undefined => {
  if (!info) return undefined;
  return {
    ...(info.fromUserId ? { fromUserId: info.fromUserId } : {}),
    ...(info.fromChatId ? { fromChatId: info.fromChatId } : {}),
    ...(info.sender ? { sender: adaptUser(info.sender) } : {}),
    ...(info.senderName ? { senderName: info.senderName } : {}),
  };
};

const wrapEntityNodes = (
  entity: MessageEntity,
  rawText: string,
  children: RichTextNode[],
): RichTextNode[] => {
  const requireField = <T>(value: T | undefined, field: string): T => {
    if (value === undefined) throw new Error(`Telegram ${entity.type} entity has no ${field}`);
    return value;
  };
  switch (entity.type) {
  case 'code':
    return [{ type: 'code', text: rawText }];
  case 'pre':
    return [{
      type: 'pre',
      text: rawText,
      ...(entity.language ? { lang: entity.language } : {}),
    }];
  case 'bold':
  case 'italic':
  case 'underline':
  case 'spoiler':
    return [{ type: entity.type, children }];
  case 'blockquote':
    return [{
      type: 'blockquote',
      ...(entity.collapsed ? { expandable: true } : {}),
      children,
    }];
  case 'strikethrough':
    return [{ type: 'strike', children }];
  case 'text_link': {
    const href = requireField(entity.url, 'url');
    return href === rawText ? children : [{ type: 'link', href, children }];
  }
  case 'text_mention':
    return [{
      type: 'link',
      href: `tg://user?id=${requireField(entity.userId, 'userId')}`,
      children,
    }];
  case 'custom_emoji':
    return [{
      type: 'custom_emoji',
      id: requireField(entity.customEmojiId, 'customEmojiId'),
      ...(entity.customEmojiSetName ? { pack: entity.customEmojiSetName } : {}),
      ...(entity.customEmojiSetShortName ? { packId: entity.customEmojiSetShortName } : {}),
      fallback: rawText,
    }];
  default:
    return children;
  }
};

const buildRichTextSpan = (
  text: string,
  entities: MessageEntity[],
  start: number,
  end: number,
): RichTextNode[] => {
  const out: RichTextNode[] = [];
  let pos = start;
  let i = 0;

  while (i < entities.length) {
    const entity = entities[i]!;
    const eStart = entity.offset;
    const eEnd = entity.offset + entity.length;
    if (eStart < start || eEnd > end) {
      i++;
      continue;
    }
    if (eStart > pos) appendRichTextNodes(out, [{ type: 'text', text: text.slice(pos, eStart) }]);

    const childEntities: MessageEntity[] = [];
    let j = i + 1;
    while (j < entities.length && entities[j]!.offset < eEnd) {
      if (entities[j]!.offset + entities[j]!.length <= eEnd)
        childEntities.push(entities[j]!);
      j++;
    }

    const rawText = text.slice(eStart, eEnd);
    const children: RichTextNode[] = childEntities.length > 0
      ? buildRichTextSpan(text, childEntities, eStart, eEnd)
      : (rawText.length > 0 ? [{ type: 'text', text: rawText }] : []);
    appendRichTextNodes(out, wrapEntityNodes(entity, rawText, children));
    pos = eEnd;
    i = j;
  }

  if (pos < end) appendRichTextNodes(out, [{ type: 'text', text: text.slice(pos, end) }]);
  return out;
};

const entitiesToRichText = (
  text: string,
  entities?: MessageEntity[],
): { content: RichTextNode[]; plainText: string } => {
  if (text === '') return { content: [], plainText: '' };
  if (!entities || entities.length === 0)
    return { content: [{ type: 'text', text }], plainText: text };
  const sorted = [...entities].sort((a, b) => a.offset - b.offset || b.length - a.length);
  return { content: buildRichTextSpan(text, sorted, 0, text.length), plainText: text };
};

const contactToRichText = (contact: SharedContact): { content: RichTextNode[]; plainText: string } => {
  const name = [contact.firstName, contact.lastName].filter(Boolean).join(' ').trim();
  const displayName = name !== '' ? name : contact.phoneNumber;
  return {
    content: [{
      type: 'contact',
      name: displayName,
      phone: contact.phoneNumber,
      ...(contact.userId !== '0' ? { uid: contact.userId } : {}),
      ...(contact.vcard ? { vcard: contact.vcard } : {}),
    }],
    plainText: [displayName, contact.phoneNumber, contact.vcard].filter(Boolean).join(' '),
  };
};

export const adaptMessageContent = (msg: {
  contact?: SharedContact;
  richContent?: RichTextNode[];
  text: string;
  entities?: MessageEntity[];
}): { content: RichTextNode[]; plainText: string } => {
  if (msg.contact) return contactToRichText(msg.contact);
  if (msg.richContent) return { content: msg.richContent, plainText: msg.text };
  return entitiesToRichText(msg.text, msg.entities);
};

const adaptExternalReply = (reply?: ExternalReplyInfo): ChatExternalReply | undefined => {
  if (!reply) return undefined;
  const origin = adaptForwardInfo(reply.origin) ?? {};
  const quote = reply.quote ? entitiesToRichText(reply.quote.text, reply.quote.entities).content : [];
  if (Object.keys(origin).length === 0 && quote.length === 0 && !reply.mediaType) return undefined;
  return {
    origin,
    ...(quote.length > 0 ? { quote } : {}),
    ...(reply.mediaType ? { mediaType: reply.mediaType } : {}),
  };
};

const adaptReactionChanges = (changes: readonly TelegramReactionChange[]): ChatReactionChange[] =>
  changes.map(change => {
    const reaction = change.reaction.kind === 'custom_emoji'
      ? { kind: 'custom_emoji' as const, customEmoji: { ...change.reaction.customEmoji } }
      : { kind: 'emoji' as const, emoji: change.reaction.emoji };
    return change.actor
      ? { reaction, actor: adaptUser(change.actor) }
      : { reaction, count: change.count };
  });

export const adaptMessage = (
  msg: IngressTelegramMessage,
  linkPreviews?: ChatLinkPreview[],
): ChatEvent<ChatMessagePayload> => {
  const rendered = adaptMessageContent(msg);
  const replyQuote = msg.replyQuote ? entitiesToRichText(msg.replyQuote.text, msg.replyQuote.entities).content : [];
  const externalReply = adaptExternalReply(msg.externalReply);
  const forwardInfo = adaptForwardInfo(msg.forwardInfo);

  return {
    chatId: msg.chatId,
    receivedAtMs: msg.receivedAtMs,
    timestampSec: msg.date,
    utcOffsetMin: msg.utcOffsetMin,
    payload: {
      type: 'message',
      messageId: String(msg.messageId),
      ...(msg.sender ? { sender: adaptUser(msg.sender) } : {}),
      content: rendered.content,
      plainText: rendered.plainText,
      attachments: adaptAttachments(msg.attachments),
      ...(linkPreviews && linkPreviews.length > 0 ? { linkPreviews } : {}),
      ...(msg.replyToMessageId != null ? { replyToMessageId: String(msg.replyToMessageId) } : {}),
      ...(replyQuote.length > 0 ? { replyQuote } : {}),
      ...(externalReply ? { externalReply } : {}),
      ...(forwardInfo ? { forwardInfo } : {}),
      ...(msg.mediaGroupId ? { mediaGroupId: msg.mediaGroupId } : {}),
      ...(msg.initialReactions ? { initialReactions: adaptReactionChanges(msg.initialReactions) } : {}),
    },
  };
};

export const adaptEdit = (
  edit: IngressTelegramMessageEdit,
  linkPreviews?: ChatLinkPreview[],
): ChatEvent<ChatEditPayload> => {
  const rendered = adaptMessageContent(edit);
  return {
    chatId: edit.chatId,
    receivedAtMs: edit.receivedAtMs,
    timestampSec: edit.editDate,
    utcOffsetMin: edit.utcOffsetMin,
    payload: {
      type: 'edit',
      messageId: String(edit.messageId),
      ...(edit.sender ? { sender: adaptUser(edit.sender) } : {}),
      content: rendered.content,
      plainText: rendered.plainText,
      attachments: adaptAttachments(edit.attachments),
      ...(linkPreviews && linkPreviews.length > 0 ? { linkPreviews } : {}),
    },
  };
};

export const adaptDelete = (del: IngressTelegramMessageDelete): ChatEvent<ChatDeletePayload> => ({
  chatId: del.chatId,
  receivedAtMs: del.receivedAtMs,
  timestampSec: Math.floor(del.receivedAtMs / 1000),
  utcOffsetMin: del.utcOffsetMin,
  payload: {
    type: 'delete',
    messageIds: del.messageIds.map(String),
  },
});

export const adaptReaction = (
  update: IngressTelegramReactionUpdate,
): ChatEvent<ChatReactionPayload> => ({
  chatId: update.chatId,
  receivedAtMs: update.receivedAtMs,
  timestampSec: Math.floor(update.receivedAtMs / 1000),
  utcOffsetMin: update.utcOffsetMin,
  payload: {
    type: 'reaction',
    messageId: String(update.messageId),
    added: adaptReactionChanges(update.added),
    removed: adaptReactionChanges(update.removed),
  },
});

export const adaptMessageEnrich = (
  input: IngressMetadata & { chatId: string; messageId: string; linkPreviews: ChatLinkPreview[] },
): ChatEvent<ChatMessageEnrichPayload> => ({
  chatId: input.chatId,
  receivedAtMs: input.receivedAtMs,
  timestampSec: Math.floor(input.receivedAtMs / 1000),
  utcOffsetMin: input.utcOffsetMin,
  payload: {
    type: 'message_enrich',
    messageId: input.messageId,
    linkPreviews: input.linkPreviews,
  },
});

export const adaptPinnedMessage = (msg: TelegramMessage): ChatPinnedMessage => {
  const rendered = adaptMessageContent(msg);
  return {
    messageId: String(msg.messageId),
    ...(msg.sender ? { sender: adaptUser(msg.sender) } : {}),
    plainText: rendered.plainText,
    timestampSec: msg.date,
  };
};

export const adaptServiceEvent = (msg: IngressTelegramMessage): ChatEvent<ChatServicePayload> | null => {
  let action: ChatServiceAction | null = null;
  if (msg.newChatMembers && msg.newChatMembers.length > 0)
    action = { action: 'members_joined', members: msg.newChatMembers.map(adaptUser) };
  else if (msg.leftChatMember)
    action = { action: 'member_left', member: adaptUser(msg.leftChatMember) };

  if (!action) return null;

  return {
    chatId: msg.chatId,
    receivedAtMs: msg.receivedAtMs,
    timestampSec: msg.date,
    utcOffsetMin: msg.utcOffsetMin,
    payload: {
      type: 'service',
      ...(msg.sender ? { actor: adaptUser(msg.sender) } : {}),
      action,
    },
  };
};
