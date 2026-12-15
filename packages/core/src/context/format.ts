import { emojiCacheKey } from '@cahciua/contracts';
import type {
  AgentMessagePayload,
  ChatAttachment,
  ChatCustomEmoji,
  ChatForwardInfo,
  ChatLinkPreview,
  ChatMessagePayload,
  ChatProfile,
  ChatReactionChange,
  ChatReactionKey,
  ChatServicePayload,
  ChatUser,
  ContextPassSegment,
  ContextPiece,
  ContextSegment,
  MessageSnapshot,
  ProfileAvatar,
  RichTextNode,
  SubagentInboxMessage,
  TaskCompletedPayload,
  ToolCallPayload,
} from '@cahciua/contracts';

import { block, el, frag, htmlBlock, htmlEl, renderXml, voidEl } from './xml';
import type { XmlAttrs, XmlChild, XmlNode } from './xml';

// ~2 chars per token for mixed CJK/English/XML.
const CHARS_PER_TOKEN = 2;
// Thumbnail images <= 75,000 px -> ~100 tokens under Claude's formula.
export const IMAGE_TOKENS = 100;

export const formatImageDescriptionText = (altText: string): string =>
  `[Image description: ${altText}]`;

export const estimatePieceTokens = (piece: ContextPiece): number =>
  piece.type === 'text' ? Math.ceil(piece.text.length / CHARS_PER_TOKEN) : IMAGE_TOKENS;

export const estimatePiecesTokens = (pieces: readonly ContextPiece[]): number => {
  let total = 0;
  for (const piece of pieces)
    total += estimatePieceTokens(piece);
  return total;
};

export const estimateSegmentsTokens = (segments: readonly ContextSegment[]): number => {
  let total = 0;
  for (const seg of segments)
    total += estimatePiecesTokens(seg.content);
  return total;
};

export const formatSummaryText = (summary: string): string =>
  `[Conversation summary]\n${summary}`;

export const formatSummaryPiece = (summary?: string): ContextPiece | undefined =>
  summary ? { type: 'text', text: formatSummaryText(summary) } : undefined;

export const estimateContextTokens = (
  segments: readonly ContextSegment[],
  summary?: string,
): number => {
  const summaryPiece = formatSummaryPiece(summary);
  return (summaryPiece ? estimatePieceTokens(summaryPiece) : 0) + estimateSegmentsTokens(segments);
};

/**
 * Coalesces adjacent text pieces to keep content block counts within
 * Anthropic's 20-block prompt cache lookback window.
 */
export const coalesceTextPieces = (pieces: readonly ContextPiece[]): ContextPiece[] => {
  const out: ContextPiece[] = [];
  for (const piece of pieces) {
    const prev = out.at(-1);
    if (piece.type === 'text' && prev?.type === 'text')
      out[out.length - 1] = { type: 'text', text: `${prev.text}\n${piece.text}` };
    else
      out.push(piece);
  }
  return out;
};

export const coalesceGroupedTextPieces = (
  items: readonly { piece: ContextPiece; group: number | undefined }[],
): ContextPiece[] => {
  const out: ContextPiece[] = [];
  let prevGroup: number | undefined;
  for (const { piece, group } of items) {
    const prev = out.at(-1);
    if (piece.type === 'text' && prev?.type === 'text' && group === prevGroup) {
      out[out.length - 1] = { type: 'text', text: `${prev.text}\n${piece.text}` };
    } else {
      out.push(piece);
      prevGroup = group;
    }
  }
  return out;
};

export interface MediaDescriptionLookup {
  altText: string;
  stickerSetName?: string;
}

export type DescriptionLookup = (key: string) => MediaDescriptionLookup | null;

export type AvatarLookup = (photoId: string) => ProfileAvatar | null;

export interface InitialChatProfile {
  chatId: string;
  profile: ChatProfile;
  cursorMs: number;
  utcOffsetMin: number;
}

export interface ContextBuildParams {
  compactCursorMs?: number;
  initialChatProfile?: InitialChatProfile;
  botUserId?: string;
  contactNames?: Map<string, string>;
  blockedUserIds?: ReadonlySet<string>;
  lookupDescription?: DescriptionLookup;
  lookupAvatar?: AvatarLookup;
  lookupMessageSnapshot?: (messageId: string, beforeEventId?: number) => MessageSnapshot | undefined;
}

export interface ReactionGroup {
  reaction: ChatReactionKey;
  actors: readonly ChatUser[];
  anonymousCount: number;
}

export interface ReactionDeltaRenderInput {
  messageId: string;
  timestampSec: number;
  utcOffsetMin: number;
  added: readonly ChatReactionChange[];
  removed: readonly ChatReactionChange[];
}

export interface MessageRenderInput {
  receivedAtMs: number;
  timestampSec: number;
  utcOffsetMin: number;
  payload: ChatMessagePayload;
  replyToSender?: ChatUser;
  replyToContent?: readonly RichTextNode[];
  reactions?: readonly ReactionGroup[];
  edited?: { atSec: number; utcOffsetMin: number };
  deleted?: boolean;
}

export interface EditDeltaRenderInput {
  messageId: string;
  sender?: ChatUser;
  receivedAtMs: number;
  timestampSec: number;
  utcOffsetMin: number;
  content: readonly RichTextNode[];
  attachments: readonly ChatAttachment[];
  linkPreviews?: readonly ChatLinkPreview[];
}

export interface IndexedLinkPreview {
  index: number;
  preview: ChatLinkPreview;
}

export interface LinkPreviewAddedDeltaRenderInput {
  messageId: string;
  receivedAtMs: number;
  timestampSec: number;
  utcOffsetMin: number;
  linkPreviews: readonly IndexedLinkPreview[];
}

interface BodyImageSlot {
  bucket: keyof DowngradedBodyAlts;
  index: number;
  buffer: Buffer;
  caption: string;
}

interface DowngradedBodyAlts {
  attachments?: ReadonlyMap<number, string>;
  linkPreviews?: ReadonlyMap<number, string>;
}

const REPLY_PREVIEW_MAX_CHARS = 100;
const LINK_PREVIEW_TITLE_MAX_CHARS = 150;
const LINK_PREVIEW_DESC_MAX_CHARS = 350;

const graphemeSegmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });

const safePrefix = (text: string, maxLen: number): string => {
  const end = Math.floor(maxLen);
  if (end <= 0) return '';
  if (text.length <= end) return text;
  return text.slice(0, graphemeSegmenter.segment(text).containing(end)!.index);
};

export const formatSender = (user: ChatUser, contactNames?: Map<string, string>): string => {
  const displayName = contactNames?.get(user.id) ?? (user.displayName !== '' ? user.displayName : (user.username ?? user.id));
  return user.username && user.username !== displayName ? `${displayName} (@${user.username})` : displayName;
};

export const formatForwardOrigin = (info: ChatForwardInfo, contactNames?: Map<string, string>): string =>
  (info.sender ? formatSender(info.sender, contactNames) : undefined)
  ?? info.senderName
  ?? (info.fromUserId ? `user:${info.fromUserId}` : undefined)
  ?? (info.fromChatId ? `chat:${info.fromChatId}` : undefined)
  ?? 'unknown';

const pad2 = (n: number): string => String(n).padStart(2, '0');

export const formatTimestamp = (epochSec: number, utcOffsetMin: number): string => {
  const d = new Date((epochSec + utcOffsetMin * 60) * 1000);
  const sign = utcOffsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(utcOffsetMin);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}T${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
};

export const nonEmpty = (value?: string): string | undefined =>
  value !== undefined && value !== '' ? value : undefined;

const SIMPLE_TAGS = {
  bold: 'b',
  italic: 'i',
  underline: 'u',
  strike: 's',
  spoiler: 'spoiler',
  mark: 'mark',
  sub: 'sub',
  sup: 'sup',
  footer: 'footer',
  aside: 'aside',
} as const;

const renderCustomEmojiNode = (
  emoji: ChatCustomEmoji,
  lookup?: DescriptionLookup,
): XmlChild => {
  const cached = emoji.id && lookup ? lookup(emojiCacheKey(emoji.id)) : null;
  if (cached?.altText) {
    const pack = nonEmpty(emoji.pack) ?? nonEmpty(cached.stickerSetName);
    return el('custom-emoji', { pack }, cached.altText);
  }
  return nonEmpty(emoji.fallback) ?? `[custom-emoji:${emoji.id}]`;
};

const richTextNodeToXml = (node: RichTextNode, lookup?: DescriptionLookup): XmlChild => {
  switch (node.type) {
  case 'text':
    return node.text;
  case 'code':
    return htmlEl('code', null, node.text);
  case 'pre':
    return htmlEl('pre', { lang: nonEmpty(node.lang) }, node.text);
  case 'math':
    return htmlEl('math', null, node.text);
  case 'math_block':
    return htmlEl('math-block', null, node.text);
  case 'bold':
  case 'italic':
  case 'underline':
  case 'strike':
  case 'spoiler':
  case 'mark':
  case 'sub':
  case 'sup':
  case 'footer':
  case 'aside':
    return htmlEl(SIMPLE_TAGS[node.type], null, richTextToXml(node.children, lookup));
  case 'blockquote':
    return htmlEl(
      'blockquote',
      { expandable: node.expandable },
      richTextToXml(node.children, lookup),
    );
  case 'link':
    return htmlEl('a', { href: node.href }, richTextToXml(node.children, lookup));
  case 'heading':
    return htmlEl(`h${node.level}`, null, richTextToXml(node.children, lookup));
  case 'list':
    return htmlBlock(
      node.ordered ? 'ol' : 'ul',
      node.ordered && node.start != null ? { start: node.start } : null,
      node.items.map(item => htmlEl('li', null, [
        ...(item.checked !== undefined ? [item.checked ? '[x] ' : '[ ] '] : []),
        ...richTextToXml(item.children, lookup),
      ])),
    );
  case 'table':
    return htmlBlock('table', null, [
      ...(node.caption && node.caption.length > 0
        ? [htmlEl('caption', null, richTextToXml(node.caption, lookup))]
        : []),
      ...node.rows.map(row => htmlEl('tr', null, row.cells.map(cell => htmlEl(
        cell.header ? 'th' : 'td',
        {
          colspan: cell.colspan,
          rowspan: cell.rowspan,
          align: cell.align,
        },
        richTextToXml(cell.children, lookup),
      )))),
    ]);
  case 'details':
    return htmlBlock(
      'details',
      { open: node.open },
      [
        htmlEl('summary', null, richTextToXml(node.summary, lookup)),
        frag(richTextToXml(node.children, lookup)),
      ],
    );
  case 'hr':
    return voidEl('hr');
  case 'custom_emoji':
    return renderCustomEmojiNode(node, lookup);
  case 'contact':
    return el('contact', { name: node.name, phone: node.phone, uid: nonEmpty(node.uid) }, nonEmpty(node.vcard));
  }
};

export const richTextToXml = (nodes: readonly RichTextNode[], lookup?: DescriptionLookup): XmlChild[] =>
  nodes.map(node => richTextNodeToXml(node, lookup));

export const truncateXmlNodes = (
  nodes: readonly XmlChild[],
  maxLen = REPLY_PREVIEW_MAX_CHARS,
): XmlChild[] => {
  if (maxLen <= 0) return [];
  let remaining = maxLen;
  let truncated = false;
  let ellipsisPlaced = false;

  const consumeText = (text: string): string | null => {
    if (text.length === 0) return null;
    if (text.length <= remaining) {
      remaining -= text.length;
      return text;
    }
    const prefix = safePrefix(text, remaining);
    truncated = true;
    if (prefix.length === 0) return null;
    ellipsisPlaced = true;
    return `${prefix}…`;
  };

  const walk = (children: readonly XmlChild[]): XmlChild[] => {
    const out: XmlChild[] = [];
    for (const child of children) {
      if (truncated) break;
      if (child == null || child === false) continue;
      if (typeof child === 'string') {
        const kept = consumeText(child);
        if (kept !== null) out.push(kept);
        continue;
      }
      if (child.kind === 'element' && child.children.length === 0) {
        out.push(child);
        continue;
      }
      const next = walk(child.children);
      if (next.length > 0) {
        if (truncated && !ellipsisPlaced) {
          next.push('…');
          ellipsisPlaced = true;
        }
        out.push({ ...child, children: next });
      }
    }
    return out;
  };

  const result = walk(nodes);
  if (truncated && !ellipsisPlaced) result.push('…');
  return result;
};

const truncatePlain = (text: string, max: number): string =>
  text.length <= max ? text : `${safePrefix(text, max)}…`;

export const isMessageSuppressed = (msg: MessageRenderInput, params: ContextBuildParams): boolean =>
  Boolean(msg.payload.sender?.id && params.blockedUserIds?.has(msg.payload.sender.id)) || Boolean(msg.deleted);

export const collectBodyImageSlots = (
  attachments: readonly ChatAttachment[],
  linkPreviews: readonly ChatLinkPreview[] | undefined,
  caption: string,
): BodyImageSlot[] => {
  const slots: BodyImageSlot[] = [];
  for (let i = 0; i < attachments.length; i++) {
    const att = attachments[i]!;
    if (!att.animationHash && att.thumbnailWebp)
      slots.push({ bucket: 'attachments', index: i, buffer: Buffer.from(att.thumbnailWebp, 'base64'), caption });
  }
  if (linkPreviews) {
    for (let i = 0; i < linkPreviews.length; i++) {
      const lp = linkPreviews[i]!;
      if (lp.image?.thumbnailWebp) {
        slots.push({
          bucket: 'linkPreviews',
          index: i,
          buffer: Buffer.from(lp.image.thumbnailWebp, 'base64'),
          caption: [lp.title, lp.description].filter(Boolean).join(' — '),
        });
      }
    }
  }
  return slots;
};

const renderAttachments = (
  attachments: readonly ChatAttachment[],
  messageId: string,
  lookup?: DescriptionLookup,
  downgradedAlts?: ReadonlyMap<number, string>,
): { xmlNodes: XmlNode[]; imagePieces: ContextPiece[] } => {
  const xmlNodes: XmlNode[] = [];
  const imagePieces: ContextPiece[] = [];
  for (let i = 0; i < attachments.length; i++) {
    const att = attachments[i]!;
    const animDesc = att.animationHash && lookup ? lookup(att.animationHash) : null;
    const stickerSetName = att.stickerSetName ?? animDesc?.stickerSetName;
    const attrs: XmlAttrs = {
      type: att.type,
      mime: nonEmpty(att.mimeType),
      name: nonEmpty(att.fileName),
      size: att.width != null && att.height != null ? `${att.width}x${att.height}` : undefined,
      duration: att.duration,
      pack: nonEmpty(stickerSetName),
      'file-id': `${messageId}:${i}`,
    };
    if (animDesc?.altText) {
      const tag = att.type === 'sticker' ? 'sticker' : 'animation';
      xmlNodes.push(el(tag, attrs, animDesc.altText));
    } else if (!att.animationHash && att.thumbnailWebp) {
      const downgradedAlt = downgradedAlts?.get(i);
      if (downgradedAlt !== undefined) {
        const tag = att.type === 'sticker' ? 'sticker' : 'image';
        xmlNodes.push(el(tag, attrs, downgradedAlt));
      } else {
        xmlNodes.push(el('attachment', attrs));
        imagePieces.push({ type: 'image', data: Buffer.from(att.thumbnailWebp, 'base64'), mimeType: 'image/webp' });
      }
    } else {
      xmlNodes.push(el('attachment', attrs));
    }
  }
  return { xmlNodes, imagePieces };
};

const renderPhotoThumbnail = (
  photo: { fileId: string; width?: number; height?: number; buffer?: Buffer },
  downgradedAlt?: string,
): { xmlNode: XmlNode; imagePiece?: ContextPiece } => {
  const attrs: XmlAttrs = {
    type: 'photo',
    size: photo.width != null && photo.height != null ? `${photo.width}x${photo.height}` : undefined,
    'file-id': photo.fileId,
  };
  if (photo.buffer && downgradedAlt !== undefined)
    return { xmlNode: el('image', attrs, downgradedAlt) };
  return {
    xmlNode: el('attachment', attrs),
    ...(photo.buffer
      ? { imagePiece: { type: 'image', data: photo.buffer, mimeType: 'image/webp' } }
      : {}),
  };
};

export interface ResolvedProfileAvatar {
  readonly fileId: string;
  readonly width: number;
  readonly height: number;
  readonly buffer?: Buffer;
  readonly caption: string;
}

export const resolveProfileAvatar = (params: {
  fileId: string;
  photoId: string;
  caption: string;
  lookupAvatar?: AvatarLookup;
}): ResolvedProfileAvatar | null => {
  const avatar = params.lookupAvatar?.(params.photoId);
  if (!avatar) return null;
  return {
    fileId: params.fileId,
    width: avatar.width,
    height: avatar.height,
    ...(avatar.thumbnailWebp ? { buffer: Buffer.from(avatar.thumbnailWebp, 'base64') } : {}),
    caption: params.caption,
  };
};

export const diffProfileAvatar = (params: {
  fileIdPrefix: string;
  prevPhotoId?: string;
  nextPhotoId?: string;
  caption: string;
  lookupAvatar?: AvatarLookup;
}): { avatar: ResolvedProfileAvatar | null; avatarRemoved: boolean } => {
  const avatarChanged = params.prevPhotoId !== params.nextPhotoId;
  const avatar = avatarChanged && params.nextPhotoId
    ? resolveProfileAvatar({
        fileId: `${params.fileIdPrefix}:${params.nextPhotoId}`,
        photoId: params.nextPhotoId,
        caption: params.caption,
        lookupAvatar: params.lookupAvatar,
      })
    : null;
  const avatarRemoved = params.prevPhotoId !== undefined && params.nextPhotoId === undefined;
  return { avatar, avatarRemoved };
};

export const renderProfileSegment = (params: {
  tag: string;
  attrs: XmlAttrs;
  receivedAtMs: number;
  avatar: ResolvedProfileAvatar | null;
  extraChildren?: readonly XmlNode[];
}): ContextPassSegment => {
  const renderContent = (downgradedAlt?: string): ContextPiece[] => {
    const renderedAvatar = params.avatar
      ? renderPhotoThumbnail({
          fileId: params.avatar.fileId,
          width: params.avatar.width,
          height: params.avatar.height,
          buffer: params.avatar.buffer,
        }, downgradedAlt)
      : null;
    const children: XmlNode[] = [
      ...(renderedAvatar ? [renderedAvatar.xmlNode] : []),
      ...(params.extraChildren ?? []),
    ];
    return [
      { type: 'text', text: renderXml(block(params.tag, params.attrs, children)) },
      ...(renderedAvatar?.imagePiece ? [renderedAvatar.imagePiece] : []),
    ];
  };

  const content = renderContent();
  if (!params.avatar?.buffer)
    return { receivedAtMs: params.receivedAtMs, content };

  return {
    receivedAtMs: params.receivedAtMs,
    content,
    imageBudget: {
      slots: [{ buffer: params.avatar.buffer, caption: params.avatar.caption }],
      render: downgradedAlts => renderContent(downgradedAlts.get(0)),
    },
  };
};

export const diffScalarFields = (
  fields: readonly { key: string; prev?: string; next?: string }[],
): { attrs: XmlAttrs; changed: boolean } => {
  const attrs: XmlAttrs = {};
  let changed = false;
  for (const { key, prev, next } of fields) {
    if (prev === next) continue;
    changed = true;
    if (prev !== undefined) attrs[`from_${key}`] = prev;
    if (next !== undefined) attrs[`to_${key}`] = next;
  }
  return { attrs, changed };
};

const renderIndexedLinkPreviews = (
  linkPreviews: readonly IndexedLinkPreview[],
  messageId: string,
  downgradedAlts?: ReadonlyMap<number, string>,
): { xmlNodes: XmlNode[]; imagePieces: ContextPiece[] } => {
  const xmlNodes: XmlNode[] = [];
  const imagePieces: ContextPiece[] = [];

  for (let slotIdx = 0; slotIdx < linkPreviews.length; slotIdx++) {
    const { index, preview: lp } = linkPreviews[slotIdx]!;
    const rawTitle = nonEmpty(lp.title);
    const title = rawTitle ? truncatePlain(rawTitle, LINK_PREVIEW_TITLE_MAX_CHARS) : undefined;
    const rawDesc = nonEmpty(lp.description);
    const desc = rawDesc ? truncatePlain(rawDesc, LINK_PREVIEW_DESC_MAX_CHARS) : undefined;
    const rawAuthor = nonEmpty(lp.author);
    const author = rawAuthor && !title?.includes(rawAuthor) ? rawAuthor : undefined;

    let imageNode: XmlNode | undefined;
    if (lp.image) {
      const rendered = renderPhotoThumbnail({
        fileId: `${messageId}:lp:${index}`,
        width: lp.image.width,
        height: lp.image.height,
        buffer: lp.image.thumbnailWebp ? Buffer.from(lp.image.thumbnailWebp, 'base64') : undefined,
      }, downgradedAlts?.get(slotIdx));
      imageNode = rendered.xmlNode;
      if (rendered.imagePiece) imagePieces.push(rendered.imagePiece);
    }

    const attrs: XmlAttrs = {
      url: lp.url,
      'resolved-url': nonEmpty(lp.resolvedUrl),
      site: nonEmpty(lp.siteName),
      author,
      title,
    };

    if (imageNode) {
      xmlNodes.push(block('link-preview', attrs, [desc, imageNode]));
    } else if (desc) {
      xmlNodes.push(el('link-preview', attrs, desc));
    } else {
      xmlNodes.push(el('link-preview', attrs));
    }
  }

  return { xmlNodes, imagePieces };
};

const renderLinkPreviews = (
  linkPreviews: readonly ChatLinkPreview[] | undefined,
  messageId: string,
  downgradedAlts?: ReadonlyMap<number, string>,
): { xmlNodes: XmlNode[]; imagePieces: ContextPiece[] } =>
  linkPreviews && linkPreviews.length > 0
    ? renderIndexedLinkPreviews(
        linkPreviews.map((preview, index) => ({ index, preview })),
        messageId,
        downgradedAlts,
      )
    : { xmlNodes: [], imagePieces: [] };

const renderReactionElement = (
  tag: 'reaction' | 'added' | 'removed',
  reaction: ChatReactionKey,
  attrs: { from?: string; count?: number },
  lookup?: DescriptionLookup,
): XmlNode => {
  if (reaction.kind === 'emoji')
    return el(tag, { emoji: reaction.emoji, ...attrs });
  return el(tag, attrs, renderCustomEmojiNode(reaction.customEmoji, lookup));
};

const renderReactionsBlock = (
  reactions: readonly ReactionGroup[],
  params: ContextBuildParams,
): XmlNode =>
  block('reactions', null, reactions.map(group => {
    const from = group.actors.length > 0
      ? group.actors.map(actor => formatSender(actor, params.contactNames)).join(', ')
      : undefined;
    const count = group.anonymousCount > 0 ? group.actors.length + group.anonymousCount : undefined;
    return renderReactionElement('reaction', group.reaction, { from, count }, params.lookupDescription);
  }));

const renderBodySegment = (
  tag: 'message' | 'message-edited',
  attrs: XmlAttrs,
  prefixNodes: readonly XmlChild[],
  content: readonly RichTextNode[],
  attachments: readonly ChatAttachment[],
  linkPreviews: readonly ChatLinkPreview[] | undefined,
  suffixNodes: readonly XmlChild[],
  messageId: string,
  receivedAtMs: number,
  lookup?: DescriptionLookup,
  downgradedAlts?: DowngradedBodyAlts,
): ContextSegment => {
  const attRendered = renderAttachments(attachments, messageId, lookup, downgradedAlts?.attachments);
  const lpRendered = renderLinkPreviews(linkPreviews, messageId, downgradedAlts?.linkPreviews);
  return {
    receivedAtMs,
    content: [
      {
        type: 'text',
        text: renderXml(block(tag, attrs, [
          ...prefixNodes,
          frag(richTextToXml(content, lookup)),
          ...attRendered.xmlNodes,
          ...lpRendered.xmlNodes,
          ...suffixNodes,
        ])),
      },
      ...attRendered.imagePieces,
      ...lpRendered.imagePieces,
    ],
  };
};

export const renderMessageSegment = (
  msg: MessageRenderInput,
  params: ContextBuildParams,
  downgradedAlts?: DowngradedBodyAlts,
): ContextSegment => {
  const p = msg.payload;
  const isMyself = (p.isSelfSent ?? false) || Boolean(params.botUserId && p.sender?.id === params.botUserId);
  const isBlocked = Boolean(p.sender?.id && params.blockedUserIds?.has(p.sender.id));

  const attrs: XmlAttrs = {
    id: p.messageId,
    sender: p.sender ? formatSender(p.sender, params.contactNames) : undefined,
    myself: isMyself,
    t: formatTimestamp(msg.timestampSec, msg.utcOffsetMin),
    edited: msg.edited ? formatTimestamp(msg.edited.atSec, msg.edited.utcOffsetMin) : undefined,
    forwarded_from: p.forwardInfo ? formatForwardOrigin(p.forwardInfo, params.contactNames) : undefined,
    album: nonEmpty(p.mediaGroupId),
  };

  if (isBlocked || msg.deleted) {
    return {
      receivedAtMs: msg.receivedAtMs,
      content: [{
        type: 'text',
        text: renderXml(el('message', { ...attrs, ...(isBlocked ? { blocked: true } : { deleted: true }) })),
      }],
    };
  }

  const previewNodes = (nodes?: readonly RichTextNode[]): XmlChild[] =>
    nodes && nodes.length > 0
      ? truncateXmlNodes(richTextToXml(nodes, params.lookupDescription))
      : [];

  let replyNode: XmlNode | null = null;
  if (p.replyToMessageId) {
    const hasQuote = Boolean(p.replyQuote && p.replyQuote.length > 0);
    replyNode = el('in-reply-to', {
      id: p.replyToMessageId,
      sender: msg.replyToSender ? formatSender(msg.replyToSender, params.contactNames) : undefined,
      quoted: hasQuote,
    }, previewNodes(hasQuote ? p.replyQuote : msg.replyToContent));
  } else if (p.externalReply) {
    replyNode = el('in-reply-to', {
      external: true,
      sender: formatForwardOrigin(p.externalReply.origin, params.contactNames),
      media: nonEmpty(p.externalReply.mediaType),
    }, previewNodes(p.externalReply.quote));
  }

  return renderBodySegment(
    'message',
    attrs,
    replyNode ? [replyNode] : [],
    p.content,
    p.attachments,
    p.linkPreviews,
    msg.reactions ? [renderReactionsBlock(msg.reactions, params)] : [],
    p.messageId,
    msg.receivedAtMs,
    params.lookupDescription,
    downgradedAlts,
  );
};

export const renderEditDeltaSegment = (
  entry: EditDeltaRenderInput,
  params: ContextBuildParams,
  downgradedAlts?: DowngradedBodyAlts,
): ContextSegment =>
  renderBodySegment(
    'message-edited',
    {
      id: entry.messageId,
      sender: entry.sender ? formatSender(entry.sender, params.contactNames) : undefined,
      t: formatTimestamp(entry.timestampSec, entry.utcOffsetMin),
    },
    [],
    entry.content,
    entry.attachments,
    entry.linkPreviews,
    [],
    entry.messageId,
    entry.receivedAtMs,
    params.lookupDescription,
    downgradedAlts,
  );

export const renderReactionDeltaXml = (
  delta: ReactionDeltaRenderInput,
  params: ContextBuildParams,
): string => {
  const renderChange = (tag: 'added' | 'removed', change: ChatReactionChange): XmlNode => {
    const from = change.actor ? formatSender(change.actor, params.contactNames) : undefined;
    return renderReactionElement(tag, change.reaction, { from, count: change.count }, params.lookupDescription);
  };
  return renderXml(block('reaction-updated', {
    'message-id': delta.messageId,
    t: formatTimestamp(delta.timestampSec, delta.utcOffsetMin),
  }, [
    ...delta.added.map(c => renderChange('added', c)),
    ...delta.removed.map(c => renderChange('removed', c)),
  ]));
};

export const renderDeleteDeltaXml = (messageId: string, timestampSec: number, utcOffsetMin: number): string =>
  renderXml(el('message-deleted', { id: messageId, t: formatTimestamp(timestampSec, utcOffsetMin) }));

export const renderLinkPreviewAddedDeltaSegment = (
  entry: LinkPreviewAddedDeltaRenderInput,
  downgradedAlts?: DowngradedBodyAlts,
): ContextSegment => {
  const lpRendered = renderIndexedLinkPreviews(entry.linkPreviews, entry.messageId, downgradedAlts?.linkPreviews);
  return {
    receivedAtMs: entry.receivedAtMs,
    content: [
      {
        type: 'text',
        text: renderXml(block('link-preview-added', {
          'message-id': entry.messageId,
          t: formatTimestamp(entry.timestampSec, entry.utcOffsetMin),
        }, lpRendered.xmlNodes)),
      },
      ...lpRendered.imagePieces,
    ],
  };
};

export const renderServiceXml = (
  payload: ChatServicePayload,
  timestampSec: number,
  utcOffsetMin: number,
  params: ContextBuildParams,
): string => {
  const baseAttrs: XmlAttrs = {
    type: payload.action.action,
    t: formatTimestamp(timestampSec, utcOffsetMin),
    actor: payload.actor ? formatSender(payload.actor, params.contactNames) : undefined,
  };
  const a = payload.action;
  switch (a.action) {
  case 'members_joined':
    return renderXml(el('event', { ...baseAttrs, members: a.members.map(m => formatSender(m, params.contactNames)).join(', ') }));
  case 'member_left':
    return renderXml(el('event', { ...baseAttrs, member: formatSender(a.member, params.contactNames) }));
  }
};

export const renderTaskCompletedXml = (payload: TaskCompletedPayload, timestampSec: number, utcOffsetMin: number): string =>
  renderXml(block('runtime-event', {
    type: 'task_completed',
    'task-id': payload.taskId,
    'task-type': payload.taskType,
    t: formatTimestamp(timestampSec, utcOffsetMin),
  }, [
    payload.intention ? el('intention', null, payload.intention) : null,
    block('final-summary', null, payload.finalSummary),
    payload.hasFullOutput ? el('note', null, 'Full output available. Use manage_task(action="output") to view.') : null,
  ]));

interface ToolCallRenderInput {
  name: string;
  args: string;
  timestamp?: string;
  result?: readonly ContextPiece[];
}

export const renderToolCallPieces = (
  input: ToolCallRenderInput,
  downgradedImages?: ReadonlyMap<number, string>,
): ContextPiece[] => {
  const label = input.timestamp
    ? `${input.name} @ ${input.timestamp}`
    : input.name;
  const openTag = `[Tool Call: ${label}]`;
  const closeTag = `[/Tool Call: ${label}]`;
  if (input.result === undefined) {
    return [{
      type: 'text',
      text: `${openTag}\nArgs: ${input.args}\nResult: [no result — interrupted]\n${closeTag}`,
    }];
  }

  const pieces: ContextPiece[] = [{
    type: 'text',
    text: `${openTag}\nArgs: ${input.args}\nResult:`,
  }];
  let imageIdx = 0;
  for (const part of input.result) {
    if (part.type === 'text') {
      pieces.push(part);
    } else {
      const alt = downgradedImages?.get(imageIdx++);
      pieces.push(alt !== undefined ? { type: 'text', text: formatImageDescriptionText(alt) } : part);
    }
  }
  pieces.push({ type: 'text', text: closeTag });
  return coalesceTextPieces(pieces);
};

export const renderToolCallSegment = (
  payload: ToolCallPayload,
  receivedAtMs: number,
  timestampSec: number,
  utcOffsetMin: number,
): ContextPassSegment => {
  const timestamp = formatTimestamp(timestampSec, utcOffsetMin);
  const resultPieces: ContextPiece[] | undefined = payload.result?.map(part =>
    part.type === 'text'
      ? { type: 'text', text: part.text }
      : { type: 'image', data: Buffer.from(part.thumbnailWebp, 'base64'), mimeType: 'image/webp' });
  const imageSlots = resultPieces
    ? resultPieces
        .filter((p): p is Extract<ContextPiece, { type: 'image' }> => p.type === 'image')
        .map(p => ({ buffer: p.data }))
    : [];
  const input: ToolCallRenderInput = {
    name: payload.name,
    args: payload.args,
    timestamp,
    ...(resultPieces !== undefined ? { result: resultPieces } : {}),
  };
  return {
    receivedAtMs,
    content: renderToolCallPieces(input),
    ...(imageSlots.length > 0
      ? {
          imageBudget: {
            slots: imageSlots,
            render: downgraded => renderToolCallPieces(input, downgraded),
          },
        }
      : {}),
  };
};

export const renderAgentMessageXml = (
  payload: AgentMessagePayload,
  timestampSec: number,
  utcOffsetMin: number,
): string =>
  renderXml(block('agent-message', {
    from: payload.fromAgentId,
    type: payload.messageType,
    final: payload.final,
    t: formatTimestamp(timestampSec, utcOffsetMin),
  }, payload.content));

export const renderMailboxMessageXml = (msg: SubagentInboxMessage, utcOffsetMin: number): string => {
  if (msg.messageType === 'task_completed') return msg.content;
  return renderXml(block('mailbox-message', {
    id: msg.id,
    from: 'main',
    to: msg.subagentId,
    type: msg.messageType,
    t: formatTimestamp(Math.floor(msg.createdAt / 1000), utcOffsetMin),
  }, msg.content));
};

export const renderMailboxSegments = (
  messages: readonly SubagentInboxMessage[],
  utcOffsetMin: number,
): ContextSegment[] =>
  messages.map(msg => ({
    receivedAtMs: msg.createdAt,
    content: [{ type: 'text', text: renderMailboxMessageXml(msg, utcOffsetMin) }],
  }));

export const segmentsToXml = (segments: readonly ContextSegment[]): string =>
  segments
    .flatMap(seg => seg.content.map(p => (p.type === 'text' ? p.text : '[thumbnail]')))
    .join('\n');
