import { reactionKeyId } from '@cahciua/contracts';
import type { ChatReactionKey, RichTextNode } from '@cahciua/contracts';
import { Api } from 'teleproto';

import { parseRichMessage } from './rich-message';
import type {
  Attachment,
  ExternalReplyInfo,
  ForwardInfo,
  MessageEntity,
  ReplyQuote,
  SharedContact,
  TelegramEntityType,
  TelegramMessage,
  TelegramMessageDelete,
  TelegramMessageEdit,
  TelegramReactionChange,
  TelegramUser,
  TelegramWebPage,
} from './types';

export type TeleprotoEntityMap = ReadonlyMap<string, unknown>;

export const peerIdString = (peer: Api.TypePeer | undefined): string | undefined => {
  if (!peer) return undefined;
  if (peer instanceof Api.PeerUser) return String(peer.userId);
  if (peer instanceof Api.PeerChat) return `-${peer.chatId}`;
  if (peer instanceof Api.PeerChannel) return `-100${peer.channelId}`;
  return undefined;
};

const userToTelegramUser = (user: Api.User | Api.UserEmpty | undefined): TelegramUser | undefined => {
  if (!user) return undefined;
  const name = user instanceof Api.User ? user.username : undefined;
  const avatarPhotoId = user instanceof Api.User && user.photo instanceof Api.UserProfilePhoto
    ? String(user.photo.photoId)
    : undefined;
  return {
    id: String(user.id),
    firstName: user instanceof Api.User ? user.firstName ?? '' : '',
    lastName: user instanceof Api.User ? (user.lastName ?? undefined) : undefined,
    username: name,
    isBot: user instanceof Api.User && user.bot === true,
    ...(avatarPhotoId ? { avatarPhotoId } : {}),
    accessHash: user instanceof Api.User && user.accessHash != null ? String(user.accessHash) : undefined,
  };
};

const entityToTelegramSender = (entity: unknown, fallbackId: string): TelegramUser | undefined => {
  if (entity instanceof Api.User || entity instanceof Api.UserEmpty) return userToTelegramUser(entity);
  if (entity instanceof Api.Channel) {
    return {
      id: fallbackId,
      firstName: entity.title,
      ...(entity.username ? { username: entity.username } : {}),
      isBot: false,
    };
  }
  if (entity instanceof Api.Chat) {
    return {
      id: fallbackId,
      firstName: entity.title,
      isBot: false,
    };
  }
  return undefined;
};

export const resolveSender = (
  message: Api.Message | Api.MessageService,
  entities?: TeleprotoEntityMap,
): TelegramUser | undefined => {
  const sender = message.sender;
  let resolved: TelegramUser | undefined;
  if (sender instanceof Api.User || sender instanceof Api.UserEmpty) {
    resolved = userToTelegramUser(sender);
  } else if (sender instanceof Api.Chat || sender instanceof Api.Channel) {
    const id = peerIdString(message.fromId) ?? String(sender.id);
    resolved = entityToTelegramSender(sender, id);
  } else {
    const fromKey = peerIdString(message.fromId);
    if (fromKey && entities) resolved = entityToTelegramSender(entities.get(fromKey), fromKey);
  }
  if (!resolved || !(message instanceof Api.Message)) return resolved;
  // `teleproto` deserializes Telegram's member tag as `Message.fromRank` at runtime
  // (`tl/generated/schema.js`), while `CustomMessage` in `tl/custom/message.d.ts` omits it.
  const fromRank = (message as { fromRank?: unknown }).fromRank;
  return typeof fromRank === 'string' && fromRank !== '' ? { ...resolved, tag: fromRank } : resolved;
};

const resolvePeerUser = (peer: Api.TypePeer | undefined): TelegramUser | undefined => {
  if (peer instanceof Api.PeerUser) return { id: String(peer.userId), firstName: '', isBot: false };
  return undefined;
};

const resolvePeerSender = (
  peer: Api.TypePeer,
  entities?: TeleprotoEntityMap,
  fallbackEntities?: TeleprotoEntityMap,
): TelegramUser => {
  const key = peerIdString(peer)!;
  const entity = entities?.get(key) ?? fallbackEntities?.get(key);
  return entityToTelegramSender(entity, key) ?? { id: key, firstName: '', isBot: false };
};

const convertReactionKey = (reaction: Api.TypeReaction): ChatReactionKey | undefined => {
  if (reaction instanceof Api.ReactionEmoji && reaction.emoticon !== '')
    return { kind: 'emoji', emoji: reaction.emoticon };
  if (reaction instanceof Api.ReactionCustomEmoji)
    return { kind: 'custom_emoji', customEmoji: { id: String(reaction.documentId) } };
  return undefined;
};

export const extractTelegramReactions = (
  reactions: Api.TypeMessageReactions | undefined,
  entities?: TeleprotoEntityMap,
  fallbackEntities?: TeleprotoEntityMap,
): TelegramReactionChange[] => {
  if (!reactions) return [];

  const entries: TelegramReactionChange[] = [];
  const recentCounts = new Map<string, number>();

  for (const peerReaction of reactions.recentReactions ?? []) {
    const key = convertReactionKey(peerReaction.reaction);
    if (!key) continue;
    const actor = resolvePeerSender(peerReaction.peerId, entities, fallbackEntities);
    const id = reactionKeyId(key);
    recentCounts.set(id, (recentCounts.get(id) ?? 0) + 1);
    entries.push({ reaction: key, actor });
  }

  for (const result of reactions.results) {
    const key = convertReactionKey(result.reaction);
    if (!key) continue;
    const id = reactionKeyId(key);
    const remaining = result.count - (recentCounts.get(id) ?? 0);
    if (remaining > 0)
      entries.push({ reaction: key, count: remaining });
  }

  return entries;
};

const ENTITY_TYPES = new Map<string, TelegramEntityType>([
  ['MessageEntityBold', 'bold'],
  ['MessageEntityItalic', 'italic'],
  ['MessageEntityUnderline', 'underline'],
  ['MessageEntityStrike', 'strikethrough'],
  ['MessageEntitySpoiler', 'spoiler'],
  ['MessageEntityBlockquote', 'blockquote'],
  ['MessageEntityCode', 'code'],
  ['MessageEntityPre', 'pre'],
  ['MessageEntityMention', 'mention'],
  ['MessageEntityHashtag', 'hashtag'],
  ['MessageEntityCashtag', 'cashtag'],
  ['MessageEntityBotCommand', 'bot_command'],
  ['MessageEntityUrl', 'url'],
  ['MessageEntityEmail', 'email'],
  ['MessageEntityPhone', 'phone_number'],
  ['MessageEntityBankCard', 'bank_card'],
  ['MessageEntityTextUrl', 'text_link'],
  ['MessageEntityMentionName', 'text_mention'],
  ['MessageEntityCustomEmoji', 'custom_emoji'],
]);

export const convertEntities = (entities: Api.TypeMessageEntity[] | undefined): MessageEntity[] | undefined => {
  if (!entities || entities.length === 0) return undefined;
  return entities.map(entity => {
    const result: MessageEntity = {
      type: ENTITY_TYPES.get(entity.className) ?? 'unknown',
      offset: entity.offset,
      length: entity.length,
    };
    if (entity instanceof Api.MessageEntityTextUrl) result.url = entity.url;
    if (entity instanceof Api.MessageEntityPre && entity.language) result.language = entity.language;
    if (entity instanceof Api.MessageEntityBlockquote && entity.collapsed) result.collapsed = true;
    if (entity instanceof Api.MessageEntityMentionName) result.userId = String(entity.userId);
    if (entity instanceof Api.MessageEntityCustomEmoji) result.customEmojiId = String(entity.documentId);
    return result;
  });
};

const photoToAttachment = (media: Api.MessageMediaPhoto): Attachment | undefined => {
  const photo = media.photo;
  if (!(photo instanceof Api.Photo)) return undefined;
  const sizes = photo.sizes.filter(
    (size): size is Api.PhotoSize | Api.PhotoSizeProgressive =>
      size instanceof Api.PhotoSize || size instanceof Api.PhotoSizeProgressive,
  );
  const largest = sizes.sort((a, b) => b.w * b.h - a.w * a.h)[0];
  return {
    type: 'photo',
    ...(largest ? { width: largest.w, height: largest.h } : {}),
  };
};

const documentAttribute = <T extends Api.TypeDocumentAttribute>(document: Api.Document, type: new (...args: never[]) => T): T | undefined =>
  document.attributes.find((attribute): attribute is T => attribute instanceof type);

type DocumentAttachmentType = Exclude<Attachment['type'], 'photo'>;

const classifyDocumentMedia = (media: Api.MessageMediaDocument, document: Api.Document): DocumentAttachmentType => {
  if (media.voice) return 'voice';
  if (media.round) return 'video_note';
  if (documentAttribute(document, Api.DocumentAttributeSticker) || documentAttribute(document, Api.DocumentAttributeCustomEmoji)) return 'sticker';
  if (documentAttribute(document, Api.DocumentAttributeAnimated)) return 'animation';
  if (documentAttribute(document, Api.DocumentAttributeAudio)) return 'audio';
  if (documentAttribute(document, Api.DocumentAttributeVideo)) return 'video';
  return 'document';
};

const documentToAttachment = (media: Api.MessageMediaDocument): Attachment | undefined => {
  const document = media.document;
  if (!(document instanceof Api.Document)) return undefined;
  const fileName = documentAttribute(document, Api.DocumentAttributeFilename)?.fileName;
  const mimeType = document.mimeType === '' ? undefined : document.mimeType;
  const base = { fileName, mimeType };
  const type = classifyDocumentMedia(media, document);
  switch (type) {
  case 'voice': {
    const audio = documentAttribute(document, Api.DocumentAttributeAudio);
    return {
      type,
      ...(audio ? { duration: Math.round(audio.duration) } : {}),
      ...base,
    };
  }
  case 'video_note': {
    const video = documentAttribute(document, Api.DocumentAttributeVideo);
    return {
      type,
      ...(video ? { width: video.w, height: video.h, duration: Math.round(video.duration) } : {}),
      ...base,
    };
  }
  case 'sticker': {
    const sticker = documentAttribute(document, Api.DocumentAttributeSticker);
    const customEmoji = documentAttribute(document, Api.DocumentAttributeCustomEmoji);
    const video = documentAttribute(document, Api.DocumentAttributeVideo);
    const size = video ?? documentAttribute(document, Api.DocumentAttributeImageSize);
    const stickerSet = sticker?.stickerset ?? customEmoji?.stickerset;
    return {
      type,
      documentId: String(document.id),
      ...(size ? { width: size.w, height: size.h } : {}),
      ...(video ? { duration: Math.round(video.duration) } : {}),
      emoji: sticker?.alt ?? customEmoji?.alt,
      isAnimatedSticker: mimeType === 'application/x-tgsticker',
      isVideoSticker: mimeType === 'video/webm',
      ...(stickerSet instanceof Api.InputStickerSetID
        ? { stickerSetId: String(stickerSet.id), stickerSetAccessHash: String(stickerSet.accessHash) }
        : stickerSet instanceof Api.InputStickerSetShortName
          ? { stickerSetShortName: stickerSet.shortName }
          : {}),
      ...(customEmoji ? { customEmojiId: String(document.id) } : {}),
      ...base,
    };
  }
  case 'animation': {
    const video = documentAttribute(document, Api.DocumentAttributeVideo);
    return {
      type,
      documentId: String(document.id),
      ...(video ? { width: video.w, height: video.h, duration: Math.round(video.duration) } : {}),
      ...base,
    };
  }
  case 'audio': {
    const audio = documentAttribute(document, Api.DocumentAttributeAudio)!;
    return { type, duration: Math.round(audio.duration), ...base };
  }
  case 'video': {
    const video = documentAttribute(document, Api.DocumentAttributeVideo)!;
    return { type, width: video.w, height: video.h, duration: Math.round(video.duration), ...base };
  }
  case 'document':
    return { type, ...base };
  }
};

interface ContentResult {
  text: string;
  entities?: MessageEntity[];
  richContent?: RichTextNode[];
  richContentTruncated?: boolean;
  attachments?: Attachment[];
}

const convertMedia = (media: Api.TypeMessageMedia | undefined): Attachment[] | undefined => {
  if (!media) return undefined;
  if (media instanceof Api.MessageMediaPhoto) {
    const att = photoToAttachment(media);
    return att ? [att] : undefined;
  }
  if (media instanceof Api.MessageMediaDocument) {
    const att = documentToAttachment(media);
    return att ? [att] : undefined;
  }
  return undefined;
};

const describeReplyMedia = (media: Api.TypeMessageMedia | undefined): string | undefined => {
  if (!media || media instanceof Api.MessageMediaEmpty) return undefined;
  if (media instanceof Api.MessageMediaPhoto) return 'photo';
  if (media instanceof Api.MessageMediaDocument) {
    return media.document instanceof Api.Document
      ? classifyDocumentMedia(media, media.document)
      : 'document';
  }
  if (media instanceof Api.MessageMediaContact) return 'contact';
  if (media instanceof Api.MessageMediaPoll) return 'poll';
  if (media instanceof Api.MessageMediaWebPage) return 'webpage';
  if (media instanceof Api.MessageMediaGiveaway || media instanceof Api.MessageMediaGiveawayResults) return 'giveaway';
  if (media instanceof Api.MessageMediaStory) return 'story';
  return undefined;
};

/**
 * A shared contact carries no text, so a message whose media is a contact used
 * to adapt into an empty body and reach the model as a bare empty element.
 * Keep the card's fields instead: the name and vCard are where solicitation
 * text goes, and the phone number is what makes the card actionable.
 */
const convertContact = (media: Api.MessageMediaContact): SharedContact => ({
  phoneNumber: media.phoneNumber,
  firstName: media.firstName,
  lastName: media.lastName,
  vcard: media.vcard,
  userId: String(media.userId),
});

export const convertWebPage = (webpage: Api.TypeWebPage): TelegramWebPage | undefined => {
  if (webpage instanceof Api.WebPage) {
    const hasPhoto = webpage.photo instanceof Api.Photo;
    return {
      kind: 'ready',
      id: String(webpage.id),
      url: webpage.url,
      ...(webpage.displayUrl ? { displayUrl: webpage.displayUrl } : {}),
      ...(webpage.siteName ? { siteName: webpage.siteName } : {}),
      ...(webpage.title ? { title: webpage.title } : {}),
      ...(webpage.description ? { description: webpage.description } : {}),
      ...(webpage.author ? { author: webpage.author } : {}),
      hasPhoto,
    };
  }
  if (webpage instanceof Api.WebPagePending) {
    return {
      kind: 'pending',
      id: String(webpage.id),
      ...(webpage.url ? { url: webpage.url } : {}),
    };
  }
  if (webpage instanceof Api.WebPageEmpty) {
    return {
      kind: 'empty',
      id: String(webpage.id),
      ...(webpage.url ? { url: webpage.url } : {}),
    };
  }
  return undefined;
};

const extractMessageWebPage = (media: Api.TypeMessageMedia | undefined): TelegramWebPage | undefined =>
  media instanceof Api.MessageMediaWebPage ? convertWebPage(media.webpage) : undefined;

const convertContent = (message: Api.Message): ContentResult => {
  const attachments = convertMedia(message.media);
  if (message.richMessage instanceof Api.RichMessage && (message.richMessage.blocks.length > 0 || message.richMessage.part === true)) {
    const rich = parseRichMessage(message.richMessage);
    return {
      text: rich.plainText,
      richContent: rich.content,
      ...(message.richMessage.part === true ? { richContentTruncated: true } : {}),
      ...(attachments ? { attachments } : {}),
    };
  }
  return {
    text: message.message,
    entities: convertEntities(message.entities),
    ...(attachments ? { attachments } : {}),
  };
};

const populateOriginFromPeer = (
  info: ForwardInfo,
  peer: Api.TypePeer,
  entities: TeleprotoEntityMap | undefined,
  fallbackUser?: unknown,
): void => {
  const key = peerIdString(peer)!;
  const resolved = entities?.get(key) ?? fallbackUser;
  const sender = entityToTelegramSender(resolved, key);
  if (peer instanceof Api.PeerUser) {
    info.fromUserId = key;
    info.sender = sender ?? resolvePeerUser(peer);
  } else {
    info.fromChatId = key;
    if (sender) info.sender = sender;
  }
};

const convertForwardHeader = (
  header: Api.TypeMessageFwdHeader,
  entities: TeleprotoEntityMap | undefined,
  fallbackSender?: unknown,
): ForwardInfo => {
  const info: ForwardInfo = { date: header.date };
  if (header.fromId) populateOriginFromPeer(info, header.fromId, entities, fallbackSender);
  if (header.channelPost) info.fromMessageId = header.channelPost;
  if (header.fromName) info.senderName = header.fromName;
  else if (!info.sender && header.postAuthor) info.senderName = header.postAuthor;
  return info;
};

const convertForwardInfo = (message: Api.Message, entities: TeleprotoEntityMap | undefined): ForwardInfo | undefined => {
  if (!message.fwdFrom) return undefined;
  return convertForwardHeader(message.fwdFrom, entities, message.forward?.sender);
};

const convertReply = (
  replyTo: Api.TypeMessageReplyHeader | undefined,
  chatId: string,
  entities: TeleprotoEntityMap | undefined,
): {
  replyToMessageId?: number;
  replyToTopId?: number;
  replyQuote?: ReplyQuote;
  externalReply?: ExternalReplyInfo;
} => {
  if (!replyTo) return {};
  if (replyTo instanceof Api.MessageReplyStoryHeader) {
    const origin: ForwardInfo = {};
    populateOriginFromPeer(origin, replyTo.peer, entities);
    return { externalReply: { origin, mediaType: 'story' } };
  }

  const quote: ReplyQuote | undefined = replyTo.quoteText
    ? { text: replyTo.quoteText, entities: convertEntities(replyTo.quoteEntities) }
    : undefined;
  const replyPeerId = peerIdString(replyTo.replyToPeerId);
  const isExternal = replyTo.replyFrom != null || (replyPeerId != null && replyPeerId !== chatId);

  if (!isExternal) {
    return {
      ...(replyTo.replyToMsgId != null ? { replyToMessageId: replyTo.replyToMsgId } : {}),
      ...(replyTo.replyToTopId != null ? { replyToTopId: replyTo.replyToTopId } : {}),
      ...(quote ? { replyQuote: quote } : {}),
    };
  }

  // Cross-chat replies carry their source in `replyFrom` and/or an external
  // `replyToPeerId`; their message ID belongs to that external peer and must
  // never be exposed as an in-chat `replyToMessageId`.
  const origin: ForwardInfo = replyTo.replyFrom
    ? convertForwardHeader(replyTo.replyFrom, entities)
    : {};
  if (!origin.fromUserId && !origin.fromChatId && replyTo.replyToPeerId)
    populateOriginFromPeer(origin, replyTo.replyToPeerId, entities);
  if (origin.fromMessageId == null && replyTo.replyToMsgId != null)
    origin.fromMessageId = replyTo.replyToMsgId;

  const mediaType = describeReplyMedia(replyTo.replyMedia);
  return {
    externalReply: {
      origin,
      ...(quote ? { quote } : {}),
      ...(mediaType ? { mediaType } : {}),
    },
  };
};

const serviceMessage = (
  message: Api.MessageService,
  source: TelegramMessage['source'],
  entities: TeleprotoEntityMap | undefined,
): TelegramMessage | null => {
  const sender = resolveSender(message, entities);
  const base = {
    messageId: message.id,
    chatId: peerIdString(message.peerId)!,
    sender,
    date: message.date,
    text: '',
    source,
  };
  const action = message.action;
  if (action instanceof Api.MessageActionChatAddUser) {
    return {
      ...base,
      newChatMembers: action.users.map(id => entityToTelegramSender(entities?.get(String(id)), String(id)) ?? { id: String(id), firstName: '', isBot: false }),
    };
  }
  if (action instanceof Api.MessageActionChatJoinedByLink || action instanceof Api.MessageActionChatJoinedByRequest) {
    const joined = sender ?? resolvePeerUser(message.fromId);
    return joined ? { ...base, newChatMembers: [joined] } : null;
  }
  if (action instanceof Api.MessageActionChatDeleteUser) {
    return { ...base, leftChatMember: entityToTelegramSender(entities?.get(String(action.userId)), String(action.userId)) ?? { id: String(action.userId), firstName: '', isBot: false } };
  }
  if (action instanceof Api.MessageActionChatEditTitle) return { ...base, newChatTitle: action.title };
  if (action instanceof Api.MessageActionChatEditPhoto) {
    const newChatPhotoId = action.photo instanceof Api.Photo ? String(action.photo.id) : undefined;
    return {
      ...base,
      newChatPhoto: true,
      ...(newChatPhotoId ? { newChatPhotoId } : {}),
    };
  }
  if (action instanceof Api.MessageActionChatDeletePhoto) return { ...base, deleteChatPhoto: true };
  if (action instanceof Api.MessageActionPinMessage) {
    const pinnedId = message.replyTo instanceof Api.MessageReplyHeader ? (message.replyTo.replyToMsgId ?? 0) : 0;
    return { ...base, pinnedMessage: { messageId: pinnedId } };
  }
  return null;
};

/**
 * Live `NewMessage` updates attach the MTProto entity map to the outer event
 * while leaving `message._entities` empty; `getMessages` populates
 * `message._entities` directly. Merge both so peer titles and usernames resolve
 * regardless of ingress path.
 */
const effectiveEntities = (
  message: Api.Message | Api.MessageService,
  eventEntities?: TeleprotoEntityMap,
): TeleprotoEntityMap | undefined =>
  eventEntities && eventEntities.size > 0 ? eventEntities : message._entities;

export const fromTeleprotoMessage = (
  message: Api.Message | Api.MessageService,
  source: TelegramMessage['source'],
  eventEntities?: TeleprotoEntityMap,
): TelegramMessage | null => {
  const entities = effectiveEntities(message, eventEntities);
  if (message instanceof Api.MessageService) return serviceMessage(message, source, entities);
  if (!(message instanceof Api.Message)) return null;
  const chatId = peerIdString(message.peerId)!;
  const content = convertContent(message);
  const reply = convertReply(message.replyTo, chatId, entities);
  const webPage = extractMessageWebPage(message.media);
  const initialReactions = extractTelegramReactions(message.reactions, entities);
  return {
    messageId: message.id,
    chatId,
    sender: resolveSender(message, entities),
    date: message.date,
    editDate: message.editDate,
    text: content.text,
    entities: content.entities,
    ...(content.richContent ? { richContent: content.richContent } : {}),
    ...(content.richContentTruncated ? { richContentTruncated: true } : {}),
    attachments: content.attachments,
    ...(initialReactions.length > 0 ? { initialReactions } : {}),
    ...reply,
    forwardInfo: convertForwardInfo(message, entities),
    mediaGroupId: message.groupedId?.toString(),
    viaBotId: message.viaBotId == null ? undefined : String(message.viaBotId),
    ...(webPage ? { webPage } : {}),
    ...message.media instanceof Api.MessageMediaContact
      ? { contact: convertContact(message.media) }
      : {},
    source,
  };
};

export const fromTeleprotoEdit = (
  message: Api.Message,
  eventEntities?: TeleprotoEntityMap,
): TelegramMessageEdit | null => {
  if (!(message instanceof Api.Message) || !message.editDate) return null;
  const entities = effectiveEntities(message, eventEntities);
  const content = convertContent(message);
  const webPage = extractMessageWebPage(message.media);
  return {
    messageId: message.id,
    chatId: peerIdString(message.peerId)!,
    sender: resolveSender(message, entities),
    date: message.date,
    editDate: message.editDate,
    text: content.text,
    entities: content.entities,
    ...(content.richContent ? { richContent: content.richContent } : {}),
    ...(content.richContentTruncated ? { richContentTruncated: true } : {}),
    attachments: content.attachments,
    ...(webPage ? { webPage } : {}),
    ...message.media instanceof Api.MessageMediaContact
      ? { contact: convertContact(message.media) }
      : {},
  };
};

export const fromTeleprotoDelete = (chatId: string | number, messageIds: ReadonlyArray<number>): TelegramMessageDelete => ({
  messageIds: [...messageIds],
  chatId: String(chatId),
});
