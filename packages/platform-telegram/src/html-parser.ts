export type RawTag = 'code' | 'pre' | 'tg-math' | 'tg-math-block';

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

export type ContainerTag =
  | (typeof PLAIN_CONTAINER_TAGS)[number]
  | (typeof RICH_CONTAINER_TAGS)[number];

export type HtmlAttrs = Record<string, string | true>;

export type HtmlNode =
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

export const escapeHtmlText = (text: string): string =>
  text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

export const escapeHtmlAttr = (text: string): string =>
  escapeHtmlText(text).replace(/"/g, '&quot;');

export const formatAttrs = (attrs: HtmlAttrs): string => {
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

export const parseHtmlTree = (rawInput: string): HtmlNode[] => {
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

export const hasRichOnlyNodes = (nodes: readonly HtmlNode[]): boolean => {
  for (const node of nodes) {
    if (node.kind === 'hr') return true;
    if (node.kind === 'raw' && (node.tag === 'tg-math' || node.tag === 'tg-math-block')) return true;
    if (node.kind === 'element' && (RICH_CONTAINER_TAG_SET.has(node.tag) || hasRichOnlyNodes(node.children)))
      return true;
  }
  return false;
};

const MENTION_HREF_RE = /^tg:\/\/user\?id=(\d+)/;

export const collectLinks = (nodes: readonly HtmlNode[]): { mentionUserIds: string[]; linkUrls: string[] } => {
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

export const isWhitespaceOnlyNode = (node: HtmlNode): boolean =>
  node.kind === 'text' && /^[ \t\n]*$/.test(node.text);

export const trimInlineRunEdges = (nodes: readonly HtmlNode[]): HtmlNode[] => {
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

export const flattenTableChildren = (nodes: readonly HtmlNode[]): HtmlNode[] => {
  const out: HtmlNode[] = [];
  for (const node of nodes) {
    if (node.kind === 'element' && (node.tag === 'thead' || node.tag === 'tbody' || node.tag === 'tfoot'))
      out.push(...flattenTableChildren(node.children));
    else if (!isWhitespaceOnlyNode(node))
      out.push(node);
  }
  return out;
};

export const splitDetailsChildren = (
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

export type TableEntry =
  | { kind: 'caption'; nodes: readonly HtmlNode[] }
  | { kind: 'row'; cells: Array<readonly HtmlNode[]> };

export const collectTableRows = (children: readonly HtmlNode[]): TableEntry[] => {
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

export const extractPlainText = (nodes: readonly HtmlNode[]): string =>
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
