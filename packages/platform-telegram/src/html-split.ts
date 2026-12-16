import {
  escapeHtmlAttr,
  escapeHtmlText,
  formatAttrs,
  parseHtmlTree,
} from './html-parser';
import type { ContainerTag, HtmlAttrs, HtmlNode, RawTag } from './html-parser';

export const TELEGRAM_MAX_MESSAGE_LENGTH = 4096;

type WrapperFrame =
  | { kind: 'element'; tag: ContainerTag; attrs: HtmlAttrs }
  | { kind: 'raw'; tag: RawTag; lang?: string };

interface StyledSpan {
  start: number;
  end: number;
  text: string;
  wrappers: readonly WrapperFrame[];
}

const graphemeSegmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });

const openWrapperTag = (frame: WrapperFrame): string => {
  if (frame.kind === 'element') return `<${frame.tag}${formatAttrs(frame.attrs)}>`;
  if (frame.tag === 'pre' && frame.lang)
    return `<pre><code class="language-${escapeHtmlAttr(frame.lang)}">`;
  return `<${frame.tag}>`;
};

const closeWrapperTag = (frame: WrapperFrame): string => {
  if (frame.kind === 'element') return `</${frame.tag}>`;
  if (frame.tag === 'pre' && frame.lang) return '</code></pre>';
  return `</${frame.tag}>`;
};

const flattenPlainTree = (
  nodes: readonly HtmlNode[],
): { plainText: string; spans: StyledSpan[] } => {
  const spans: StyledSpan[] = [];
  const plainParts: string[] = [];
  let offset = 0;

  const pushText = (text: string, wrappers: readonly WrapperFrame[]): void => {
    if (text.length === 0) return;
    spans.push({ start: offset, end: offset + text.length, text, wrappers });
    plainParts.push(text);
    offset += text.length;
  };

  const walk = (list: readonly HtmlNode[], wrappers: readonly WrapperFrame[]): void => {
    for (const node of list) {
      switch (node.kind) {
      case 'text':
        pushText(node.text, wrappers);
        break;
      case 'br':
        pushText('\n', wrappers);
        break;
      case 'hr':
        pushText('———', wrappers);
        break;
      case 'raw':
        pushText(node.text, [
          ...wrappers,
          { kind: 'raw', tag: node.tag, ...(node.lang ? { lang: node.lang } : {}) },
        ]);
        break;
      case 'element':
        walk(node.children, [
          ...wrappers,
          { kind: 'element', tag: node.tag, attrs: node.attrs },
        ]);
        break;
      }
    }
  };

  walk(nodes, []);
  return { plainText: plainParts.join(''), spans };
};

const findPlainSplitPoint = (
  plainText: string,
  start: number,
  maxChars: number,
): { chunkEnd: number; nextStart: number } => {
  const endLimit = start + maxChars;
  if (endLimit >= plainText.length)
    return { chunkEnd: plainText.length, nextStart: plainText.length };

  const paraIdx = plainText.lastIndexOf('\n\n', endLimit);
  if (paraIdx >= start) {
    let nextStart = paraIdx + 2;
    while (nextStart < plainText.length && plainText[nextStart] === '\n') nextStart++;
    return { chunkEnd: paraIdx, nextStart };
  }

  const lineIdx = plainText.lastIndexOf('\n', endLimit);
  if (lineIdx >= start)
    return { chunkEnd: lineIdx, nextStart: lineIdx + 1 };

  const windowSlice = plainText.slice(start, Math.min(plainText.length, endLimit + 128));
  let safeEnd = 0;
  for (const seg of graphemeSegmenter.segment(windowSlice)) {
    const segEnd = seg.index + seg.segment.length;
    if (segEnd > maxChars) break;
    safeEnd = segEnd;
  }
  if (safeEnd === 0) {
    const lastUnit = plainText.charCodeAt(endLimit - 1);
    safeEnd = maxChars > 1 && lastUnit >= 0xD800 && lastUnit <= 0xDBFF ? maxChars - 1 : maxChars;
  }
  return { chunkEnd: start + safeEnd, nextStart: start + safeEnd };
};

const renderStyledSlice = (
  spans: readonly StyledSpan[],
  start: number,
  end: number,
): string => {
  let out = '';
  let active: readonly WrapperFrame[] = [];

  for (const span of spans) {
    if (span.end <= start) continue;
    if (span.start >= end) break;
    const part = span.text.slice(Math.max(0, start - span.start), Math.min(span.text.length, end - span.start));

    let common = 0;
    while (common < active.length && common < span.wrappers.length && active[common] === span.wrappers[common])
      common++;

    for (let i = active.length - 1; i >= common; i--)
      out += closeWrapperTag(active[i]!);
    for (let i = common; i < span.wrappers.length; i++)
      out += openWrapperTag(span.wrappers[i]!);

    out += escapeHtmlText(part);
    active = span.wrappers;
  }

  for (let i = active.length - 1; i >= 0; i--)
    out += closeWrapperTag(active[i]!);

  return out;
};

/**
 * Splits canonical Telegram plain HTML into chunks whose decoded plain text
 * stays within `maxChars` (defaults to `TELEGRAM_MAX_MESSAGE_LENGTH`),
 * preferring paragraph (`\n\n`), line (`\n`), and grapheme boundaries while
 * closing and reopening formatting tags across chunks.
 */
export const splitTelegramPlainHtml = (
  html: string,
  maxChars = TELEGRAM_MAX_MESSAGE_LENGTH,
): string[] => {
  if (!Number.isInteger(maxChars) || maxChars <= 0)
    throw new RangeError(`maxChars must be a positive integer, got ${maxChars}`);

  const tree = parseHtmlTree(html);
  const { plainText, spans } = flattenPlainTree(tree);
  if (plainText.length <= maxChars) return [html];

  const chunks: string[] = [];
  let offset = 0;
  while (offset < plainText.length) {
    const { chunkEnd, nextStart } = findPlainSplitPoint(plainText, offset, maxChars);
    if (chunkEnd > offset && plainText.slice(offset, chunkEnd).trim().length > 0)
      chunks.push(renderStyledSlice(spans, offset, chunkEnd));
    offset = nextStart;
  }
  return chunks.length > 0 ? chunks : [html];
};
