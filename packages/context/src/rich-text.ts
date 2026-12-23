import type { ChatForwardInfo, ChatUser, RichTextNode } from '@cahciua/contracts';

import { nonEmpty, renderCustomEmojiXml, safePrefix } from './visual';
import type { CustomEmojiLookup } from './visual';
import { el, frag } from './xml';
import type { XmlAttrs, XmlChild, XmlElement } from './xml';

const REPLY_PREVIEW_MAX_CHARS = 100;

const pad2 = (n: number): string => String(n).padStart(2, '0');

export const formatTimestamp = (epochSec: number, utcOffsetMin: number): string => {
  const d = new Date((epochSec + utcOffsetMin * 60) * 1000);
  const sign = utcOffsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(utcOffsetMin);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}T${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
};

export const formatSender = (user: ChatUser): string => {
  const displayName = nonEmpty(user.contactName) ?? (user.displayName !== '' ? user.displayName : (user.username ?? user.id));
  return user.username && user.username !== displayName ? `${displayName} (@${user.username})` : displayName;
};

export const formatForwardOrigin = (info: ChatForwardInfo): string =>
  (info.sender ? formatSender(info.sender) : undefined)
  ?? info.senderName
  ?? (info.fromUserId ? `user:${info.fromUserId}` : undefined)
  ?? (info.fromChatId ? `chat:${info.fromChatId}` : undefined)
  ?? 'unknown';

export const resolveOriginalName = (user: ChatUser): string =>
  nonEmpty(user.displayName) ?? nonEmpty(user.username) ?? user.id;

const SIMPLE_HTML_TAGS = {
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

const htmlInline = (tag: string, attrs?: XmlAttrs | null, children?: readonly XmlChild[] | XmlChild): XmlElement =>
  el(tag, attrs, children, { syntax: 'html' });

const htmlBlock = (tag: string, attrs?: XmlAttrs | null, children?: readonly XmlChild[] | XmlChild): XmlElement =>
  el(tag, attrs, children, { block: true, syntax: 'html' });

export type InlineAttachmentRenderer = (
  index: number,
  caption?: readonly RichTextNode[],
) => XmlChild;

const richTextNodeToXml = (
  node: RichTextNode,
  lookupCustomEmoji: CustomEmojiLookup,
  renderAttachment?: InlineAttachmentRenderer,
): XmlChild => {
  switch (node.type) {
  case 'text':
    return node.text;
  case 'code':
    return htmlInline('code', null, node.text);
  case 'pre':
    return htmlInline('pre', { lang: nonEmpty(node.lang) }, node.text);
  case 'math':
    return htmlInline('math', null, node.text);
  case 'math_block':
    return htmlInline('math-block', null, node.text);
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
    return htmlInline(SIMPLE_HTML_TAGS[node.type], null, richTextToXml(node.children, lookupCustomEmoji, renderAttachment));
  case 'blockquote':
    return htmlInline('blockquote', { expandable: node.expandable }, richTextToXml(node.children, lookupCustomEmoji, renderAttachment));
  case 'link':
    return htmlInline('a', { href: node.href }, richTextToXml(node.children, lookupCustomEmoji, renderAttachment));
  case 'heading':
    return htmlInline(`h${node.level}`, null, richTextToXml(node.children, lookupCustomEmoji, renderAttachment));
  case 'list':
    return htmlBlock(
      node.ordered ? 'ol' : 'ul',
      node.ordered && node.start != null ? { start: node.start } : null,
      node.items.map(item => htmlInline('li', null, [
        ...(item.checked !== undefined ? [item.checked ? '[x] ' : '[ ] '] : []),
        ...richTextToXml(item.children, lookupCustomEmoji, renderAttachment),
      ])),
    );
  case 'table':
    return htmlBlock('table', null, [
      ...(node.caption && node.caption.length > 0
        ? [htmlInline('caption', null, richTextToXml(node.caption, lookupCustomEmoji, renderAttachment))]
        : []),
      ...node.rows.map(row => htmlInline('tr', null, row.cells.map(cell => htmlInline(
        cell.header ? 'th' : 'td',
        { colspan: cell.colspan, rowspan: cell.rowspan, align: cell.align },
        richTextToXml(cell.children, lookupCustomEmoji, renderAttachment),
      )))),
    ]);
  case 'details':
    return htmlBlock('details', { open: node.open }, [
      htmlInline('summary', null, richTextToXml(node.summary, lookupCustomEmoji, renderAttachment)),
      frag(richTextToXml(node.children, lookupCustomEmoji, renderAttachment)),
    ]);
  case 'hr':
    return el('hr', null, undefined, { syntax: 'html-void' });
  case 'custom_emoji':
    return renderCustomEmojiXml(node, lookupCustomEmoji);
  case 'contact':
    return el('contact', { name: node.name, phone: node.phone, uid: nonEmpty(node.uid) }, nonEmpty(node.vcard));
  case 'attachment':
    if (renderAttachment) return renderAttachment(node.index, node.caption);
    if (node.caption && node.caption.length > 0)
      return frag(['[media: ', ...richTextToXml(node.caption, lookupCustomEmoji), ']']);
    return '[media]';
  }
};

export const richTextToXml = (
  nodes: readonly RichTextNode[],
  lookupCustomEmoji: CustomEmojiLookup,
  renderAttachment?: InlineAttachmentRenderer,
): XmlChild[] =>
  nodes.map(node => richTextNodeToXml(node, lookupCustomEmoji, renderAttachment));

export const truncateXmlPreview = (nodes: readonly XmlChild[], maxLen = REPLY_PREVIEW_MAX_CHARS): XmlChild[] => {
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
      if (child === null || child === undefined || child === false) continue;
      if (typeof child === 'string') {
        const kept = consumeText(child);
        if (kept !== null) out.push(kept);
        continue;
      }
      if (child.kind === 'image') {
        out.push(child);
        continue;
      }
      if (child.kind === 'xml_fragment') {
        const next = walk(child.children);
        if (next.length > 0) out.push(frag(next));
        continue;
      }
      // Treat `<custom-emoji>` and empty tags as atomic leaves so preview truncation never slices inside `<image>`.
      if (child.tag === 'custom-emoji' || child.children.length === 0) {
        if (remaining <= 0) {
          truncated = true;
          break;
        }
        remaining = Math.max(0, remaining - 1);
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

export const extractPlainText = (nodes: readonly RichTextNode[]): string => {
  const parts: string[] = [];
  const visit = (list: readonly RichTextNode[]): void => {
    for (const node of list) {
      switch (node.type) {
      case 'text':
      case 'code':
      case 'pre':
      case 'math':
      case 'math_block':
        parts.push(node.text);
        break;
      case 'custom_emoji':
        if (node.fallback) parts.push(node.fallback);
        break;
      case 'contact':
        parts.push(node.name);
        break;
      case 'hr':
        break;
      case 'list':
        for (const item of node.items) visit(item.children);
        break;
      case 'table':
        if (node.caption) visit(node.caption);
        for (const row of node.rows) {
          for (const cell of row.cells) visit(cell.children);
        }
        break;
      case 'details':
        visit(node.summary);
        visit(node.children);
        break;
      case 'attachment':
        if (node.caption) visit(node.caption);
        break;
      default:
        visit(node.children);
        break;
      }
    }
  };
  visit(nodes);
  return parts.join('').trim();
};
