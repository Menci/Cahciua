import {
  collectTableRows,
  escapeHtmlAttr,
  escapeHtmlText,
  flattenTableChildren,
  formatAttrs,
  isWhitespaceOnlyNode,
  splitDetailsChildren,
  trimInlineRunEdges,
} from './html-parser';
import type { ContainerTag, HtmlNode } from './html-parser';

const renderRawNode = (node: Extract<HtmlNode, { kind: 'raw' }>): string => {
  const escaped = escapeHtmlText(node.text);
  if (node.tag === 'pre') {
    return node.lang
      ? `<pre><code class="language-${escapeHtmlAttr(node.lang)}">${escaped}</code></pre>`
      : `<pre>${escaped}</pre>`;
  }
  return `<${node.tag}>${escaped}</${node.tag}>`;
};

const renderHtmlNodes = (
  nodes: readonly HtmlNode[],
  formatText: (text: string) => string,
  br: string,
  hr?: string,
): string =>
  nodes.map(node => {
    switch (node.kind) {
    case 'text':
      return formatText(node.text);
    case 'br':
      return br;
    case 'hr':
      if (hr === undefined) throw new Error('Unexpected <hr> node in plain HTML renderer');
      return hr;
    case 'raw':
      return renderRawNode(node);
    case 'element':
      return `<${node.tag}${formatAttrs(node.attrs)}>${renderHtmlNodes(node.children, formatText, br, hr)}</${node.tag}>`;
    }
  }).join('');

export const renderPlainHtml = (nodes: readonly HtmlNode[]): string =>
  renderHtmlNodes(nodes, escapeHtmlText, '\n');

const renderRichInlineNodes = (nodes: readonly HtmlNode[]): string =>
  renderHtmlNodes(nodes, text => escapeHtmlText(text).replace(/\n/g, '<br>'), '<br>', '<hr>');

const RICH_BLOCK_TAGS = new Set<ContainerTag>([
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'ul',
  'ol',
  'table',
  'blockquote',
  'details',
  'footer',
  'aside',
]);

const isRichBlockNode = (node: HtmlNode): boolean =>
  node.kind === 'hr'
  || (node.kind === 'raw' && (node.tag === 'pre' || node.tag === 'tg-math-block'))
  || (node.kind === 'element' && RICH_BLOCK_TAGS.has(node.tag));

const splitInlineParagraphs = (nodes: readonly HtmlNode[]): HtmlNode[][] => {
  const paragraphs: HtmlNode[][] = [];
  let current: HtmlNode[] = [];

  const flush = (): void => {
    const trimmed = trimInlineRunEdges(current);
    if (trimmed.length > 0) paragraphs.push(trimmed);
    current = [];
  };

  for (const node of nodes) {
    if (node.kind !== 'text') {
      current.push(node);
      continue;
    }
    const parts = node.text.split(/\n[ \t]*\n+/);
    if (parts.length === 1) {
      current.push(node);
      continue;
    }
    if (parts[0] !== '') current.push({ kind: 'text', text: parts[0]! });
    flush();
    for (let i = 1; i < parts.length - 1; i++) {
      current.push({ kind: 'text', text: parts[i]! });
      flush();
    }
    const tail = parts.at(-1)!;
    if (tail !== '') current.push({ kind: 'text', text: tail });
  }
  flush();
  return paragraphs;
};

const renderRichBlockNode = (node: HtmlNode): string => {
  if (node.kind === 'hr') return '<hr>';
  if (node.kind === 'raw') return renderRawNode(node);
  if (node.kind !== 'element') return renderRichInlineNodes([node]);

  const attrs = formatAttrs(node.attrs);
  switch (node.tag) {
  case 'h1':
  case 'h2':
  case 'h3':
  case 'h4':
  case 'h5':
  case 'h6':
  case 'caption':
  case 'summary':
  case 'th':
  case 'td':
    return `<${node.tag}${attrs}>${renderRichInlineNodes(trimInlineRunEdges(node.children))}</${node.tag}>`;
  case 'ul':
  case 'ol': {
    const items = node.children
      .filter(child => !isWhitespaceOnlyNode(child))
      .map(child => {
        if (child.kind === 'element' && child.tag === 'li')
          return `<li>${renderRichFlow(child.children, 'multi-only')}</li>`;
        return renderRichBlockNode(child);
      });
    return `<${node.tag}${attrs}>${items.join('')}</${node.tag}>`;
  }
  case 'table': {
    const rows = flattenTableChildren(node.children).map(child => {
      if (child.kind === 'element' && child.tag === 'tr') {
        const cells = child.children
          .filter(c => !isWhitespaceOnlyNode(c))
          .map(renderRichBlockNode);
        return `<tr>${cells.join('')}</tr>`;
      }
      return renderRichBlockNode(child);
    });
    return `<table${attrs}>${rows.join('')}</table>`;
  }
  case 'details': {
    const { summaries, body } = splitDetailsChildren(node.children);
    const summaryHtml = summaries.map(renderRichBlockNode).join('');
    const bodyHtml = renderRichFlow(body, 'always');
    return `<details${attrs}>${summaryHtml}${bodyHtml}</details>`;
  }
  case 'blockquote':
  case 'footer':
  case 'aside':
    return `<${node.tag}${attrs}>${renderRichFlow(node.children, 'multi-only')}</${node.tag}>`;
  default:
    return `<${node.tag}${attrs}>${renderRichInlineNodes(node.children)}</${node.tag}>`;
  }
};

export const renderRichFlow = (nodes: readonly HtmlNode[], paragraphWrapping: 'always' | 'multi-only'): string => {
  const parts: string[] = [];
  let inlineBuf: HtmlNode[] = [];

  const flushInline = (): void => {
    if (inlineBuf.length === 0) return;
    const paragraphs = splitInlineParagraphs(inlineBuf);
    inlineBuf = [];
    if (paragraphs.length === 0) return;
    const wrap = paragraphWrapping === 'always' || paragraphs.length > 1;
    for (const para of paragraphs) {
      const rendered = renderRichInlineNodes(para);
      parts.push(wrap ? `<p>${rendered}</p>` : rendered);
    }
  };

  for (const node of nodes) {
    if (isRichBlockNode(node)) {
      flushInline();
      parts.push(renderRichBlockNode(node));
    } else {
      inlineBuf.push(node);
    }
  }
  flushInline();
  return parts.join('');
};

type CaptionChunk =
  | { kind: 'flow'; text: string }
  | { kind: 'raw'; text: string };

const trimTrailingFlowNewlines = (chunks: readonly CaptionChunk[]): CaptionChunk[] => {
  const out = [...chunks];
  while (out.length > 0) {
    const last = out.at(-1)!;
    if (last.kind !== 'flow') break;
    const trimmed = last.text.replace(/\n+$/, '');
    if (trimmed === '') out.pop();
    else {
      out[out.length - 1] = { kind: 'flow', text: trimmed };
      break;
    }
  }
  return out;
};

const collapseCaptionChunks = (chunks: readonly CaptionChunk[]): string => {
  let out = '';
  let flowBuf = '';
  const flushFlow = (): void => {
    if (flowBuf === '') return;
    out += flowBuf.replace(/\n{3,}/g, '\n\n');
    flowBuf = '';
  };
  for (const chunk of chunks) {
    if (chunk.kind === 'raw') {
      flushFlow();
      out += chunk.text;
    } else {
      flowBuf += chunk.text;
    }
  }
  flushFlow();
  return out;
};

const renderCaptionNodes = (nodes: readonly HtmlNode[], listDepth: number): CaptionChunk[] => {
  const chunks: CaptionChunk[] = [];
  let afterBlockBreak = false;

  const pushChunk = (chunk: CaptionChunk): void => {
    if (chunk.text !== '') chunks.push(chunk);
  };
  const appendInlineChunk = (chunk: CaptionChunk): void => {
    afterBlockBreak = false;
    pushChunk(chunk);
  };
  const appendInlineChunks = (items: readonly CaptionChunk[]): void => {
    afterBlockBreak = false;
    for (const item of items) pushChunk(item);
  };
  const appendBlockChunks = (items: readonly CaptionChunk[]): void => {
    const last = chunks.at(-1);
    if (last && !last.text.endsWith('\n'))
      chunks.push({ kind: 'flow', text: '\n' });
    for (const item of items) pushChunk(item);
    afterBlockBreak = true;
  };

  for (const node of nodes) {
    switch (node.kind) {
    case 'text': {
      const text = afterBlockBreak && node.text.startsWith('\n')
        ? node.text.slice(1)
        : node.text;
      appendInlineChunk({ kind: 'flow', text: escapeHtmlText(text) });
      break;
    }
    case 'br':
      appendInlineChunk({ kind: 'flow', text: '\n' });
      break;
    case 'hr':
      appendBlockChunks([{ kind: 'flow', text: '———\n' }]);
      break;
    case 'raw':
      if (node.tag === 'tg-math')
        appendInlineChunk({ kind: 'raw', text: `<code>${escapeHtmlText(node.text)}</code>` });
      else if (node.tag === 'tg-math-block')
        appendBlockChunks([{ kind: 'raw', text: `<pre>${escapeHtmlText(node.text)}</pre>` }, { kind: 'flow', text: '\n' }]);
      else
        appendInlineChunk({ kind: 'raw', text: renderRawNode(node) });
      break;
    case 'element':
      switch (node.tag) {
      case 'b':
      case 'i':
      case 'u':
      case 's':
      case 'tg-spoiler':
      case 'a':
      case 'blockquote':
        appendInlineChunks([
          { kind: 'flow', text: `<${node.tag}${formatAttrs(node.attrs)}>` },
          ...renderCaptionNodes(node.children, listDepth),
          { kind: 'flow', text: `</${node.tag}>` },
        ]);
        break;
      case 'h1':
      case 'h2':
      case 'h3':
      case 'h4':
      case 'h5':
      case 'h6':
        appendBlockChunks([
          { kind: 'flow', text: '<b>' },
          ...renderCaptionNodes(trimInlineRunEdges(node.children), listDepth),
          { kind: 'flow', text: '</b>\n' },
        ]);
        break;
      case 'footer':
      case 'aside':
        appendBlockChunks([
          ...renderCaptionNodes(trimInlineRunEdges(node.children), listDepth),
          { kind: 'flow', text: '\n' },
        ]);
        break;
      case 'ul':
      case 'ol': {
        const items = node.children.filter(c => !isWhitespaceOnlyNode(c));
        const start = typeof node.attrs.start === 'string' ? parseInt(node.attrs.start, 10) : 1;
        const reversed = node.attrs.reversed === true;
        const indent = '  '.repeat(listDepth);
        const listChunks: CaptionChunk[] = [];
        for (let i = 0; i < items.length; i++) {
          const item = items[i]!;
          const num = reversed ? start - i : start + i;
          const prefix = node.tag === 'ol' ? `${num}. ` : '• ';
          const itemChildren = item.kind === 'element' && item.tag === 'li' ? item.children : [item];
          const inner = trimTrailingFlowNewlines(renderCaptionNodes(trimInlineRunEdges(itemChildren), listDepth + 1));
          listChunks.push({ kind: 'flow', text: `${indent}${prefix}` }, ...inner, { kind: 'flow', text: '\n' });
        }
        if (listChunks.length > 0) appendBlockChunks(listChunks);
        break;
      }
      case 'li':
        appendBlockChunks([
          { kind: 'flow', text: '• ' },
          ...renderCaptionNodes(trimInlineRunEdges(node.children), listDepth),
          { kind: 'flow', text: '\n' },
        ]);
        break;
      case 'table': {
        const tableChunks: CaptionChunk[] = [];
        for (const entry of collectTableRows(node.children)) {
          if (entry.kind === 'caption') {
            const cap = renderCaptionNodes(trimInlineRunEdges(entry.nodes), listDepth);
            if (cap.length > 0)
              tableChunks.push({ kind: 'flow', text: '<b>' }, ...cap, { kind: 'flow', text: '</b>\n' });
          } else {
            for (let i = 0; i < entry.cells.length; i++) {
              if (i > 0) tableChunks.push({ kind: 'flow', text: ' | ' });
              tableChunks.push(...renderCaptionNodes(trimInlineRunEdges(entry.cells[i]!), listDepth));
            }
            tableChunks.push({ kind: 'flow', text: '\n' });
          }
        }
        if (tableChunks.length > 0) appendBlockChunks(tableChunks);
        break;
      }
      case 'details': {
        const { summaries, body } = splitDetailsChildren(node.children);
        const detailsChunks: CaptionChunk[] = [];
        for (const summary of summaries) {
          const sum = renderCaptionNodes(trimInlineRunEdges(summary.children), listDepth);
          if (sum.length > 0)
            detailsChunks.push({ kind: 'flow', text: '<b>' }, ...sum, { kind: 'flow', text: '</b>\n' });
        }
        const degradedBody = trimTrailingFlowNewlines(renderCaptionNodes(trimInlineRunEdges(body), listDepth));
        if (degradedBody.length > 0)
          detailsChunks.push(...degradedBody, { kind: 'flow', text: '\n' });
        if (detailsChunks.length > 0) appendBlockChunks(detailsChunks);
        break;
      }
      default:
        appendInlineChunks(renderCaptionNodes(node.children, listDepth));
        break;
      }
      break;
    }
  }

  return chunks;
};

// Telegram media captions do not support RichMessage, so rich-only nodes degrade to plain HTML.
export const renderCaptionDegraded = (nodes: readonly HtmlNode[]): string =>
  collapseCaptionChunks(trimTrailingFlowNewlines(renderCaptionNodes(nodes, 0)));
