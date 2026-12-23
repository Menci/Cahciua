import { appendRichTextNodes } from '@cahciua/contracts';
import type { RichTextListItem, RichTextNode, RichTextTableCell, RichTextTableRow } from '@cahciua/contracts';
import { Api, Rich } from 'teleproto';

import { apiDocumentToAttachment, apiPhotoToAttachment } from './media';
import type { Attachment } from './types';

export interface ParseRichMessageOptions {
  /** Base offset applied to attachment indices (e.g. when `message.media` precedes rich attachments). */
  readonly attachmentOffset?: number;
}

export interface ParsedRichMessage {
  readonly content: RichTextNode[];
  readonly plainText: string;
  readonly attachments: Attachment[];
  /** Downloadable MTProto media handles aligned 1-to-1 with `attachments`. */
  readonly mediaHandles: Api.TypeMessageMedia[];
}

const wrapChildren = (
  type: 'bold' | 'italic' | 'underline' | 'strike' | 'spoiler' | 'mark' | 'sub' | 'sup' | 'footer' | 'aside',
  children: RichTextNode[],
): RichTextNode[] => (children.length > 0 ? [{ type, children }] : []);

const buttonUrl = (type: Api.TypeInlineButtonType): string | undefined => {
  if (
    type instanceof Api.InlineButtonTypeUrl
    || type instanceof Api.InlineButtonTypeUrlAuth
    || type instanceof Api.InputInlineButtonTypeUrlAuth
    || type instanceof Api.InlineButtonTypeWebView
  ) {
    return type.url;
  }
  return undefined;
};

const wrapLink = (children: RichTextNode[], href: string, fallback: string): RichTextNode[] => [{
  type: 'link',
  href,
  children: children.length > 0 ? children : [{ type: 'text', text: fallback }],
}];

const trimBoundaryTextNodes = (nodes: RichTextNode[]): RichTextNode[] => {
  const out = nodes.map(node => (node.type === 'text' ? { ...node } : node));
  while (out.length > 0) {
    const first = out[0]!;
    if (first.type !== 'text') break;
    const trimmed = first.text.replace(/^\s+/, '');
    if (trimmed === '') out.shift();
    else {
      out[0] = { type: 'text', text: trimmed };
      break;
    }
  }
  while (out.length > 0) {
    const last = out[out.length - 1]!;
    if (last.type !== 'text') break;
    const trimmed = last.text.replace(/\s+$/, '');
    if (trimmed === '') out.pop();
    else {
      out[out.length - 1] = { type: 'text', text: trimmed };
      break;
    }
  }
  return out;
};

const HEADING_BLOCKS: ReadonlyArray<readonly [new (...args: never[]) => { text: Api.TypeRichText }, 1 | 2 | 3 | 4 | 5 | 6]> = [
  [Api.PageBlockTitle, 1],
  [Api.PageBlockHeading1, 1],
  [Api.PageBlockSubtitle, 2],
  [Api.PageBlockHeading2, 2],
  [Api.PageBlockHeader, 3],
  [Api.PageBlockHeading3, 3],
  [Api.PageBlockSubheader, 4],
  [Api.PageBlockHeading4, 4],
  [Api.PageBlockHeading5, 5],
  [Api.PageBlockHeading6, 6],
];

const renderNodesPlainText = (nodes: readonly RichTextNode[]): string => {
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
        parts.push('———');
        break;
      case 'list':
        node.items.forEach((item, idx) => {
          if (idx > 0) parts.push('\n');
          const prefix = node.ordered ? `${(node.start ?? 1) + idx}. ` : '- ';
          const check = item.checked !== undefined ? (item.checked ? '[x] ' : '[ ] ') : '';
          parts.push(`${prefix}${check}`);
          visit(item.children);
        });
        break;
      case 'table':
        if (node.caption && node.caption.length > 0) {
          visit(node.caption);
          if (node.rows.length > 0) parts.push('\n');
        }
        node.rows.forEach((row, rIdx) => {
          if (rIdx > 0) parts.push('\n');
          row.cells.forEach((cell, cIdx) => {
            if (cIdx > 0) parts.push(' | ');
            visit(cell.children);
          });
        });
        break;
      case 'details':
        visit(node.summary);
        if (node.children.length > 0) {
          parts.push('\n');
          visit(node.children);
        }
        break;
      case 'attachment':
        if (node.caption && node.caption.length > 0) visit(node.caption);
        break;
      default:
        visit(node.children);
        break;
      }
    }
  };
  visit(nodes);
  return parts.join('').replace(/\n{3,}/g, '\n\n').trim();
};

export const parseRichMessage = (
  richMessage: Api.RichMessage,
  options?: ParseRichMessageOptions,
): ParsedRichMessage => {
  const attachmentOffset = options?.attachmentOffset ?? 0;
  const photosById = new Map<string, Api.Photo>();
  for (const photo of richMessage.photos) {
    if (photo instanceof Api.Photo) photosById.set(String(photo.id), photo);
  }
  const docsById = new Map<string, Api.Document>();
  for (const doc of richMessage.documents) {
    if (doc instanceof Api.Document) docsById.set(String(doc.id), doc);
  }

  const attachments: Attachment[] = [];
  const mediaHandles: Api.TypeMessageMedia[] = [];
  const indexByKey = new Map<string, number>();

  const registerPhoto = (photoId: string): number | undefined => {
    const key = `photo:${photoId}`;
    const existing = indexByKey.get(key);
    if (existing !== undefined) return existing;
    const photo = photosById.get(photoId);
    if (!photo) return undefined;
    const index = attachmentOffset + attachments.length;
    attachments.push(apiPhotoToAttachment(photo));
    mediaHandles.push(new Api.MessageMediaPhoto({ photo }));
    indexByKey.set(key, index);
    return index;
  };

  const registerDocument = (
    docId: string,
    fallbackType: Attachment['type'],
    dims?: { readonly width?: number; readonly height?: number },
  ): number | undefined => {
    const key = `doc:${docId}`;
    const existing = indexByKey.get(key);
    if (existing !== undefined) return existing;
    const doc = docsById.get(docId);
    if (!doc) return undefined;
    const index = attachmentOffset + attachments.length;
    attachments.push(apiDocumentToAttachment(doc, {
      fallbackType,
      ...(dims?.width ? { width: dims.width } : {}),
      ...(dims?.height ? { height: dims.height } : {}),
    }));
    mediaHandles.push(new Api.MessageMediaDocument({ document: doc }));
    indexByKey.set(key, index);
    return index;
  };

  const convertLink = (text: Api.TypeRichText, href: string, bareLabel: string): RichTextNode[] => {
    const children = convertRichText(text);
    return bareLabel === Rich.renderRichText(text, 'text') ? children : wrapLink(children, href, bareLabel);
  };

  const convertButton = (text: Api.TypeRichText, type: Api.TypeInlineButtonType): RichTextNode[] => {
    const url = buttonUrl(type);
    return url ? convertLink(text, url, url) : convertRichText(text);
  };

  const convertRichText = (text: Api.TypeRichText): RichTextNode[] => {
    if (text instanceof Api.TextEmpty) return [];
    if (text instanceof Api.TextPlain)
      return text.text !== '' ? [{ type: 'text', text: text.text }] : [];
    if (text instanceof Api.TextConcat) {
      const out: RichTextNode[] = [];
      for (const part of text.texts) appendRichTextNodes(out, convertRichText(part));
      return out;
    }
    if (text instanceof Api.TextBold) return wrapChildren('bold', convertRichText(text.text));
    if (text instanceof Api.TextItalic) return wrapChildren('italic', convertRichText(text.text));
    if (text instanceof Api.TextUnderline) return wrapChildren('underline', convertRichText(text.text));
    if (text instanceof Api.TextStrike) return wrapChildren('strike', convertRichText(text.text));
    if (text instanceof Api.TextSpoiler) return wrapChildren('spoiler', convertRichText(text.text));
    if (text instanceof Api.TextMarked) return wrapChildren('mark', convertRichText(text.text));
    if (text instanceof Api.TextSubscript) return wrapChildren('sub', convertRichText(text.text));
    if (text instanceof Api.TextSuperscript) return wrapChildren('sup', convertRichText(text.text));
    if (text instanceof Api.TextFixed) {
      const raw = Rich.renderRichText(text.text, 'text');
      return raw !== '' ? [{ type: 'code', text: raw }] : [];
    }
    if (text instanceof Api.TextMath)
      return [{ type: 'math', text: text.source }];
    if (text instanceof Api.TextUrl)
      return convertLink(text.text, text.url, text.url);
    if (text instanceof Api.TextEmail)
      return convertLink(text.text, `mailto:${text.email}`, text.email);
    if (text instanceof Api.TextMentionName) {
      const userId = String(text.userId);
      return wrapLink(convertRichText(text.text), `tg://user?id=${userId}`, userId);
    }
    if (text instanceof Api.TextCustomEmoji) {
      return [{
        type: 'custom_emoji',
        id: String(text.documentId),
        fallback: text.alt,
      }];
    }
    if (text instanceof Api.TextButton)
      return convertButton(text.text, text.type);
    if (text instanceof Api.TextImage) {
      const index = registerDocument(String(text.documentId), 'photo', { width: text.w, height: text.h });
      return index !== undefined ? [{ type: 'attachment', index }] : [{ type: 'text', text: '[image]' }];
    }
    return convertRichText(text.text);
  };

  const convertPageCaption = (caption: Api.TypePageCaption): RichTextNode[] => {
    if (!(caption instanceof Api.PageCaption)) return [];
    const textNodes = trimBoundaryTextNodes(convertRichText(caption.text));
    const creditNodes = trimBoundaryTextNodes(convertRichText(caption.credit));
    if (textNodes.length === 0) return creditNodes;
    if (creditNodes.length === 0) return textNodes;
    const out: RichTextNode[] = [];
    appendRichTextNodes(out, textNodes);
    appendRichTextNodes(out, [{ type: 'text', text: ' — ' }]);
    appendRichTextNodes(out, creditNodes);
    return out;
  };

  const formatPageCaptionPlain = (caption: Api.TypePageCaption): string => {
    if (!(caption instanceof Api.PageCaption)) return '';
    return [
      Rich.renderRichText(caption.text, 'text').trim(),
      Rich.renderRichText(caption.credit, 'text').trim(),
    ].filter(Boolean).join(' — ');
  };

  const mediaPlaceholder = (kind: string, caption: Api.TypePageCaption): RichTextNode[] => {
    const cap = formatPageCaptionPlain(caption);
    return [{ type: 'text', text: cap !== '' ? `[${kind}: ${cap}]` : `[${kind}]` }];
  };

  const makeAttachmentNodes = (
    index: number | undefined,
    fallbackKind: string,
    caption: Api.TypePageCaption,
    opts?: { readonly spoiler?: boolean; readonly url?: string },
  ): RichTextNode[] => {
    if (index === undefined) return mediaPlaceholder(fallbackKind, caption);
    const captionNodes = convertPageCaption(caption);
    let node: RichTextNode = {
      type: 'attachment',
      index,
      ...(captionNodes.length > 0 ? { caption: captionNodes } : {}),
    };
    if (opts?.url)
      node = { type: 'link', href: opts.url, children: [node] };
    if (opts?.spoiler)
      node = { type: 'spoiler', children: [node] };
    return [node];
  };

  const appendQuoteCaption = (children: RichTextNode[], captionText: Api.TypeRichText): RichTextNode[] => {
    const caption = trimBoundaryTextNodes(convertRichText(captionText));
    if (caption.length === 0) return children;
    const out = [...children];
    if (out.length > 0) appendRichTextNodes(out, [{ type: 'text', text: '\n' }]);
    out.push({ type: 'footer', children: caption });
    return out;
  };

  const convertTableCell = (cell: Api.PageTableCell): RichTextTableCell => {
    const align = cell.alignCenter ? 'center' : cell.alignRight ? 'right' : undefined;
    return {
      ...(cell.header ? { header: true } : {}),
      ...(cell.colspan != null && cell.colspan > 1 ? { colspan: cell.colspan } : {}),
      ...(cell.rowspan != null && cell.rowspan > 1 ? { rowspan: cell.rowspan } : {}),
      ...(align ? { align } : {}),
      children: cell.text ? convertRichText(cell.text) : [],
    };
  };

  const convertListItem = (
    item: Api.TypePageListItem | Api.TypePageListOrderedItem,
  ): RichTextListItem => {
    const checked = item.checkbox ? Boolean(item.checked) : undefined;
    const children = item instanceof Api.PageListItemText || item instanceof Api.PageListOrderedItemText
      ? convertRichText(item.text)
      : convertBlocks(item.blocks);
    return {
      ...(checked !== undefined ? { checked } : {}),
      children,
    };
  };

  const convertBlock = (block: Api.TypePageBlock): RichTextNode[] => {
    if (block instanceof Api.PageBlockParagraph || block instanceof Api.PageBlockKicker)
      return convertRichText(block.text);

    for (const [Ctor, level] of HEADING_BLOCKS) {
      if (block instanceof Ctor) {
        const children = convertRichText(block.text);
        return children.length > 0 ? [{ type: 'heading', level, children }] : [];
      }
    }

    if (block instanceof Api.PageBlockPreformatted) {
      const text = Rich.renderRichText(block.text, 'text');
      return [{
        type: 'pre',
        text,
        ...(block.language !== '' ? { lang: block.language } : {}),
      }];
    }

    if (block instanceof Api.PageBlockBlockquote) {
      const children = appendQuoteCaption(convertRichText(block.text), block.caption);
      return children.length > 0
        ? [{ type: 'blockquote', ...(block.collapsed ? { expandable: true } : {}), children }]
        : [];
    }

    if (block instanceof Api.PageBlockPullquote) {
      const children = appendQuoteCaption(convertRichText(block.text), block.caption);
      return children.length > 0 ? [{ type: 'blockquote', children }] : [];
    }

    if (block instanceof Api.PageBlockBlockquoteBlocks) {
      const children = appendQuoteCaption(convertBlocks(block.blocks), block.caption);
      return children.length > 0 ? [{ type: 'blockquote', children }] : [];
    }

    if (block instanceof Api.PageBlockMath)
      return [{ type: 'math_block', text: block.source }];

    if (block instanceof Api.PageBlockTable) {
      const caption = convertRichText(block.title);
      const rows: RichTextTableRow[] = block.rows.map(row => ({
        cells: row.cells.map(convertTableCell),
      }));
      return [{
        type: 'table',
        ...(caption.length > 0 ? { caption } : {}),
        rows,
      }];
    }

    if (block instanceof Api.PageBlockList) {
      return [{
        type: 'list',
        ordered: false,
        items: block.items.map(convertListItem),
      }];
    }

    if (block instanceof Api.PageBlockOrderedList) {
      return [{
        type: 'list',
        ordered: true,
        ...(block.start != null ? { start: block.start } : {}),
        items: block.items.map(convertListItem),
      }];
    }

    if (block instanceof Api.PageBlockDetails) {
      return [{
        type: 'details',
        ...(block.open ? { open: true } : {}),
        summary: convertRichText(block.title),
        children: convertBlocks(block.blocks),
      }];
    }

    if (block instanceof Api.PageBlockDivider)
      return [{ type: 'hr' }];

    if (block instanceof Api.PageBlockFooter)
      return wrapChildren('footer', convertRichText(block.text));

    if (block instanceof Api.PageBlockThinking)
      return wrapChildren('aside', convertRichText(block.text));

    if (block instanceof Api.PageBlockAuthorDate)
      return convertRichText(block.author);

    if (block instanceof Api.PageBlockPhoto) {
      return makeAttachmentNodes(
        registerPhoto(String(block.photoId)),
        'photo',
        block.caption,
        {
          ...(block.spoiler ? { spoiler: true } : {}),
          ...(block.url ? { url: block.url } : {}),
        },
      );
    }

    if (block instanceof Api.PageBlockVideo) {
      return makeAttachmentNodes(
        registerDocument(String(block.videoId), 'video'),
        'video',
        block.caption,
        block.spoiler ? { spoiler: true } : undefined,
      );
    }

    if (block instanceof Api.PageBlockAudio) {
      return makeAttachmentNodes(
        registerDocument(String(block.audioId), 'audio'),
        'audio',
        block.caption,
      );
    }

    if (block instanceof Api.PageBlockDocument) {
      return makeAttachmentNodes(
        registerDocument(String(block.documentId), 'document'),
        'document',
        block.caption,
      );
    }

    if (block instanceof Api.PageBlockCollage || block instanceof Api.PageBlockSlideshow) {
      const out = convertBlocks(block.items);
      const captionNodes = convertPageCaption(block.caption);
      if (captionNodes.length > 0) {
        if (out.length > 0) appendRichTextNodes(out, [{ type: 'text', text: '\n' }]);
        out.push({ type: 'footer', children: captionNodes });
      }
      return out;
    }

    if (block instanceof Api.PageBlockCover)
      return convertBlock(block.cover);

    if (block instanceof Api.PageBlockButtonRow) {
      const out: RichTextNode[] = [];
      for (const button of block.buttons) {
        const nodes = convertButton(button.text, button.type);
        if (nodes.length === 0) continue;
        if (out.length > 0) appendRichTextNodes(out, [{ type: 'text', text: ' ' }]);
        appendRichTextNodes(out, nodes);
      }
      return out;
    }

    if (block instanceof Api.PageBlockEmbedPost)
      return convertBlocks(block.blocks);

    if (block instanceof Api.PageBlockEmbed) {
      const posterIndex = block.posterPhotoId != null ? registerPhoto(String(block.posterPhotoId)) : undefined;
      const cap = formatPageCaptionPlain(block.caption);
      const detail = cap || block.url;
      const out: RichTextNode[] = [];
      if (posterIndex !== undefined)
        out.push({ type: 'attachment', index: posterIndex });
      const label = detail ? `[embed: ${detail}]` : '[embed]';
      if (out.length > 0) appendRichTextNodes(out, [{ type: 'text', text: '\n' }]);
      appendRichTextNodes(out, [{ type: 'text', text: label }]);
      return out;
    }

    if (block instanceof Api.PageBlockMap)
      return mediaPlaceholder('map', block.caption);

    if (block instanceof Api.PageBlockChannel) {
      const title = !(block.channel instanceof Api.ChatEmpty) ? block.channel.title : '';
      return [{ type: 'text', text: title !== '' ? `[channel: ${title}]` : '[channel]' }];
    }

    if (block instanceof Api.PageBlockRelatedArticles) {
      const out = convertRichText(block.title);
      for (const article of block.articles) {
        if (out.length > 0) appendRichTextNodes(out, [{ type: 'text', text: '\n' }]);
        const title = article.title ?? '';
        const label = title !== '' ? title : article.url;
        appendRichTextNodes(out, article.url !== label
          ? [{ type: 'link', href: article.url, children: [{ type: 'text', text: label }] }]
          : [{ type: 'text', text: article.url }]);
      }
      return out;
    }

    return [];
  };

  const convertBlocks = (blocks: readonly Api.TypePageBlock[]): RichTextNode[] => {
    const out: RichTextNode[] = [];
    for (const block of blocks) {
      const nodes = convertBlock(block);
      if (nodes.length === 0) continue;
      if (out.length > 0) appendRichTextNodes(out, [{ type: 'text', text: '\n\n' }]);
      appendRichTextNodes(out, nodes);
    }
    return out;
  };

  const content = convertBlocks(richMessage.blocks);
  const plainText = attachments.length > 0
    ? renderNodesPlainText(content)
    : Rich.toPlainText(richMessage);

  return {
    content,
    plainText,
    attachments,
    mediaHandles,
  };
};
