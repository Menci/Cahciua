import { ChatDbQueryError } from '@cahciua/contracts';

// Individual CJK characters are separated by spaces so SQLite's built-in
// `unicode61` tokenizer indexes every Han/Kana/Hangul character as a unigram
// while keeping Latin/Cyrillic/numeric words intact.
const CJK_CHAR_RE = /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])/gu;
const HAS_INDEXABLE_CHAR_RE = /[\p{L}\p{N}]/u;

export const tokenizeForFtsIndex = (text: string): string =>
  text.replace(CJK_CHAR_RE, ' $1 ');

/**
 * Encodes an arbitrary `senderId` into a single alphanumeric `unicode61` token
 * so IDs containing `-`, `_`, or `:` are never split by FTS5.
 */
export const senderKeyToken = (senderId: string): string =>
  `u${Buffer.from(senderId, 'utf8').toString('hex')}`;

type QueryToken =
  | { readonly kind: 'lparen' }
  | { readonly kind: 'rparen' }
  | { readonly kind: 'comma' }
  | { readonly kind: 'op'; readonly value: 'AND' | 'OR' | 'NOT' }
  | { readonly kind: 'near' }
  | { readonly kind: 'phrase'; readonly value: string; readonly prefix: boolean }
  | { readonly kind: 'word'; readonly value: string; readonly prefix: boolean };

const lexFtsQuery = (raw: string): QueryToken[] => {
  const tokens: QueryToken[] = [];
  let i = 0;
  const n = raw.length;

  while (i < n) {
    const ch = raw[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '(') {
      tokens.push({ kind: 'lparen' });
      i++;
      continue;
    }
    if (ch === ')') {
      tokens.push({ kind: 'rparen' });
      i++;
      continue;
    }
    if (ch === ',') {
      tokens.push({ kind: 'comma' });
      i++;
      continue;
    }
    if (ch === '"') {
      i++;
      let body = '';
      let closed = false;
      while (i < n) {
        if (raw[i] === '"') {
          if (i + 1 < n && raw[i + 1] === '"') {
            body += '"';
            i += 2;
            continue;
          }
          closed = true;
          i++;
          break;
        }
        body += raw[i]!;
        i++;
      }
      if (!closed) {
        throw new ChatDbQueryError('invalid_sql', 'Unclosed double quote in fts_search query.');
      }
      let prefix = false;
      if (i < n && raw[i] === '*') {
        prefix = true;
        i++;
      }
      tokens.push({ kind: 'phrase', value: body, prefix });
      continue;
    }

    const start = i;
    while (i < n && !/[\s(),",]/.test(raw[i]!)) {
      i++;
    }
    const word = raw.slice(start, i);
    if (word === 'AND' || word === 'OR' || word === 'NOT') {
      tokens.push({ kind: 'op', value: word });
    } else if (word === 'NEAR' && i < n && raw[i] === '(') {
      tokens.push({ kind: 'near' });
    } else if (word.endsWith('*') && word.length > 1) {
      tokens.push({ kind: 'word', value: word.slice(0, -1), prefix: true });
    } else {
      tokens.push({ kind: 'word', value: word, prefix: false });
    }
  }

  return tokens;
};

const formatFtsPhrase = (raw: string, prefix: boolean): string => {
  if (!HAS_INDEXABLE_CHAR_RE.test(raw)) {
    throw new ChatDbQueryError('invalid_sql', `fts_search term "${raw}" contains no searchable characters.`);
  }
  const segmented = tokenizeForFtsIndex(raw).replace(/\s+/g, ' ').trim();
  const escaped = segmented.replace(/"/g, '""');
  // Prefix `*` is meaningful only when the final token is non-CJK; a trailing
  // CJK character is already indexed as a complete 1-char unigram.
  const applyPrefix = prefix && !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]$/u.test(segmented);
  return applyPrefix ? `"${escaped}"*` : `"${escaped}"`;
};

/**
 * Compiles a user-facing full-text query string into a safe SQLite FTS5 `MATCH`
 * expression for the `unicode61` + CJK-unigram index.
 *
 * Every search term is emitted as a quoted FTS5 phrase so CJK runs match as
 * exact adjacent substrings and user input cannot inject column filters.
 */
export const buildFts5MatchExpr = (rawQuery: string): string => {
  const tokens = lexFtsQuery(rawQuery);
  if (tokens.length === 0) {
    throw new ChatDbQueryError('invalid_sql', 'fts_search query must not be empty.');
  }

  let pos = 0;

  const parseNear = (): string => {
    // Consume `NEAR` and `(`.
    pos++;
    if (tokens[pos]?.kind !== 'lparen') {
      throw new ChatDbQueryError('invalid_sql', 'Expected "(" after NEAR in fts_search query.');
    }
    pos++;
    const phrases: string[] = [];
    let distance: number | undefined;

    while (pos < tokens.length) {
      const tok = tokens[pos]!;
      if (tok.kind === 'rparen') {
        pos++;
        break;
      }
      if (tok.kind === 'comma') {
        pos++;
        const distTok = tokens[pos];
        if (distTok?.kind !== 'word' || !/^\d+$/.test(distTok.value)) {
          throw new ChatDbQueryError('invalid_sql', 'NEAR(..., N) requires a non-negative integer distance after ",".');
        }
        distance = Number(distTok.value);
        pos++;
        if (tokens[pos]?.kind !== 'rparen') {
          throw new ChatDbQueryError('invalid_sql', 'Expected ")" after NEAR distance in fts_search query.');
        }
        pos++;
        break;
      }
      if (tok.kind === 'word' || tok.kind === 'phrase') {
        phrases.push(formatFtsPhrase(tok.value, tok.prefix));
        pos++;
        continue;
      }
      throw new ChatDbQueryError('invalid_sql', 'NEAR(...) only accepts terms/phrases and an optional ", N" distance.');
    }

    if (phrases.length < 2) {
      throw new ChatDbQueryError('invalid_sql', 'NEAR(...) requires at least 2 terms.');
    }
    return distance !== undefined
      ? `NEAR(${phrases.join(' ')}, ${distance})`
      : `NEAR(${phrases.join(' ')})`;
  };

  const parseExpr = (inParens: boolean): string => {
    const parts: string[] = [];
    let expectTerm = true;

    while (pos < tokens.length) {
      const tok = tokens[pos]!;
      if (tok.kind === 'rparen') {
        if (!inParens) {
          throw new ChatDbQueryError('invalid_sql', 'Unexpected ")" in fts_search query.');
        }
        if (expectTerm) {
          throw new ChatDbQueryError('invalid_sql', 'Empty parentheses or trailing operator before ")" in fts_search query.');
        }
        pos++;
        return `(${parts.join(' ')})`;
      }

      if (tok.kind === 'comma') {
        throw new ChatDbQueryError('invalid_sql', 'Unexpected "," outside NEAR(...) in fts_search query.');
      }

      if (tok.kind === 'op') {
        if (expectTerm) {
          throw new ChatDbQueryError('invalid_sql', `Unexpected operator "${tok.value}" in fts_search query.`);
        }
        parts.push(tok.value);
        expectTerm = true;
        pos++;
        continue;
      }

      if (tok.kind === 'lparen') {
        pos++;
        parts.push(parseExpr(true));
        expectTerm = false;
        continue;
      }

      if (tok.kind === 'near') {
        parts.push(parseNear());
        expectTerm = false;
        continue;
      }

      parts.push(formatFtsPhrase(tok.value, tok.prefix));
      expectTerm = false;
      pos++;
    }

    if (inParens) {
      throw new ChatDbQueryError('invalid_sql', 'Unclosed "(" in fts_search query.');
    }
    if (expectTerm) {
      throw new ChatDbQueryError('invalid_sql', 'Trailing operator in fts_search query.');
    }
    return parts.join(' ');
  };

  return parseExpr(false);
};

/**
 * Extracts positive literal terms from a search query for snippet highlighting,
 * dropping boolean operators and `NOT`-negated terms.
 */
export const extractSnippetTerms = (rawQuery: string): string[] => {
  let tokens: QueryToken[];
  try {
    tokens = lexFtsQuery(rawQuery);
  } catch {
    return [];
  }
  const terms: string[] = [];
  let negateNext = false;
  let negateParenDepth = 0;

  for (const tok of tokens) {
    if (negateParenDepth > 0) {
      if (tok.kind === 'lparen') negateParenDepth++;
      else if (tok.kind === 'rparen') negateParenDepth--;
      continue;
    }
    if (tok.kind === 'op') {
      negateNext = tok.value === 'NOT';
      continue;
    }
    if (tok.kind === 'lparen') {
      if (negateNext) {
        negateParenDepth = 1;
        negateNext = false;
      }
      continue;
    }
    if (tok.kind === 'rparen' || tok.kind === 'comma' || tok.kind === 'near') {
      continue;
    }
    if (negateNext) {
      negateNext = false;
      continue;
    }
    const clean = tok.value.trim();
    if (clean.length > 0 && HAS_INDEXABLE_CHAR_RE.test(clean)) {
      terms.push(clean);
    }
  }

  return [...new Set(terms)].sort((a, b) => b.length - a.length);
};

const escapeRegex = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Renders a compact contextual excerpt around the earliest matched query term
 * with `[term]` markers.
 */
export const renderFtsSnippet = (
  text: string | null,
  rawQuery: string,
  maxChars = 160,
): string | null => {
  if (text === null) return null;
  const clampedMax = Math.max(40, Math.min(1_000, Math.trunc(maxChars)));
  const terms = extractSnippetTerms(rawQuery);
  if (terms.length === 0) {
    return text.length <= clampedMax ? text : `${text.slice(0, clampedMax)}…`;
  }

  const re = new RegExp(terms.map(escapeRegex).join('|'), 'giu');
  const firstMatch = re.exec(text);
  if (!firstMatch) {
    return text.length <= clampedMax ? text : `${text.slice(0, clampedMax)}…`;
  }

  let start = 0;
  let end = text.length;
  if (text.length > clampedMax) {
    const matchCenter = firstMatch.index + Math.floor(firstMatch[0].length / 2);
    start = Math.max(0, matchCenter - Math.floor(clampedMax / 2));
    end = Math.min(text.length, start + clampedMax);
    if (end - start < clampedMax) {
      start = Math.max(0, end - clampedMax);
    }
  }

  const slice = text.slice(start, end);
  const highlighted = slice.replace(re, match => `[${match}]`);
  return `${start > 0 ? '…' : ''}${highlighted}${end < text.length ? '…' : ''}`;
};
