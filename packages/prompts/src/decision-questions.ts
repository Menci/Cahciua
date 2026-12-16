import type {
  DecisionChoiceOption,
  DecisionPredicateCriteria,
  DecisionQuestion,
  DecisionScoreLevel,
} from '@cahciua/contracts';

interface XmlElementNode {
  readonly tag: string;
  readonly attrs: Readonly<Record<string, string>>;
  readonly children: readonly (XmlElementNode | string)[];
}

const XML_ENTITY_MAP: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: '\'',
};

const unescapeXmlEntities = (raw: string): string =>
  raw.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z]+);/g, (match, ref: string) => {
    if (ref.startsWith('#x')) {
      const code = Number.parseInt(ref.slice(2), 16);
      if (Number.isNaN(code)) throw new Error(`Invalid XML hex entity: ${match}`);
      return String.fromCodePoint(code);
    }
    if (ref.startsWith('#')) {
      const code = Number.parseInt(ref.slice(1), 10);
      if (Number.isNaN(code)) throw new Error(`Invalid XML numeric entity: ${match}`);
      return String.fromCodePoint(code);
    }
    const mapped = XML_ENTITY_MAP[ref];
    if (mapped === undefined) throw new Error(`Unknown XML entity: ${match}`);
    return mapped;
  });

const normalizeTextBlock = (raw: string): string =>
  raw
    .split('\n')
    .map(line => line.trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

const parseXmlDocument = (source: string): XmlElementNode => {
  let pos = 0;
  const len = source.length;

  const skipIgnorable = (): void => {
    while (pos < len) {
      if (/\s/.test(source[pos]!)) {
        pos++;
        continue;
      }
      if (source.startsWith('<!--', pos)) {
        const end = source.indexOf('-->', pos + 4);
        if (end === -1) throw new Error('Unterminated XML comment in decision questions template');
        pos = end + 3;
        continue;
      }
      if (source.startsWith('<?', pos)) {
        const end = source.indexOf('?>', pos + 2);
        if (end === -1) throw new Error('Unterminated XML declaration in decision questions template');
        pos = end + 2;
        continue;
      }
      break;
    }
  };

  const readName = (): string => {
    const start = pos;
    while (pos < len && /[A-Za-z0-9_:-]/.test(source[pos]!)) pos++;
    if (pos === start) throw new Error(`Expected XML name at offset ${pos}`);
    return source.slice(start, pos);
  };

  const parseElement = (): XmlElementNode => {
    if (source[pos] !== '<') throw new Error(`Expected "<" at offset ${pos}`);
    pos++;
    const tag = readName();
    const attrs: Record<string, string> = {};

    while (pos < len) {
      while (pos < len && /\s/.test(source[pos]!)) pos++;
      if (source.startsWith('/>', pos)) {
        pos += 2;
        return { tag, attrs, children: [] };
      }
      if (source[pos] === '>') {
        pos++;
        break;
      }
      const attrName = readName();
      while (pos < len && /\s/.test(source[pos]!)) pos++;
      if (source[pos] !== '=') throw new Error(`Expected "=" after attribute "${attrName}" on <${tag}>`);
      pos++;
      while (pos < len && /\s/.test(source[pos]!)) pos++;
      const quote = source[pos];
      if (quote !== '"' && quote !== '\'')
        throw new Error(`Expected quoted value for attribute "${attrName}" on <${tag}>`);
      pos++;
      const valStart = pos;
      const valEnd = source.indexOf(quote, pos);
      if (valEnd === -1) throw new Error(`Unterminated attribute "${attrName}" on <${tag}>`);
      if (attrName in attrs) throw new Error(`Duplicate attribute "${attrName}" on <${tag}>`);
      attrs[attrName] = unescapeXmlEntities(source.slice(valStart, valEnd));
      pos = valEnd + 1;
    }

    const children: (XmlElementNode | string)[] = [];
    while (pos < len) {
      if (source.startsWith('<!--', pos)) {
        const end = source.indexOf('-->', pos + 4);
        if (end === -1) throw new Error(`Unterminated XML comment inside <${tag}>`);
        pos = end + 3;
        continue;
      }
      if (source.startsWith('<![CDATA[', pos)) {
        const end = source.indexOf(']]>', pos + 9);
        if (end === -1) throw new Error(`Unterminated CDATA section inside <${tag}>`);
        children.push(source.slice(pos + 9, end));
        pos = end + 3;
        continue;
      }
      if (source.startsWith('</', pos)) {
        pos += 2;
        const closeTag = readName();
        while (pos < len && /\s/.test(source[pos]!)) pos++;
        if (source[pos] !== '>') throw new Error(`Expected ">" in closing tag </${closeTag}>`);
        pos++;
        if (closeTag !== tag)
          throw new Error(`Mismatched closing tag: expected </${tag}>, got </${closeTag}>`);
        return { tag, attrs, children };
      }
      if (source[pos] === '<') {
        children.push(parseElement());
        continue;
      }
      const nextLt = source.indexOf('<', pos);
      const rawText = nextLt === -1 ? source.slice(pos) : source.slice(pos, nextLt);
      pos = nextLt === -1 ? len : nextLt;
      children.push(unescapeXmlEntities(rawText));
    }

    throw new Error(`Unclosed XML element <${tag}>`);
  };

  skipIgnorable();
  if (pos >= len) throw new Error('Decision questions XML template is empty');
  const root = parseElement();
  skipIgnorable();
  if (pos < len) throw new Error(`Unexpected trailing content after </${root.tag}> at offset ${pos}`);
  return root;
};

const assertAllowedAttrs = (node: XmlElementNode, allowed: readonly string[]): void => {
  for (const key of Object.keys(node.attrs)) {
    if (!allowed.includes(key))
      throw new Error(`Unexpected attribute "${key}" on <${node.tag}>`);
  }
};

const requireAttr = (node: XmlElementNode, attr: string): string => {
  const value = node.attrs[attr]?.trim();
  if (!value) throw new Error(`<${node.tag}> requires a non-empty "${attr}" attribute`);
  return value;
};

const extractElementChildren = (node: XmlElementNode): XmlElementNode[] => {
  const elements: XmlElementNode[] = [];
  for (const child of node.children) {
    if (typeof child === 'string') {
      if (child.trim().length > 0)
        throw new Error(`Unexpected stray text inside <${node.tag}>: "${child.trim().slice(0, 60)}"`);
    } else {
      elements.push(child);
    }
  }
  return elements;
};

const extractTextOnly = (node: XmlElementNode): string => {
  const parts: string[] = [];
  for (const child of node.children) {
    if (typeof child !== 'string')
      throw new Error(`Unexpected child element <${child.tag}> inside text-only <${node.tag}>`);
    parts.push(child);
  }
  const text = normalizeTextBlock(parts.join(''));
  if (!text) throw new Error(`<${node.tag}> must contain non-empty text`);
  return text;
};

const parsePredicateQuestion = (node: XmlElementNode): Extract<DecisionQuestion, { type: 'predicate' }> => {
  assertAllowedAttrs(node, ['name']);
  const name = requireAttr(node, 'name');
  let instructions: string | undefined;
  let yes: string | undefined;
  let no: string | undefined;

  for (const child of extractElementChildren(node)) {
    assertAllowedAttrs(child, []);
    if (child.tag === 'instructions') {
      if (instructions !== undefined) throw new Error(`<predicate name="${name}"> has duplicate <instructions>`);
      instructions = extractTextOnly(child);
    } else if (child.tag === 'yes') {
      if (yes !== undefined) throw new Error(`<predicate name="${name}"> has duplicate <yes>`);
      yes = extractTextOnly(child);
    } else if (child.tag === 'no') {
      if (no !== undefined) throw new Error(`<predicate name="${name}"> has duplicate <no>`);
      no = extractTextOnly(child);
    } else {
      throw new Error(`Unexpected child <${child.tag}> inside <predicate name="${name}">`);
    }
  }

  if (!instructions) throw new Error(`<predicate name="${name}"> requires <instructions>`);
  if ((yes !== undefined) !== (no !== undefined))
    throw new Error(`<predicate name="${name}"> must specify both <yes> and <no> criteria or neither`);

  const criteria: DecisionPredicateCriteria | undefined = yes !== undefined && no !== undefined
    ? { yes, no }
    : undefined;

  return {
    type: 'predicate',
    name,
    instructions,
    ...(criteria ? { criteria } : {}),
  };
};

const parseChoiceQuestion = (node: XmlElementNode): Extract<DecisionQuestion, { type: 'choice' }> => {
  assertAllowedAttrs(node, ['name']);
  const name = requireAttr(node, 'name');
  let instructions: string | undefined;
  const choices: DecisionChoiceOption[] = [];
  const seenValues = new Set<string>();

  for (const child of extractElementChildren(node)) {
    if (child.tag === 'instructions') {
      assertAllowedAttrs(child, []);
      if (instructions !== undefined) throw new Error(`<choice name="${name}"> has duplicate <instructions>`);
      instructions = extractTextOnly(child);
    } else if (child.tag === 'option') {
      assertAllowedAttrs(child, ['value']);
      const value = requireAttr(child, 'value');
      if (seenValues.has(value))
        throw new Error(`<choice name="${name}"> has duplicate option value "${value}"`);
      seenValues.add(value);
      choices.push({ value, description: extractTextOnly(child) });
    } else {
      throw new Error(`Unexpected child <${child.tag}> inside <choice name="${name}">`);
    }
  }

  if (!instructions) throw new Error(`<choice name="${name}"> requires <instructions>`);
  if (choices.length < 2) throw new Error(`<choice name="${name}"> requires at least 2 <option> elements`);

  return { type: 'choice', name, instructions, choices };
};

const parseScoreQuestion = (node: XmlElementNode): Extract<DecisionQuestion, { type: 'score' }> => {
  assertAllowedAttrs(node, ['name']);
  const name = requireAttr(node, 'name');
  let instructions: string | undefined;
  const levels: DecisionScoreLevel[] = [];
  const seenLabels = new Set<string>();

  for (const child of extractElementChildren(node)) {
    if (child.tag === 'instructions') {
      assertAllowedAttrs(child, []);
      if (instructions !== undefined) throw new Error(`<score name="${name}"> has duplicate <instructions>`);
      instructions = extractTextOnly(child);
    } else if (child.tag === 'level') {
      assertAllowedAttrs(child, ['label']);
      const label = requireAttr(child, 'label');
      if (seenLabels.has(label))
        throw new Error(`<score name="${name}"> has duplicate level label "${label}"`);
      seenLabels.add(label);
      levels.push({ label, description: extractTextOnly(child) });
    } else {
      throw new Error(`Unexpected child <${child.tag}> inside <score name="${name}">`);
    }
  }

  if (!instructions) throw new Error(`<score name="${name}"> requires <instructions>`);
  if (levels.length < 2) throw new Error(`<score name="${name}"> requires at least 2 <level> elements`);

  return { type: 'score', name, instructions, levels };
};

/**
 * Parses a rendered `<questions>` XML document into typed `DecisionQuestion[]`.
 * Fails strictly on malformed XML, unknown tags/attributes, duplicate names,
 * or incomplete question definitions.
 */
export const parseDecisionQuestionsXml = (xml: string): DecisionQuestion[] => {
  const root = parseXmlDocument(xml);
  if (root.tag !== 'questions')
    throw new Error(`Expected root <questions> element, got <${root.tag}>`);
  assertAllowedAttrs(root, []);

  const children = extractElementChildren(root);
  if (children.length === 0)
    throw new Error('<questions> must define at least one question');

  const seenNames = new Set<string>();
  const questions: DecisionQuestion[] = [];
  for (const child of children) {
    let parsed: DecisionQuestion;
    if (child.tag === 'predicate') parsed = parsePredicateQuestion(child);
    else if (child.tag === 'choice') parsed = parseChoiceQuestion(child);
    else if (child.tag === 'score') parsed = parseScoreQuestion(child);
    else throw new Error(`Unexpected question element <${child.tag}> inside <questions>`);

    if (seenNames.has(parsed.name))
      throw new Error(`Duplicate decision question name "${parsed.name}"`);
    seenNames.add(parsed.name);
    questions.push(parsed);
  }
  return questions;
};
