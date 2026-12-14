interface PreparedTelegramHtml {
  mode: 'plain' | 'rich';
  html: string;
  plainText: string;
  mentionUserIds: string[];
  linkUrls: string[];
}

interface PreparedTelegramCaptionHtml {
  html: string;
  mentionUserIds: string[];
}

type RawTag = 'code' | 'pre' | 'tg-math' | 'tg-math-block';

const PLAIN_CONTAINER_TAGS = ['b', 'i', 'u', 's', 'tg-spoiler', 'a', 'blockquote'] as const;

const RICH_CONTAINER_TAGS = [
  'mark',
  'sub',
  'sup',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'ul',
  'ol',
  'li',
  'table',
  'caption',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'details',
  'summary',
  'footer',
  'aside',
] as const;

type ContainerTag =
  | (typeof PLAIN_CONTAINER_TAGS)[number]
  | (typeof RICH_CONTAINER_TAGS)[number];

type HtmlAttrs = Record<string, string | true>;

type HtmlNode =
  | { kind: 'text'; text: string }
  | { kind: 'br' }
  | { kind: 'hr' }
  | { kind: 'raw'; tag: RawTag; text: string; lang?: string }
  | { kind: 'element'; tag: ContainerTag; attrs: HtmlAttrs; children: HtmlNode[] };

type ParsedTagToken =
  | { kind: 'close'; rawName: string; endPos: number }
  | { kind: 'open'; rawName: string; attrs: HtmlAttrs; selfClosing: boolean; endPos: number };

const KNOWN_ENTITY_RE = /&(?:(amp|lt|gt|quot|apos|nbsp)|#(\d{1,7})|#x([0-9a-fA-F]{1,6}));/gi;
const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00A0',
};

const decodeKnownEntities = (text: string): string => {
  if (!text.includes('&')) return text;
  return text.replace(KNOWN_ENTITY_RE, (whole, named?: string, dec?: string, hex?: string) => {
    if (named) return NAMED_ENTITIES[named.toLowerCase()]!;
    const code = hex ? parseInt(hex, 16) : parseInt(dec!, 10);
    return code <= 0x10FFFF && (code < 0xD800 || code > 0xDFFF)
      ? String.fromCodePoint(code)
      : whole;
  });
};

const escapeHtmlText = (text: string): string =>
  text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

const escapeHtmlAttr = (text: string): string =>
  escapeHtmlText(text).replace(/"/g, '&quot;');

const formatAttrs = (attrs: HtmlAttrs): string => {
  let out = '';
  for (const [key, value] of Object.entries(attrs)) {
    out += value === true ? ` ${key}` : ` ${key}="${escapeHtmlAttr(value)}"`;
  }
  return out;
};

const isWhitespace = (ch: string | undefined): boolean =>
  ch === ' ' || ch === '\t' || ch === '\n';

const tryParseTag = (input: string, start: number): ParsedTagToken | null => {
  const len = input.length;
  if (input[start] !== '<') return null;
  let pos = start + 1;
  let isClosing = false;
  if (input[pos] === '/') {
    isClosing = true;
    pos++;
  }
  const nameStart = pos;
  if (pos >= len || !/[a-zA-Z]/.test(input[pos]!)) return null;
  pos++;
  while (pos < len && /[a-zA-Z0-9-]/.test(input[pos]!)) pos++;
  const rawName = input.slice(nameStart, pos).toLowerCase();

  if (isClosing) {
    while (pos < len && isWhitespace(input[pos])) pos++;
    if (input[pos] !== '>') return null;
    return { kind: 'close', rawName, endPos: pos + 1 };
  }

  const attrs: HtmlAttrs = {};

  while (pos < len) {
    const hadSpace = isWhitespace(input[pos]);
    while (pos < len && isWhitespace(input[pos])) pos++;
    if (pos >= len) return null;
    if (input[pos] === '>') return { kind: 'open', rawName, attrs, selfClosing: false, endPos: pos + 1 };
    if (input[pos] === '/' && input[pos + 1] === '>')
      return { kind: 'open', rawName, attrs, selfClosing: true, endPos: pos + 2 };
    if (!hadSpace) return null;

    const attrStart = pos;
    if (!/[a-zA-Z_:]/.test(input[pos]!)) return null;
    pos++;
    while (pos < len && /[a-zA-Z0-9_.:-]/.test(input[pos]!)) pos++;
    const attrName = input.slice(attrStart, pos).toLowerCase();

    while (pos < len && isWhitespace(input[pos])) pos++;
    if (input[pos] === '=') {
      pos++;
      while (pos < len && isWhitespace(input[pos])) pos++;
      if (pos >= len) return null;
      const quote = input[pos];
      let rawVal: string;
      if (quote === '"' || quote === "'") {
        pos++;
        const valStart = pos;
        const closeIdx = input.indexOf(quote, pos);
        if (closeIdx === -1) return null;
        rawVal = input.slice(valStart, closeIdx);
        pos = closeIdx + 1;
      } else {
        const valStart = pos;
        while (pos < len && !isWhitespace(input[pos]) && !/["'=<>`]/.test(input[pos]!)) pos++;
        if (pos === valStart) return null;
        rawVal = input.slice(valStart, pos);
      }
      attrs[attrName] = decodeKnownEntities(rawVal);
    } else {
      attrs[attrName] = true;
    }
  }
  return null;
};

const parseBoolAttr = (value: string | true | undefined): boolean =>
  value === true || (typeof value === 'string' && value.trim().toLowerCase() !== 'false');

const RAW_TAG_MAP: ReadonlyMap<string, RawTag> = new Map<string, RawTag>([
  ['code', 'code'],
  ['pre', 'pre'],
  ['math', 'tg-math'],
  ['tg-math', 'tg-math'],
  ['math-block', 'tg-math-block'],
  ['tg-math-block', 'tg-math-block'],
]);

const CONTAINER_TAG_MAP: ReadonlyMap<string, ContainerTag> = new Map<string, ContainerTag>([
  ...[...PLAIN_CONTAINER_TAGS, ...RICH_CONTAINER_TAGS].map(tag => [tag, tag] as const),
  ['strong', 'b'],
  ['em', 'i'],
  ['ins', 'u'],
  ['del', 's'],
  ['strike', 's'],
  ['spoiler', 'tg-spoiler'],
]);

const resolveContainerOpen = (
  rawName: string,
  rawAttrs: HtmlAttrs,
): { tag: ContainerTag; attrs: HtmlAttrs } | null => {
  if (rawName === 'span') {
    const cls = rawAttrs.class;
    if (typeof cls === 'string' && cls.split(/\s+/).includes('tg-spoiler'))
      return { tag: 'tg-spoiler', attrs: {} };
    return null;
  }

  const tag = CONTAINER_TAG_MAP.get(rawName);
  if (!tag) return null;

  switch (tag) {
  case 'a': {
    const href = typeof rawAttrs.href === 'string' ? rawAttrs.href.trim() : '';
    return href !== '' ? { tag, attrs: { href } } : null;
  }
  case 'blockquote':
    return { tag, attrs: parseBoolAttr(rawAttrs.expandable) ? { expandable: true } : {} };
  case 'ol': {
    const attrs: HtmlAttrs = {};
    if (typeof rawAttrs.start === 'string' && /^-?\d+$/.test(rawAttrs.start.trim()))
      attrs.start = rawAttrs.start.trim();
    if (typeof rawAttrs.type === 'string' && /^[1aAiI]$/.test(rawAttrs.type.trim()))
      attrs.type = rawAttrs.type.trim();
    if (parseBoolAttr(rawAttrs.reversed)) attrs.reversed = true;
    return { tag, attrs };
  }
  case 'details':
    return { tag, attrs: parseBoolAttr(rawAttrs.open) ? { open: true } : {} };
  case 'table': {
    const attrs: HtmlAttrs = {};
    if (parseBoolAttr(rawAttrs.bordered)) attrs.bordered = true;
    if (parseBoolAttr(rawAttrs.striped)) attrs.striped = true;
    if (parseBoolAttr(rawAttrs.compact)) attrs.compact = true;
    return { tag, attrs };
  }
  case 'th':
  case 'td': {
    const attrs: HtmlAttrs = {};
    if (typeof rawAttrs.colspan === 'string' && /^[1-9]\d*$/.test(rawAttrs.colspan.trim()))
      attrs.colspan = rawAttrs.colspan.trim();
    if (typeof rawAttrs.rowspan === 'string' && /^[1-9]\d*$/.test(rawAttrs.rowspan.trim()))
      attrs.rowspan = rawAttrs.rowspan.trim();
    if (typeof rawAttrs.align === 'string' && /^(?:left|center|right)$/i.test(rawAttrs.align.trim()))
      attrs.align = rawAttrs.align.trim().toLowerCase();
    if (typeof rawAttrs.valign === 'string' && /^(?:top|middle|bottom)$/i.test(rawAttrs.valign.trim()))
      attrs.valign = rawAttrs.valign.trim().toLowerCase();
    return { tag, attrs };
  }
  default:
    return { tag, attrs: {} };
  }
};

const extractCodeLanguage = (cls: string | true | undefined): string | undefined => {
  if (typeof cls !== 'string') return undefined;
  for (const token of cls.split(/\s+/)) {
    if (token.startsWith('language-') && token.length > 9)
      return token.slice(9);
  }
  return undefined;
};

const tryParseRawElement = (
  input: string,
  token: Extract<ParsedTagToken, { kind: 'open' }>,
  canonical: RawTag,
): { node: Extract<HtmlNode, { kind: 'raw' }>; endPos: number } | null => {
  if (token.selfClosing) return null;

  const preLang = canonical === 'pre' && typeof token.attrs.lang === 'string' && token.attrs.lang.trim() !== ''
    ? token.attrs.lang.trim()
    : undefined;

  if (canonical === 'pre') {
    const innerTag = tryParseTag(input, token.endPos);
    if (innerTag?.kind === 'open' && !innerTag.selfClosing && innerTag.rawName === 'code') {
      const closeCodePre = /<\/code\s*>\s*<\/pre\s*>/gi;
      closeCodePre.lastIndex = innerTag.endPos;
      const match = closeCodePre.exec(input);
      if (match) {
        const lang = preLang ?? extractCodeLanguage(innerTag.attrs.class);
        return {
          node: {
            kind: 'raw',
            tag: 'pre',
            text: decodeKnownEntities(input.slice(innerTag.endPos, match.index)),
            ...(lang ? { lang } : {}),
          },
          endPos: match.index + match[0].length,
        };
      }
    }
  }

  const closeRe = new RegExp(`</${token.rawName}\\s*>`, 'gi');
  closeRe.lastIndex = token.endPos;
  const closeMatch = closeRe.exec(input);
  if (!closeMatch) return null;
  return {
    node: {
      kind: 'raw',
      tag: canonical,
      text: decodeKnownEntities(input.slice(token.endPos, closeMatch.index)),
      ...(preLang ? { lang: preLang } : {}),
    },
    endPos: closeMatch.index + closeMatch[0].length,
  };
};

interface OpenFrame {
  rawName: string;
  tag: ContainerTag;
  attrs: HtmlAttrs;
  children: HtmlNode[];
}

const parseHtmlTree = (rawInput: string): HtmlNode[] => {
  const input = rawInput.replace(/\r\n?/g, '\n');
  const root: HtmlNode[] = [];
  const stack: OpenFrame[] = [];
  const currentChildren = (): HtmlNode[] => stack.at(-1)?.children ?? root;
  const closeFramesTo = (depth: number): void => {
    while (stack.length > depth) {
      const closed = stack.pop()!;
      currentChildren().push({
        kind: 'element',
        tag: closed.tag,
        attrs: closed.attrs,
        children: closed.children,
      });
    }
  };

  let pos = 0;
  let textStart = 0;
  const flushText = (end: number): void => {
    if (end > textStart)
      currentChildren().push({ kind: 'text', text: decodeKnownEntities(input.slice(textStart, end)) });
  };

  while (pos < input.length) {
    const lt = input.indexOf('<', pos);
    if (lt === -1) break;

    const token = tryParseTag(input, lt);
    if (!token) {
      pos = lt + 1;
      continue;
    }

    if (token.kind === 'close') {
      const targetCanonical = CONTAINER_TAG_MAP.get(token.rawName);
      let matchIdx = -1;
      for (let i = stack.length - 1; i >= 0; i--) {
        const frame = stack[i]!;
        if (frame.rawName === token.rawName || (targetCanonical !== undefined && frame.tag === targetCanonical)) {
          matchIdx = i;
          break;
        }
      }
      if (matchIdx === -1) {
        pos = lt + 1;
        continue;
      }
      flushText(lt);
      closeFramesTo(matchIdx);
      pos = token.endPos;
      textStart = pos;
      continue;
    }

    if (token.rawName === 'br' || token.rawName === 'hr') {
      flushText(lt);
      currentChildren().push({ kind: token.rawName });
      pos = token.endPos;
      textStart = pos;
      continue;
    }

    const rawTag = RAW_TAG_MAP.get(token.rawName);
    if (rawTag !== undefined) {
      const rawParsed = tryParseRawElement(input, token, rawTag);
      if (rawParsed) {
        flushText(lt);
        currentChildren().push(rawParsed.node);
        pos = rawParsed.endPos;
        textStart = pos;
        continue;
      }
      pos = lt + 1;
      continue;
    }

    const container = resolveContainerOpen(token.rawName, token.attrs);
    if (!container) {
      pos = lt + 1;
      continue;
    }

    flushText(lt);
    if (token.selfClosing) {
      currentChildren().push({
        kind: 'element',
        tag: container.tag,
        attrs: container.attrs,
        children: [],
      });
    } else {
      stack.push({
        rawName: token.rawName,
        tag: container.tag,
        attrs: container.attrs,
        children: [],
      });
    }
    pos = token.endPos;
    textStart = pos;
  }

  flushText(input.length);
  closeFramesTo(0);
  return root;
};

const RICH_CONTAINER_TAG_SET = new Set<ContainerTag>(RICH_CONTAINER_TAGS);

const hasRichOnlyNodes = (nodes: readonly HtmlNode[]): boolean => {
  for (const node of nodes) {
    if (node.kind === 'hr') return true;
    if (node.kind === 'raw' && (node.tag === 'tg-math' || node.tag === 'tg-math-block')) return true;
    if (node.kind === 'element' && (RICH_CONTAINER_TAG_SET.has(node.tag) || hasRichOnlyNodes(node.children)))
      return true;
  }
  return false;
};

const MENTION_HREF_RE = /^tg:\/\/user\?id=(\d+)/;

const collectLinks = (nodes: readonly HtmlNode[]): { mentionUserIds: string[]; linkUrls: string[] } => {
  const seenMentions = new Set<string>();
  const mentionUserIds: string[] = [];
  const seenUrls = new Set<string>();
  const linkUrls: string[] = [];
  const walk = (list: readonly HtmlNode[]): void => {
    for (const node of list) {
      if (node.kind !== 'element') continue;
      if (node.tag === 'a' && typeof node.attrs.href === 'string') {
        const href = node.attrs.href;
        const match = MENTION_HREF_RE.exec(href);
        if (match) {
          if (!seenMentions.has(match[1]!)) {
            seenMentions.add(match[1]!);
            mentionUserIds.push(match[1]!);
          }
        } else if (!seenUrls.has(href)) {
          seenUrls.add(href);
          linkUrls.push(href);
        }
      }
      walk(node.children);
    }
  };
  walk(nodes);
  return { mentionUserIds, linkUrls };
};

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

const renderPlainHtml = (nodes: readonly HtmlNode[]): string =>
  renderHtmlNodes(nodes, escapeHtmlText, '\n');

const renderRichInlineNodes = (nodes: readonly HtmlNode[]): string =>
  renderHtmlNodes(nodes, text => escapeHtmlText(text).replace(/\n/g, '<br>'), '<br>', '<hr>');

const isWhitespaceOnlyNode = (node: HtmlNode): boolean =>
  node.kind === 'text' && /^[ \t\n]*$/.test(node.text);

const trimInlineRunEdges = (nodes: readonly HtmlNode[]): HtmlNode[] => {
  const out = [...nodes];
  while (out.length > 0) {
    const first = out[0]!;
    if (first.kind !== 'text') break;
    const trimmed = first.text.replace(/^(?:[ \t]*\n)+/, '');
    if (trimmed === '') out.shift();
    else {
      out[0] = { kind: 'text', text: trimmed };
      break;
    }
  }
  while (out.length > 0) {
    const last = out.at(-1)!;
    if (last.kind !== 'text') break;
    const trimmed = last.text.replace(/(?:\n[ \t]*)+$/, '');
    if (trimmed === '') out.pop();
    else {
      out[out.length - 1] = { kind: 'text', text: trimmed };
      break;
    }
  }
  if (out.every(isWhitespaceOnlyNode)) return [];
  return out;
};

const flattenTableChildren = (nodes: readonly HtmlNode[]): HtmlNode[] => {
  const out: HtmlNode[] = [];
  for (const node of nodes) {
    if (node.kind === 'element' && (node.tag === 'thead' || node.tag === 'tbody' || node.tag === 'tfoot'))
      out.push(...flattenTableChildren(node.children));
    else if (!isWhitespaceOnlyNode(node))
      out.push(node);
  }
  return out;
};

const splitDetailsChildren = (
  children: readonly HtmlNode[],
): { summaries: Extract<HtmlNode, { kind: 'element' }>[]; body: HtmlNode[] } => {
  const summaries: Extract<HtmlNode, { kind: 'element' }>[] = [];
  const body: HtmlNode[] = [];
  for (const child of children) {
    if (child.kind === 'element' && child.tag === 'summary')
      summaries.push(child);
    else if (body.length === 0 && isWhitespaceOnlyNode(child))
      continue;
    else
      body.push(child);
  }
  return { summaries, body };
};

type TableEntry =
  | { kind: 'caption'; nodes: readonly HtmlNode[] }
  | { kind: 'row'; cells: Array<readonly HtmlNode[]> };

const collectTableRows = (children: readonly HtmlNode[]): TableEntry[] => {
  const entries: TableEntry[] = [];
  for (const child of flattenTableChildren(children)) {
    if (child.kind === 'element' && child.tag === 'caption') {
      entries.push({ kind: 'caption', nodes: child.children });
    } else if (child.kind === 'element' && child.tag === 'tr') {
      const cells = child.children
        .filter(c => !isWhitespaceOnlyNode(c))
        .map(c => (c.kind === 'element' && (c.tag === 'td' || c.tag === 'th') ? c.children : [c]));
      if (cells.length > 0) entries.push({ kind: 'row', cells });
    }
  }
  return entries;
};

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

const renderRichFlow = (nodes: readonly HtmlNode[], paragraphWrapping: 'always' | 'multi-only'): string => {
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

const extractPlainText = (nodes: readonly HtmlNode[]): string =>
  nodes.map(node => {
    switch (node.kind) {
    case 'text':
      return node.text;
    case 'br':
      return '\n';
    case 'hr':
      return '———';
    case 'raw':
      return node.text;
    case 'element':
      switch (node.tag) {
      case 'table': {
        const lines: string[] = [];
        for (const entry of collectTableRows(node.children)) {
          if (entry.kind === 'caption') {
            const cap = extractPlainText(entry.nodes).trim();
            if (cap !== '') lines.push(cap);
          } else {
            lines.push(entry.cells.map(cell => extractPlainText(cell).trim()).join(' | '));
          }
        }
        return lines.join('\n');
      }
      case 'ul':
      case 'ol':
        return node.children
          .filter(c => !isWhitespaceOnlyNode(c))
          .map(c => extractPlainText([c]).trim())
          .filter(Boolean)
          .join('\n');
      case 'details': {
        const { summaries, body } = splitDetailsChildren(node.children);
        const parts = summaries
          .map(summary => extractPlainText(summary.children).trim())
          .filter(Boolean);
        const bodyText = extractPlainText(body).trim();
        if (bodyText !== '') parts.push(bodyText);
        return parts.join('\n');
      }
      default:
        return extractPlainText(node.children);
      }
    }
  }).join('');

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
const renderCaptionDegraded = (nodes: readonly HtmlNode[]): string =>
  collapseCaptionChunks(trimTrailingFlowNewlines(renderCaptionNodes(nodes, 0)));

export const prepareTelegramHtml = (input: string): PreparedTelegramHtml => {
  const tree = parseHtmlTree(input);
  const plainText = extractPlainText(tree);
  const { mentionUserIds, linkUrls } = collectLinks(tree);
  return hasRichOnlyNodes(tree)
    ? { mode: 'rich', html: renderRichFlow(tree, 'always'), plainText, mentionUserIds, linkUrls }
    : { mode: 'plain', html: renderPlainHtml(tree), plainText, mentionUserIds, linkUrls };
};

export const prepareTelegramCaptionHtml = (input: string): PreparedTelegramCaptionHtml => {
  const tree = parseHtmlTree(input);
  const { mentionUserIds } = collectLinks(tree);
  return {
    html: hasRichOnlyNodes(tree) ? renderCaptionDegraded(tree) : renderPlainHtml(tree),
    mentionUserIds,
  };
};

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
