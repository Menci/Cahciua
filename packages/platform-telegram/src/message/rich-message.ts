import { appendRichTextNodes } from '@cahciua/contracts';
import type { RichTextListItem, RichTextNode, RichTextTableCell, RichTextTableRow } from '@cahciua/contracts';
import { Api, Rich } from 'teleproto';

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
  if (text instanceof Api.TextImage)
    return [{ type: 'text', text: '[image]' }];
  return convertRichText(text.text);
};

const formatPageCaption = (caption: Api.PageCaption): string =>
  [
    Rich.renderRichText(caption.text, 'text'),
    Rich.renderRichText(caption.credit, 'text'),
  ].filter(Boolean).join(' — ');

const mediaPlaceholder = (kind: string, caption: Api.PageCaption): RichTextNode[] => {
  const cap = formatPageCaption(caption);
  return [{ type: 'text', text: cap !== '' ? `[${kind}: ${cap}]` : `[${kind}]` }];
};

const appendQuoteCaption = (children: RichTextNode[], captionText: Api.TypeRichText): RichTextNode[] => {
  const caption = convertRichText(captionText);
  if (caption.length === 0) return children;
  const out = [...children];
  if (out.length > 0) appendRichTextNodes(out, [{ type: 'text', text: '\n' }]);
  out.push({ type: 'footer', children: caption });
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

  if (block instanceof Api.PageBlockPhoto)
    return mediaPlaceholder('photo', block.caption);

  if (block instanceof Api.PageBlockVideo)
    return mediaPlaceholder('video', block.caption);

  if (block instanceof Api.PageBlockAudio)
    return mediaPlaceholder('audio', block.caption);

  if (block instanceof Api.PageBlockDocument)
    return mediaPlaceholder('document', block.caption);

  if (block instanceof Api.PageBlockCollage || block instanceof Api.PageBlockSlideshow) {
    const out = convertBlocks(block.items);
    const cap = formatPageCaption(block.caption);
    if (cap !== '') {
      if (out.length > 0) appendRichTextNodes(out, [{ type: 'text', text: '\n' }]);
      appendRichTextNodes(out, [{ type: 'text', text: cap }]);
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
    const cap = formatPageCaption(block.caption);
    const detail = cap || block.url;
    return [{ type: 'text', text: detail ? `[embed: ${detail}]` : '[embed]' }];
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

export const parseRichMessage = (
  richMessage: Api.RichMessage,
): { content: RichTextNode[]; plainText: string } => ({
  content: convertBlocks(richMessage.blocks),
  plainText: Rich.toPlainText(richMessage),
});
