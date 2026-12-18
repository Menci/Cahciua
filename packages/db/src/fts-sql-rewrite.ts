import { randomBytes } from 'node:crypto';

import { ChatDbQueryError } from '@cahciua/contracts';

import { buildFts5MatchExpr } from './fts-query';

export type FtsSearchScope = 'messages' | 'events';

export interface FtsSearchCall {
  readonly tempTableName: string;
  readonly scope: FtsSearchScope;
  readonly matchExpr: string;
}

export interface RewrittenFtsSql {
  readonly rewrittenSql: string;
  readonly calls: readonly FtsSearchCall[];
}

export const CHAT_DB_MAX_FTS_CALLS = 8;

type SqlTokenKind = 'ident' | 'string' | 'number' | 'punct' | 'whitespace' | 'comment';

interface SqlToken {
  readonly kind: SqlTokenKind;
  readonly start: number;
  readonly end: number;
  readonly text: string;
  /** Decoded value for `'...'` string literals. */
  readonly stringValue?: string;
}

const isIdentStart = (ch: string): boolean =>
  (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_';

const isIdentChar = (ch: string): boolean =>
  isIdentStart(ch) || (ch >= '0' && ch <= '9');

const lexSqlite = (sql: string): SqlToken[] => {
  const tokens: SqlToken[] = [];
  let i = 0;
  const n = sql.length;

  while (i < n) {
    const ch = sql[i]!;

    if (/\s/.test(ch)) {
      const start = i;
      while (i < n && /\s/.test(sql[i]!)) i++;
      tokens.push({ kind: 'whitespace', start, end: i, text: sql.slice(start, i) });
      continue;
    }

    // Line comment `-- ...`
    if (ch === '-' && i + 1 < n && sql[i + 1] === '-') {
      const start = i;
      i += 2;
      while (i < n && sql[i] !== '\n') i++;
      tokens.push({ kind: 'comment', start, end: i, text: sql.slice(start, i) });
      continue;
    }

    // Block comment `/* ... */`
    if (ch === '/' && i + 1 < n && sql[i + 1] === '*') {
      const start = i;
      i += 2;
      while (i + 1 < n && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i = i + 1 < n ? i + 2 : n;
      tokens.push({ kind: 'comment', start, end: i, text: sql.slice(start, i) });
      continue;
    }

    // Single-quoted string literal `'...'`
    if (ch === "'") {
      const start = i;
      i++;
      let value = '';
      while (i < n) {
        if (sql[i] === "'") {
          if (i + 1 < n && sql[i + 1] === "'") {
            value += "'";
            i += 2;
            continue;
          }
          i++;
          break;
        }
        value += sql[i]!;
        i++;
      }
      tokens.push({ kind: 'string', start, end: i, text: sql.slice(start, i), stringValue: value });
      continue;
    }

    // Quoted identifiers `"..."`, `` `...` ``, `[...]`
    if (ch === '"' || ch === '`' || ch === '[') {
      const start = i;
      const close = ch === '[' ? ']' : ch;
      i++;
      while (i < n) {
        if (sql[i] === close) {
          if (close !== ']' && i + 1 < n && sql[i + 1] === close) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      tokens.push({ kind: 'ident', start, end: i, text: sql.slice(start, i) });
      continue;
    }

    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < n && isIdentChar(sql[i]!)) i++;
      tokens.push({ kind: 'ident', start, end: i, text: sql.slice(start, i) });
      continue;
    }

    if (ch >= '0' && ch <= '9') {
      const start = i;
      i++;
      while (i < n && /[0-9a-zA-Z_.]/.test(sql[i]!)) i++;
      tokens.push({ kind: 'number', start, end: i, text: sql.slice(start, i) });
      continue;
    }

    tokens.push({ kind: 'punct', start: i, end: i + 1, text: ch });
    i++;
  }

  return tokens;
};

const isTrivia = (tok: SqlToken): boolean =>
  tok.kind === 'whitespace' || tok.kind === 'comment';

const prevSignificant = (tokens: readonly SqlToken[], idx: number): SqlToken | undefined => {
  for (let j = idx - 1; j >= 0; j--) {
    if (!isTrivia(tokens[j]!)) return tokens[j];
  }
  return undefined;
};

const nextSignificantIndex = (tokens: readonly SqlToken[], idx: number): number => {
  for (let j = idx + 1; j < tokens.length; j++) {
    if (!isTrivia(tokens[j]!)) return j;
  }
  return -1;
};

const CLAUSE_KEYWORDS = new Set([
  'SELECT',
  'FROM',
  'JOIN',
  'WHERE',
  'GROUP',
  'HAVING',
  'ORDER',
  'LIMIT',
  'UNION',
  'INTERSECT',
  'EXCEPT',
  'VALUES',
  'SET',
  'ON',
  'USING',
]);

const isTableSourceContext = (tokens: readonly SqlToken[], idx: number): boolean => {
  const prev = prevSignificant(tokens, idx);
  if (!prev) return false;
  if (prev.kind === 'ident') {
    const upper = prev.text.toUpperCase();
    return upper === 'FROM' || upper === 'JOIN';
  }
  if (prev.kind !== 'punct' || prev.text !== ',') return false;

  // Walk backwards at matching parenthesis depth to distinguish `FROM a, fts_search(...)`
  // from expression lists such as `SELECT a, fts_search(...)`.
  let depth = 0;
  for (let j = idx - 1; j >= 0; j--) {
    const t = tokens[j]!;
    if (isTrivia(t)) continue;
    if (t.kind === 'punct') {
      if (t.text === ')') depth++;
      else if (t.text === '(') {
        if (depth === 0) return false;
        depth--;
      }
      continue;
    }
    if (depth === 0 && t.kind === 'ident') {
      const upper = t.text.toUpperCase();
      if (CLAUSE_KEYWORDS.has(upper)) {
        return upper === 'FROM' || upper === 'JOIN';
      }
    }
  }
  return false;
};

/**
 * Rewrites `fts_search('<query>', '<scope>')` table-valued calls in `FROM` / `JOIN`
 * clauses into randomized per-query `temp.__fts_*` table references so the query
 * worker can materialize FTS5 results before installing `setAuthorizer`.
 */
export const rewriteFtsSearchSql = (sql: string): RewrittenFtsSql => {
  const tokens = lexSqlite(sql);
  const calls: FtsSearchCall[] = [];
  const replacements: { start: number; end: number; replacement: string }[] = [];
  const nonce = randomBytes(12).toString('hex');

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.kind !== 'ident' || tok.text.toLowerCase() !== 'fts_search') continue;

    const prev = prevSignificant(tokens, i);
    // Ignore qualified names such as `alias.fts_search`.
    if (prev?.kind === 'punct' && prev.text === '.') continue;

    const openIdx = nextSignificantIndex(tokens, i);
    if (openIdx === -1 || tokens[openIdx]!.kind !== 'punct' || tokens[openIdx]!.text !== '(') {
      continue;
    }

    if (!isTableSourceContext(tokens, i)) {
      throw new ChatDbQueryError(
        'invalid_sql',
        "fts_search(query, scope) is a table-valued source and must be used in FROM or JOIN, e.g. FROM fts_search('keyword', 'messages') s JOIN messages m ON m.event_id = s.event_id.",
      );
    }

    // Collect top-level argument token groups inside `(...)`.
    const argGroups: SqlToken[][] = [[]];
    let depth = 1;
    let closeIdx = -1;
    for (let j = openIdx + 1; j < tokens.length; j++) {
      const inner = tokens[j]!;
      if (isTrivia(inner)) continue;
      if (inner.kind === 'punct' && inner.text === '(') {
        depth++;
        argGroups[argGroups.length - 1]!.push(inner);
      } else if (inner.kind === 'punct' && inner.text === ')') {
        depth--;
        if (depth === 0) {
          closeIdx = j;
          break;
        }
        argGroups[argGroups.length - 1]!.push(inner);
      } else if (depth === 1 && inner.kind === 'punct' && inner.text === ',') {
        argGroups.push([]);
      } else {
        argGroups[argGroups.length - 1]!.push(inner);
      }
    }

    if (closeIdx === -1) {
      throw new ChatDbQueryError('invalid_sql', 'Unclosed "(" in fts_search(...) call.');
    }

    if (
      argGroups.length !== 2
      || argGroups[0]!.length !== 1
      || argGroups[1]!.length !== 1
      || argGroups[0]![0]!.kind !== 'string'
      || argGroups[1]![0]!.kind !== 'string'
    ) {
      throw new ChatDbQueryError(
        'invalid_sql',
        "fts_search(query, scope) requires exactly 2 string literal arguments: query and scope ('messages' or 'events').",
      );
    }

    const rawQuery = argGroups[0]![0]!.stringValue ?? '';
    const rawScope = argGroups[1]![0]!.stringValue ?? '';
    if (rawScope !== 'messages' && rawScope !== 'events') {
      throw new ChatDbQueryError(
        'invalid_sql',
        `Invalid fts_search scope '${rawScope}'. Expected 'messages' or 'events'.`,
      );
    }

    if (calls.length >= CHAT_DB_MAX_FTS_CALLS) {
      throw new ChatDbQueryError(
        'invalid_sql',
        `SQL query exceeds maximum of ${CHAT_DB_MAX_FTS_CALLS} fts_search() calls.`,
      );
    }

    const matchExpr = buildFts5MatchExpr(rawQuery);
    const tempTableName = `__fts_${nonce}_${calls.length}`;
    calls.push({ tempTableName, scope: rawScope, matchExpr });
    replacements.push({
      start: tok.start,
      end: tokens[closeIdx]!.end,
      replacement: `temp.${tempTableName}`,
    });

    i = closeIdx;
  }

  if (replacements.length === 0) {
    return { rewrittenSql: sql, calls };
  }

  let rewrittenSql = '';
  let cursor = 0;
  for (const rep of replacements) {
    rewrittenSql += sql.slice(cursor, rep.start) + rep.replacement;
    cursor = rep.end;
  }
  rewrittenSql += sql.slice(cursor);

  return { rewrittenSql, calls };
};
