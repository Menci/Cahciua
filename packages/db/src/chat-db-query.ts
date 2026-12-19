import { spawn } from 'node:child_process';

import { ChatDbQueryError } from '@cahciua/contracts';
import type {
  ChatDbQueryErrorKind,
  ChatDbQueryOptions,
  ChatDbQueryResult,
  ChatDbQueryValue,
} from '@cahciua/contracts';

import { ensureChatFtsReady } from './chat-fts';
import type { DB } from './client';
import { senderKeyToken } from './fts-query';
import { rewriteFtsSearchSql } from './fts-sql-rewrite';
import type { FtsSearchCall } from './fts-sql-rewrite';

export const CHAT_DB_DEFAULT_MAX_ROWS = 100;
export const CHAT_DB_HARD_MAX_ROWS = 200;
export const CHAT_DB_DEFAULT_TIMEOUT_MS = 5_000;
export const CHAT_DB_MAX_TIMEOUT_MS = 15_000;
export const CHAT_DB_MAX_SQL_CHARS = 8_000;
export const CHAT_DB_MAX_CELL_CHARS = 4_000;
export const CHAT_DB_FTS_SAFETY_LIMIT = 100_000;

interface QueryWorkerInput {
  readonly dbPath: string | null;
  readonly serializedDb: Uint8Array | null;
  readonly ftsDbPath: string | null;
  readonly serializedFtsDb: Uint8Array | null;
  readonly chatId: string;
  readonly blockedUserIds: readonly string[];
  readonly blockedSenderKeys: readonly string[];
  readonly sql: string;
  readonly ftsCalls: readonly FtsSearchCall[];
  readonly ftsSafetyLimit: number;
  readonly maxRows: number;
  readonly maxCellChars: number;
}

type QueryWorkerOutput =
  | {
    readonly ok: true;
    readonly columns: readonly string[];
    readonly rows: readonly (readonly ChatDbQueryValue[])[];
    readonly truncated: boolean;
    readonly durationMs: number;
  }
  | {
    readonly ok: false;
    readonly kind: ChatDbQueryErrorKind | 'unexpected';
    readonly message: string;
  };

// Self-contained child script evaluated via `spawn(process.execPath, ['--no-warnings', '-e', ...])`
// so it works identically under `tsx`, Vitest, and single-file `tsdown` bundles without extra
// entrypoints. Runs in a separate OS child process rather than an in-process `worker_threads`
// thread: the parent uses `better-sqlite3` (its own statically bundled libsqlite3) while this
// runner uses `node:sqlite` (Node's separate libsqlite3). On Linux, closing any FD to a shared
// WAL/SHM inode within the same PID releases all POSIX `fcntl` locks held by the process on that
// inode, causing subsequent connections to unlink `-wal`/`-shm` out from under the parent. A
// distinct child PID gives OS-enforced POSIX lock isolation plus instant `SIGKILL` timeouts.
// Uses Node 24's built-in `node:sqlite` `setAuthorizer` with two-layer randomized TEMP VIEWs to
// enforce chat-scoped row-level isolation at SQLite's own compiler boundary.
const SQLITE_QUERY_WORKER_SOURCE = `
'use strict';
const crypto = require('node:crypto');
const url = require('node:url');
const { DatabaseSync, constants: C } = require('node:sqlite');

const sqlQuote = (value) => "'" + String(value).replace(/'/g, "''") + "'";

const DENIED_FUNCTIONS = new Set([
  'load_extension',
  'zeroblob',
  'randomblob',
  'printf',
  'format',
  'sqlite_version',
  'sqlite_source_id',
  'sqlite_compileoption_used',
  'sqlite_compileoption_get',
  'sqlite_offset',
  'changes',
  'total_changes',
  'last_insert_rowid',
  'fts3_tokenizer',
  'cahciua_sha256_b64',
  'cahciua_b64_decode',
]);

const HAS_INDEXABLE_RE = /[\\p{L}\\p{N}]/u;

const extractSnippetTerms = (rawQuery) => {
  const input = String(rawQuery).slice(0, 500);
  const tokens = [];
  let i = 0;
  const n = input.length;
  while (i < n) {
    const ch = input[i];
    if (/\\s/.test(ch)) { i++; continue; }
    if (ch === '(' || ch === ')' || ch === ',') { tokens.push({ kind: ch }); i++; continue; }
    if (ch === '"') {
      i++;
      let body = '';
      while (i < n) {
        if (input[i] === '"') {
          if (i + 1 < n && input[i + 1] === '"') { body += '"'; i += 2; continue; }
          i++;
          break;
        }
        body += input[i++];
      }
      if (i < n && input[i] === '*') i++;
      tokens.push({ kind: 'term', value: body });
      continue;
    }
    const start = i;
    while (i < n && !/[\\s(),",]/.test(input[i])) i++;
    const word = input.slice(start, i);
    if (word === 'AND' || word === 'OR' || word === 'NOT') {
      tokens.push({ kind: 'op', value: word });
    } else if (word === 'NEAR' && i < n && input[i] === '(') {
      tokens.push({ kind: 'near' });
    } else {
      const cleaned = word.endsWith('*') && word.length > 1 ? word.slice(0, -1) : word;
      tokens.push({ kind: 'term', value: cleaned });
    }
  }

  const terms = [];
  let negateNext = false;
  let negateDepth = 0;
  for (const tok of tokens) {
    if (negateDepth > 0) {
      if (tok.kind === '(') negateDepth++;
      else if (tok.kind === ')') negateDepth--;
      continue;
    }
    if (tok.kind === 'op') { negateNext = tok.value === 'NOT'; continue; }
    if (tok.kind === '(') {
      if (negateNext) { negateDepth = 1; negateNext = false; }
      continue;
    }
    if (tok.kind !== 'term') continue;
    if (negateNext) { negateNext = false; continue; }
    const val = tok.value.trim();
    if (val.length > 0 && HAS_INDEXABLE_RE.test(val)) terms.push(val);
    if (terms.length >= 32) break;
  }
  return Array.from(new Set(terms)).sort((a, b) => b.length - a.length);
};

const renderFtsSnippet = (text, query, maxChars) => {
  if (text === null || text === undefined) return null;
  const str = String(text);
  const rawMax = maxChars === undefined || maxChars === null ? 160 : Number(maxChars);
  const clamped = Number.isFinite(rawMax) ? Math.max(40, Math.min(1000, Math.trunc(rawMax))) : 160;
  const terms = extractSnippetTerms(query === null || query === undefined ? '' : query);
  if (terms.length === 0) {
    return str.length <= clamped ? str : str.slice(0, clamped) + '…';
  }
  const escaped = terms.map((t) => t.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&'));
  const re = new RegExp(escaped.join('|'), 'giu');
  const first = re.exec(str);
  if (!first) {
    return str.length <= clamped ? str : str.slice(0, clamped) + '…';
  }
  let start = 0;
  let end = str.length;
  if (str.length > clamped) {
    const center = first.index + Math.floor(first[0].length / 2);
    start = Math.max(0, center - Math.floor(clamped / 2));
    end = Math.min(str.length, start + clamped);
    if (end - start < clamped) start = Math.max(0, end - clamped);
  }
  const slice = str.slice(start, end).replace(re, (m) => '[' + m + ']');
  return (start > 0 ? '…' : '') + slice + (end < str.length ? '…' : '');
};

const normalizeCell = (value, maxCellChars) => {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') {
    const asNumber = Number(value);
    return Number.isSafeInteger(asNumber) ? asNumber : String(value);
  }
  if (value instanceof Uint8Array) return '[blob: ' + value.byteLength + ' bytes]';
  const text = String(value);
  if (text.length > maxCellChars) {
    return text.slice(0, maxCellChars) + '...[truncated ' + text.length + ' chars]';
  }
  return text;
};

const replyAndExit = (payload) => {
  if (typeof process.send === 'function') {
    process.send(payload, () => process.exit(0));
  } else {
    process.exit(1);
  }
};

const run = (workerData) => {
  const startedAt = Date.now();
  let db = null;
  let memFtsDb = null;
  let payload;
  try {
    if (workerData.dbPath !== null) {
      db = new DatabaseSync(workerData.dbPath, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 2000');
    } else {
      db = new DatabaseSync(':memory:');
      db.deserialize(workerData.serializedDb);
    }
    db.enableDefensive(true);

    const blockedNotClause = workerData.blockedSenderKeys
      .map((key) => 'NOT sender_key:' + key)
      .join(' ');
    const allowedFtsTempTables = new Set();
    let secretMsgStateTable = null;
    let msgStateSource = 'fts_src.message_state';

    if (workerData.ftsDbPath !== null) {
      const ftsUri = url.pathToFileURL(workerData.ftsDbPath).href + '?mode=ro';
      db.exec('ATTACH DATABASE ' + sqlQuote(ftsUri) + ' AS fts_src');
      for (const call of workerData.ftsCalls) {
        const ftsTable = call.scope === 'messages' ? 'messages_fts' : 'events_fts';
        const finalMatch = blockedNotClause.length > 0
          ? '(content:(' + call.matchExpr + ')) ' + blockedNotClause
          : 'content:(' + call.matchExpr + ')';
        db.exec('CREATE TEMP TABLE ' + call.tempTableName + ' (event_id INTEGER PRIMARY KEY, rank REAL)');
        db.prepare(
          'INSERT INTO temp.' + call.tempTableName + ' (event_id, rank) '
          + 'SELECT rowid, bm25(' + ftsTable + ', 0.0, 1.0) AS rank '
          + 'FROM fts_src.' + ftsTable + ' '
          + 'WHERE ' + ftsTable + ' MATCH ? '
          + 'ORDER BY rank ASC LIMIT ' + workerData.ftsSafetyLimit
        ).run(finalMatch);
        allowedFtsTempTables.add(call.tempTableName);
      }
    } else {
      memFtsDb = new DatabaseSync(':memory:');
      memFtsDb.deserialize(workerData.serializedFtsDb);
      secretMsgStateTable = '__rls_ms_' + crypto.randomBytes(16).toString('hex');
      msgStateSource = 'temp.' + secretMsgStateTable;
      db.exec(
        'CREATE TEMP TABLE ' + secretMsgStateTable
        + ' (event_id INTEGER PRIMARY KEY, text TEXT NOT NULL, is_edited INTEGER NOT NULL, is_deleted INTEGER NOT NULL)'
      );
      const stateRows = memFtsDb.prepare('SELECT event_id, text, is_edited, is_deleted FROM message_state').all();
      if (stateRows.length > 0) {
        db.exec('BEGIN');
        const insState = db.prepare('INSERT INTO temp.' + secretMsgStateTable + ' VALUES (?, ?, ?, ?)');
        for (const r of stateRows) insState.run(r.event_id, r.text, r.is_edited, r.is_deleted);
        db.exec('COMMIT');
      }
      for (const call of workerData.ftsCalls) {
        const ftsTable = call.scope === 'messages' ? 'messages_fts' : 'events_fts';
        const finalMatch = blockedNotClause.length > 0
          ? '(content:(' + call.matchExpr + ')) ' + blockedNotClause
          : 'content:(' + call.matchExpr + ')';
        db.exec('CREATE TEMP TABLE ' + call.tempTableName + ' (event_id INTEGER PRIMARY KEY, rank REAL)');
        const hits = memFtsDb.prepare(
          'SELECT rowid AS event_id, bm25(' + ftsTable + ', 0.0, 1.0) AS rank '
          + 'FROM ' + ftsTable + ' '
          + 'WHERE ' + ftsTable + ' MATCH ? '
          + 'ORDER BY rank ASC LIMIT ' + workerData.ftsSafetyLimit
        ).all(finalMatch);
        if (hits.length > 0) {
          db.exec('BEGIN');
          const insHit = db.prepare('INSERT INTO temp.' + call.tempTableName + ' VALUES (?, ?)');
          for (const h of hits) insHit.run(h.event_id, h.rank);
          db.exec('COMMIT');
        }
        allowedFtsTempTables.add(call.tempTableName);
      }
      memFtsDb.close();
      memFtsDb = null;
    }

    db.function('fts_snippet', { deterministic: true, varargs: true }, (text, query, maxChars) =>
      renderFtsSnippet(text, query, maxChars)
    );

    // Random per-query inner view names generated after receiving the SQL prevent
    // CTE shadowing attacks (e.g. \`WITH messages AS (SELECT * FROM main.events)\`)
    // because SQLite passes CTE names in the same \`zTriggerOrView\` authorizer slot.
    const secretMessagesView = '__rls_m_' + crypto.randomBytes(16).toString('hex');
    const secretEventsView = '__rls_e_' + crypto.randomBytes(16).toString('hex');
    const chatLiteral = sqlQuote(workerData.chatId);
    const blockedList = workerData.blockedUserIds.map(sqlQuote).join(', ');
    const messagesBlockedClause = blockedList.length > 0
      ? ' AND (e.sender_id IS NULL OR e.sender_id NOT IN (' + blockedList + '))'
      : '';
    const eventsBlockedClause = blockedList.length > 0
      ? " AND NOT (type IN ('message', 'edit') AND sender_id IN (" + blockedList + '))'
      : '';

    // Look up latest text / is_edited / is_deleted via PK-indexed scalar
    // subqueries inside a single-table view: SQLite flattenSubquery emits a
    // table-level SQLITE_READ(table, "", db, null) outside view context for
    // multi-table JOIN views, which collides with SELECT count(*) FROM main.events.
    // Keeping the view single-table also lets COUNT(*) stay on covering indexes.
    db.exec(
      'CREATE TEMP VIEW ' + secretMessagesView + ' AS SELECT '
      + 'e.id AS event_id, '
      + 'e.message_id, '
      + 'e.timestamp, '
      + "strftime('%Y-%m-%d %H:%M:%S', e.timestamp + e.utc_offset_min * 60, 'unixepoch') AS sent_at, "
      + 'e.utc_offset_min, '
      + 'e.sender_id, '
      + 'e.is_self_sent, '
      + "json_extract(e.payload, '$.sender.displayName') AS sender_name, "
      + "json_extract(e.payload, '$.sender.contactName') AS sender_contact_name, "
      + "json_extract(e.payload, '$.sender.username') AS sender_username, "
      + "json_extract(e.payload, '$.sender.tag') AS sender_tag, "
      + '(SELECT ms.text FROM ' + msgStateSource + ' ms WHERE ms.event_id = e.id) AS text, '
      + '(SELECT ms.is_edited FROM ' + msgStateSource + ' ms WHERE ms.event_id = e.id) AS is_edited, '
      + '(SELECT ms.is_deleted FROM ' + msgStateSource + ' ms WHERE ms.event_id = e.id) AS is_deleted, '
      + "json_extract(e.payload, '$.replyToMessageId') AS reply_to_message_id, "
      + "COALESCE(json_array_length(e.payload, '$.attachments'), 0) AS attachment_count, "
      + "json_extract(e.payload, '$.attachments') AS attachments_json "
      + 'FROM main.events e '
      + 'WHERE e.chat_id = ' + chatLiteral + " AND e.type = 'message'" + messagesBlockedClause
    );
    db.exec('CREATE TEMP VIEW messages AS SELECT * FROM temp.' + secretMessagesView);

    db.exec(
      'CREATE TEMP VIEW ' + secretEventsView + ' AS SELECT '
      + 'id, '
      + 'type, '
      + 'received_at, '
      + 'timestamp, '
      + "strftime('%Y-%m-%d %H:%M:%S', timestamp + utc_offset_min * 60, 'unixepoch') AS sent_at, "
      + 'utc_offset_min, '
      + 'message_id, '
      + 'sender_id, '
      + 'is_self_sent, '
      + 'payload '
      + 'FROM main.events '
      + 'WHERE chat_id = ' + chatLiteral + eventsBlockedClause
    );
    db.exec('CREATE TEMP VIEW events AS SELECT * FROM temp.' + secretEventsView);

    db.exec('PRAGMA query_only = ON');

    db.setAuthorizer((action, arg1, arg2, arg3, arg4) => {
      if (action === C.SQLITE_SELECT) return C.SQLITE_OK;
      if (action === C.SQLITE_FUNCTION) {
        return DENIED_FUNCTIONS.has(String(arg2).toLowerCase()) ? C.SQLITE_DENY : C.SQLITE_OK;
      }
      if (action === C.SQLITE_READ) {
        if (arg3 === null) return C.SQLITE_OK;
        if (arg3 === 'main' && (arg1 === 'json_each' || arg1 === 'json_tree')) return C.SQLITE_OK;
        if (arg3 === 'temp' && (arg1 === 'messages' || arg1 === 'events' || allowedFtsTempTables.has(arg1))) {
          return C.SQLITE_OK;
        }
        if (arg3 === 'temp' && arg1 === secretMessagesView && arg4 === 'messages') return C.SQLITE_OK;
        if (arg3 === 'temp' && arg1 === secretEventsView && arg4 === 'events') return C.SQLITE_OK;
        if (arg3 === 'main' && arg1 === 'events' && (arg4 === secretMessagesView || arg4 === secretEventsView)) {
          return C.SQLITE_OK;
        }
        if (arg3 === 'fts_src' && arg1 === 'message_state' && arg4 === secretMessagesView) {
          return C.SQLITE_OK;
        }
        if (
          secretMsgStateTable !== null
          && arg3 === 'temp'
          && arg1 === secretMsgStateTable
          && arg4 === secretMessagesView
        ) {
          return C.SQLITE_OK;
        }
        return C.SQLITE_DENY;
      }
      return C.SQLITE_DENY;
    });

    const stmt = db.prepare(workerData.sql);
    stmt.setReturnArrays(true);
    const columns = stmt.columns().map((c) => c.name);
    const rows = [];
    let truncated = false;
    for (const rawRow of stmt.iterate()) {
      if (rows.length >= workerData.maxRows) {
        truncated = true;
        break;
      }
      rows.push(rawRow.map((cell) => normalizeCell(cell, workerData.maxCellChars)));
    }
    payload = {
      ok: true,
      columns,
      rows,
      truncated,
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    const message = err && typeof err.message === 'string' ? err.message : String(err);
    const errcode = err && typeof err.errcode === 'number' ? err.errcode : undefined;
    const isSqlite = Boolean(err && (err.code === 'ERR_SQLITE_ERROR' || errcode !== undefined));
    let kind = 'unexpected';
    if (errcode === 23 || /not authorized|prohibited|cannot modify .* because it is a view|readonly database/i.test(message)) {
      kind = 'unauthorized';
    } else if (isSqlite) {
      kind = 'invalid_sql';
    }
    payload = { ok: false, kind, message };
  } finally {
    if (memFtsDb) {
      try {
        memFtsDb.close();
      } catch {
        // Ignore close error on failed initialization.
      }
    }
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close error on failed initialization.
      }
    }
  }
  replyAndExit(payload);
};

process.once('message', run);
`;

const clampInt = (value: number | undefined, fallback: number, min: number, max: number): number => {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
};

/**
 * Executes a single read-only SQLite `SELECT` against chat-scoped `messages`
 * and `events` views (plus optional `fts_search(query, scope)` table-valued
 * full-text search) inside an isolated child process with a hard timeout.
 */
export const queryChatDb = (
  db: DB,
  chatId: string,
  sql: string,
  options?: ChatDbQueryOptions,
): Promise<ChatDbQueryResult> => {
  const signal = options?.signal;
  if (signal?.aborted) {
    const reason: unknown = signal.reason;
    return Promise.reject(reason instanceof Error ? reason : new DOMException('Aborted', 'AbortError'));
  }

  const trimmedSql = sql.trim();
  if (trimmedSql.length === 0)
    return Promise.reject(new ChatDbQueryError('invalid_sql', 'SQL query must not be empty.'));
  if (trimmedSql.length > CHAT_DB_MAX_SQL_CHARS)
    return Promise.reject(new ChatDbQueryError('invalid_sql', `SQL query exceeds ${CHAT_DB_MAX_SQL_CHARS} characters.`));

  let rewritten: ReturnType<typeof rewriteFtsSearchSql>;
  try {
    rewritten = rewriteFtsSearchSql(trimmedSql);
  } catch (err) {
    return Promise.reject(err);
  }

  const maxRows = clampInt(options?.maxRows, CHAT_DB_DEFAULT_MAX_ROWS, 1, CHAT_DB_HARD_MAX_ROWS);
  const timeoutMs = clampInt(options?.timeoutMs, CHAT_DB_DEFAULT_TIMEOUT_MS, 500, CHAT_DB_MAX_TIMEOUT_MS);
  const blockedUserIds = options?.blockedUserIds ? [...options.blockedUserIds] : [];
  const blockedSenderKeys = blockedUserIds.map(senderKeyToken);
  const rawDbName = db.$client.name;
  const isInMemory = rawDbName === '' || rawDbName === ':memory:';
  const readyFts = ensureChatFtsReady(db, chatId);

  const workerData: QueryWorkerInput = {
    dbPath: isInMemory ? null : rawDbName,
    serializedDb: isInMemory ? db.$client.serialize() : null,
    ftsDbPath: readyFts.ftsDbPath,
    serializedFtsDb: readyFts.serializedFtsDb,
    chatId,
    blockedUserIds,
    blockedSenderKeys,
    sql: rewritten.rewrittenSql,
    ftsCalls: rewritten.calls,
    ftsSafetyLimit: CHAT_DB_FTS_SAFETY_LIMIT,
    maxRows,
    maxCellChars: CHAT_DB_MAX_CELL_CHARS,
  };

  return new Promise<ChatDbQueryResult>((resolve, reject) => {
    const child = spawn(process.execPath, ['--no-warnings', '-e', SQLITE_QUERY_WORKER_SOURCE], {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      serialization: 'advanced',
    });

    let settled = false;
    let stderrText = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrText.length < 2_048) stderrText += chunk.toString('utf8');
    });

    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const finish = (cb: () => void): void => {
      if (settled) return;
      settled = true;
      cleanup();
      cb();
    };

    const killChild = (): void => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    };

    const onAbort = (): void => {
      finish(() => {
        killChild();
        const reason: unknown = signal?.reason;
        reject(reason instanceof Error ? reason : new DOMException('Aborted', 'AbortError'));
      });
    };

    const timer = setTimeout(() => {
      finish(() => {
        killChild();
        reject(new ChatDbQueryError(
          'timeout',
          `SQL query timed out after ${timeoutMs}ms. Add narrower WHERE filters (event_id, message_id, sender_id, timestamp) or a smaller LIMIT.`,
        ));
      });
    }, timeoutMs);

    signal?.addEventListener('abort', onAbort, { once: true });

    child.on('message', (msg: QueryWorkerOutput) => {
      finish(() => {
        if (msg.ok) {
          resolve({
            columns: msg.columns,
            rows: msg.rows,
            truncated: msg.truncated,
            durationMs: msg.durationMs,
          });
        } else if (msg.kind === 'unexpected') {
          reject(new Error(msg.message));
        } else {
          reject(new ChatDbQueryError(msg.kind, msg.message));
        }
      });
    });

    child.on('error', err => {
      finish(() => reject(err));
    });

    child.on('exit', (code, exitSignal) => {
      if (!settled) {
        const detail = stderrText.trim();
        const suffix = detail ? `: ${detail}` : '';
        finish(() => reject(new Error(
          `SQLite query child process exited unexpectedly (code=${String(code)}, signal=${String(exitSignal)})${suffix}`,
        )));
      }
    });

    child.send(workerData, err => {
      if (err) {
        finish(() => {
          killChild();
          reject(err);
        });
      }
    });
  });
};
