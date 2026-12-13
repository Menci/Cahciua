import sharp from 'sharp';

import type { RenderParams, RenderedContentPiece, RenderedContext, RenderedContextSegment } from './types';
import type { CanonicalAttachment, CanonicalForwardInfo, CanonicalUser, ContentNode } from '../adaptation/types';
import type { ICMessage, ICRuntimeEvent, ICSystemEvent, IntermediateContext } from '../projection/types';

export { renderPrimaryDelta } from './primary-delta';
export type { PrimaryDeltaResult, PrimaryWatermark, SequencedPipelineEvent } from './primary-delta';
export type { RenderParams, RenderedContentPiece, RenderedContext, RenderedContextSegment } from './types';

// --- Helpers ---

export const escapeXml = (text: string): string =>
  text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

export const formatSender = (user: CanonicalUser, contactNames?: Map<string, string>): string => {
  const contactName = contactNames?.get(user.id);
  const displayName = contactName ?? (user.displayName !== '' ? user.displayName : (user.username ?? user.id));
  if (user.username && user.username !== displayName) return `${displayName} (@${user.username})`;
  return displayName;
};

const formatForwardOrigin = (info: CanonicalForwardInfo, contactNames?: Map<string, string>): string =>
  (info.sender ? formatSender(info.sender, contactNames) : undefined)
  ?? info.senderName
  ?? (info.fromUserId ? `user:${info.fromUserId}` : undefined)
  ?? (info.fromChatId ? `chat:${info.fromChatId}` : undefined)
  ?? 'unknown';

const pad2 = (n: number): string => String(n).padStart(2, '0');

export const formatTimestamp = (epochSec: number, utcOffsetMin: number): string => {
  // Shift to local time by adding offset, then read UTC accessors
  const d = new Date((epochSec + utcOffsetMin * 60) * 1000);
  const date = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
  const time = `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`;

  const sign = utcOffsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(utcOffsetMin);
  const offset = `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;

  return `${date}T${time}${offset}`;
};

// --- ContentNode → XML ---

const renderContentNode = (node: ContentNode): string => {
  switch (node.type) {
  case 'text': return escapeXml(node.text);
  case 'code': return `<code>${escapeXml(node.text)}</code>`;
  case 'pre': return node.language
    ? `<pre lang="${escapeXml(node.language)}">${escapeXml(node.text)}</pre>`
    : `<pre>${escapeXml(node.text)}</pre>`;
  case 'bold': return `<b>${renderContent(node.children)}</b>`;
  case 'italic': return `<i>${renderContent(node.children)}</i>`;
  case 'underline': return `<u>${renderContent(node.children)}</u>`;
  case 'strikethrough': return `<s>${renderContent(node.children)}</s>`;
  case 'spoiler': return `<spoiler>${renderContent(node.children)}</spoiler>`;
  case 'blockquote': return `<blockquote>${renderContent(node.children)}</blockquote>`;
  case 'link': return `<a href="${escapeXml(node.url)}">${renderContent(node.children)}</a>`;
  case 'mention': return node.userId
    ? `<mention uid="${escapeXml(node.userId)}">${renderContent(node.children)}</mention>`
    : `<mention>${renderContent(node.children)}</mention>`;
  case 'contact': {
    // Names and vCard text are attacker-controlled, so every field goes through
    // escapeXml and the shape carries no inline label the sender can forge.
    const attrs = [`name="${escapeXml(node.displayName)}"`, `phone="${escapeXml(node.phoneNumber)}"`];
    if (node.userId) attrs.push(`uid="${escapeXml(node.userId)}"`);
    if (node.vcard) return `<contact ${attrs.join(' ')}>${escapeXml(node.vcard)}</contact>`;
    return `<contact ${attrs.join(' ')}/>`;
  }
  case 'custom_emoji':
    if (node.altText) {
      const packAttr = node.stickerSetName ? ` pack="${escapeXml(node.stickerSetName)}"` : '';
      return `<custom-emoji${packAttr}>${escapeXml(node.altText)}</custom-emoji>`;
    }
    if (node.altTextError)
      return `<custom-emoji error="${escapeXml(node.altTextError)}"/>`;
    return renderContent(node.children);
  }
};

export const renderContent = (nodes: ContentNode[]): string =>
  nodes.map(renderContentNode).join('');

const REPLY_PREVIEW_MAX_CHARS = 100;

/** Truncate rendered XML without breaking tags. */
const truncateXml = (xml: string, maxLen: number): string => {
  if (xml.length <= maxLen) return xml;
  let cutAt = maxLen;
  const lastClose = xml.lastIndexOf('>', cutAt);
  const lastOpen = xml.lastIndexOf('<', cutAt);
  // If we're inside a tag, truncate before the opening '<'
  if (lastOpen > lastClose) cutAt = lastOpen;
  if (cutAt <= 0) return '';
  // Don't split a surrogate pair — step back if the char before cutAt is a high surrogate.
  if ((xml.charCodeAt(cutAt - 1) & 0xFC00) === 0xD800) cutAt--;
  return `${xml.slice(0, cutAt)}…`;
};

// --- Attachment → XML ---

export const renderAttachment = (att: CanonicalAttachment, messageId: string, index: number): string => {
  const attrs: string[] = [`type="${att.type}"`];
  if (att.mimeType) attrs.push(`mime="${escapeXml(att.mimeType)}"`);
  if (att.fileName) attrs.push(`name="${escapeXml(att.fileName)}"`);
  if (att.width != null && att.height != null) attrs.push(`size="${att.width}x${att.height}"`);
  if (att.duration != null) attrs.push(`duration="${att.duration}"`);
  if (att.stickerSetName) attrs.push(`pack="${escapeXml(att.stickerSetName)}"`);
  attrs.push(`file-id="${escapeXml(messageId)}:${index}"`);
  if (att.altText) {
    const tag = att.type === 'sticker' ? 'sticker' : (att.animationHash ? 'animation' : 'image');
    return `<${tag} ${attrs.join(' ')}>${escapeXml(att.altText)}</${tag}>`;
  }
  return `<attachment ${attrs.join(' ')}/>`;
};

// --- Mention detection ---

const hasMention = (nodes: ContentNode[], userId: string): boolean =>
  nodes.some(n =>
    (n.type === 'mention' && n.userId === userId)
    || ('children' in n && hasMention(n.children, userId)));

// --- ICNode → content pieces ---

export const renderMessage = (msg: ICMessage, params: RenderParams): { content: RenderedContentPiece[]; senderId?: string; isMyself: boolean; isSelfSent: boolean; mentionsMe: boolean; repliesToMe: boolean } => {
  const isMyself = !!(params.botUserId && msg.sender?.id === params.botUserId);
  const isSelfSent = !!msg.isSelfSent;
  const isBlocked = !!(msg.sender?.id && params.blockedUserIds?.has(msg.sender.id));
  // Blocked senders can't reach the bot — suppress mention / reply-to-bot
  // triggers regardless of content, so the message can't sneak past the probe gate.
  const mentionsMe = !isBlocked && !!(params.botUserId && hasMention(msg.content, params.botUserId));
  const repliesToMe = !isBlocked && !!(params.botUserId && msg.replyToSender?.id === params.botUserId);
  const attrs: string[] = [
    `id="${escapeXml(msg.messageId)}"`,
  ];
  if (msg.sender) attrs.push(`sender="${escapeXml(formatSender(msg.sender, params.contactNames))}"`);
  if (isMyself) attrs.push('myself="true"');
  attrs.push(`t="${formatTimestamp(msg.timestampSec, msg.utcOffsetMin)}"`);

  if (msg.editedAtSec != null)
    attrs.push(`edited="${formatTimestamp(msg.editedAtSec, msg.editUtcOffsetMin ?? msg.utcOffsetMin)}"`);

  if (msg.forwardInfo) {
    attrs.push(`forwarded_from="${escapeXml(formatForwardOrigin(msg.forwardInfo, params.contactNames))}"`);
  }

  // Blocked senders: render as a self-closing tag with sender info intact but no
  // content. Same shape as the `deleted` case — the model sees who spoke but
  // nothing of what they said. Reversing the block in config + restart restores
  // the original content (it was never dropped from the DB).
  if (isBlocked) {
    attrs.push('blocked="true"');
    return { content: [{ type: 'text', text: `<message ${attrs.join(' ')}/>` }], senderId: msg.sender?.id, isMyself, isSelfSent, mentionsMe, repliesToMe };
  }

  if (msg.deleted) {
    attrs.push('deleted="true"');
    return { content: [{ type: 'text', text: `<message ${attrs.join(' ')}/>` }], senderId: msg.sender?.id, isMyself, isSelfSent, mentionsMe, repliesToMe };
  }

  const parts: string[] = [];

  if (msg.replyToMessageId) {
    const replyAttrs = [`id="${escapeXml(msg.replyToMessageId)}"`];
    if (msg.replyToSender) replyAttrs.push(`sender="${escapeXml(formatSender(msg.replyToSender, params.contactNames))}"`);
    let inner: string;
    if (msg.replyQuoteContent) {
      replyAttrs.push('quoted');
      inner = truncateXml(renderContent(msg.replyQuoteContent), REPLY_PREVIEW_MAX_CHARS);
    } else if (msg.replyToContent) {
      inner = truncateXml(renderContent(msg.replyToContent), REPLY_PREVIEW_MAX_CHARS);
    } else {
      inner = msg.replyToPreview ? escapeXml(msg.replyToPreview) : '';
    }
    parts.push(`<in-reply-to ${replyAttrs.join(' ')}>${inner}</in-reply-to>`);
  } else if (msg.externalReply) {
    const replyAttrs = [
      'external="true"',
      `sender="${escapeXml(formatForwardOrigin(msg.externalReply.origin, params.contactNames))}"`,
    ];
    if (msg.externalReply.mediaType) replyAttrs.push(`media="${escapeXml(msg.externalReply.mediaType)}"`);
    const inner = msg.externalReply.quoteContent
      ? truncateXml(renderContent(msg.externalReply.quoteContent), REPLY_PREVIEW_MAX_CHARS)
      : '';
    parts.push(`<in-reply-to ${replyAttrs.join(' ')}>${inner}</in-reply-to>`);
  }

  const body = renderContent(msg.content);
  if (body) parts.push(body);

  for (let i = 0; i < msg.attachments.length; i++)
    parts.push(renderAttachment(msg.attachments[i]!, msg.messageId, i));

  const pieces: RenderedContentPiece[] = [
    { type: 'text', text: `<message ${attrs.join(' ')}>\n${parts.join('\n')}\n</message>` },
  ];

  // Append thumbnail images as separate content pieces (Driver converts to provider format)
  for (const att of msg.attachments) {
    if (!att.altText && att.thumbnailWebp)
      pieces.push({ type: 'image', image: sharp(Buffer.from(att.thumbnailWebp, 'base64')) });
  }

  return { content: pieces, senderId: msg.sender?.id, isMyself, isSelfSent, mentionsMe, repliesToMe };
};

export const renderSystemEvent = (event: ICSystemEvent, contactNames?: Map<string, string>): string => {
  const t = formatTimestamp(event.timestampSec, event.utcOffsetMin);
  const actorAttr = 'actor' in event && event.actor ? ` actor="${escapeXml(formatSender(event.actor, contactNames))}"` : '';

  switch (event.kind) {
  case 'user_renamed':
    return `<event type="name_change" t="${t}" from_name="${escapeXml(formatSender(event.oldUser, contactNames))}" to_name="${escapeXml(formatSender(event.newUser, contactNames))}"/>`;

  case 'members_joined': {
    const members = event.members.map(m => formatSender(m, contactNames)).join(', ');
    return `<event type="members_joined" t="${t}"${actorAttr} members="${escapeXml(members)}"/>`;
  }

  case 'member_left':
    return `<event type="member_left" t="${t}"${actorAttr} member="${escapeXml(formatSender(event.member, contactNames))}"/>`;

  case 'chat_renamed': {
    const fromAttr = event.oldTitle != null ? ` from="${escapeXml(event.oldTitle)}"` : '';
    return `<event type="chat_renamed" t="${t}"${actorAttr}${fromAttr} to="${escapeXml(event.newTitle)}"/>`;
  }

  case 'chat_photo_changed':
    return `<event type="chat_photo_changed" t="${t}"${actorAttr}/>`;

  case 'chat_photo_deleted':
    return `<event type="chat_photo_deleted" t="${t}"${actorAttr}/>`;

  case 'message_pinned': {
    const preview = event.preview ? escapeXml(event.preview) : '';
    if (preview)
      return `<event type="message_pinned" t="${t}"${actorAttr} message_id="${escapeXml(event.messageId)}">${preview}</event>`;
    return `<event type="message_pinned" t="${t}"${actorAttr} message_id="${escapeXml(event.messageId)}"/>`;
  }

  default: {
    event satisfies never;
    return '';
  }
  }
};

// --- RuntimeEvent → XML ---

export const renderRuntimeEvent = (event: ICRuntimeEvent): string => {
  const t = formatTimestamp(event.timestampSec, event.utcOffsetMin);
  const attrs = [
    `type="${event.kind}"`,
    `task-id="${event.taskId}"`,
    `task-type="${escapeXml(event.taskType)}"`,
    `t="${t}"`,
  ];

  const parts: string[] = [];
  if (event.intention)
    parts.push(`<intention>${escapeXml(event.intention)}</intention>`);
  parts.push(`<final-summary>\n${escapeXml(event.finalSummary)}\n</final-summary>`);
  if (event.hasFullOutput)
    parts.push('<note>Full output available. Use read_task_output tool to view.</note>');

  return `<runtime-event ${attrs.join(' ')}>\n${parts.join('\n')}\n</runtime-event>`;
};

// --- Public API ---

export const render = (ic: IntermediateContext, params: RenderParams = {}): RenderedContext => {
  const segments: RenderedContextSegment[] = [];

  for (const node of ic.nodes) {
    if (params.compactCursorMs != null && node.receivedAtMs < params.compactCursorMs) continue;

    if (node.type === 'message') {
      const { content, senderId, isMyself, isSelfSent, mentionsMe, repliesToMe } = renderMessage(node, params);
      segments.push({ receivedAtMs: node.receivedAtMs, content, ...(senderId && { senderId }), ...(isMyself && { isMyself }), ...(isSelfSent && { isSelfSent }), ...(mentionsMe && { mentionsMe }), ...(repliesToMe && { repliesToMe }) });
    } else if (node.type === 'runtime_event') {
      const content = [{ type: 'text' as const, text: renderRuntimeEvent(node) }];
      segments.push({ receivedAtMs: node.receivedAtMs, content, isRuntimeEvent: true });
    } else {
      const content = [{ type: 'text' as const, text: renderSystemEvent(node, params.contactNames) }];
      segments.push({ receivedAtMs: node.receivedAtMs, content });
    }
  }

  return segments;
};

export const rcToXml = (rc: RenderedContext): string =>
  rc.map(seg =>
    seg.content
      .map(p => p.type === 'text' ? p.text : '[thumbnail]')
      .join('\n')).join('\n');
