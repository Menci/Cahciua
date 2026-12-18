import { Worker } from 'node:worker_threads';

import { ChatDbQueryError } from '@cahciua/contracts';
import type {
  ChatDbQueryErrorKind,
  ChatDbQueryOptions,
  ChatDbQueryResult,
  ChatDbQueryValue,
} from '@cahciua/contracts';

import type { DB } from './client';

export const CHAT_DB_DEFAULT_MAX_ROWS = 100;
export const CHAT_DB_HARD_MAX_ROWS = 200;
export const CHAT_DB_DEFAULT_TIMEOUT_MS = 5_000;
export const CHAT_DB_MAX_TIMEOUT_MS = 15_000;
export const CHAT_DB_MAX_SQL_CHARS = 8_000;
export const CHAT_DB_MAX_CELL_CHARS = 4_000;

interface QueryWorkerInput {
  readonly dbPath: string | null;
  readonly serializedDb: Uint8Array | null;
  readonly chatId: string;
  readonly blockedUserIds: readonly string[];
  readonly sql: string;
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

// Self-contained worker evaluated via `new Worker(source, { eval: true })` so it
// works identically under `tsx`, Vitest, and single-file `tsdown` bundles without
// extra entrypoints. Uses Node 24's built-in `node:sqlite` `setAuthorizer` with
// two-layer randomized TEMP VIEWs to enforce chat-scoped row-level isolation at
// SQLite's own compiler boundary (defeating CTE name-shadowing, PRAGMA, ATTACH,
// sqlite_master, and recursive CTE / memory-bomb DoS).
const SQLITE_QUERY_WORKER_SOURCE = `
'use strict';
const crypto = require('node:crypto');
const { parentPort, workerData } = require('node:worker_threads');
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

const run = () => {
  const startedAt = Date.now();
  let db = null;
  try {
    if (workerData.dbPath !== null) {
      db = new DatabaseSync(workerData.dbPath, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 2000');
    } else {
      db = new DatabaseSync(':memory:');
      db.deserialize(workerData.serializedDb);
    }
    db.enableDefensive(true);

    // Random per-query inner view names generated after receiving the SQL prevent
    // CTE shadowing attacks (e.g. \`WITH messages AS (SELECT * FROM main.events)\`)
    // because SQLite passes CTE names in the same \`zTriggerOrView\` authorizer slot.
    const secretMessagesView = '__rls_m_' + crypto.randomBytes(16).toString('hex');
    const secretEventsView = '__rls_e_' + crypto.randomBytes(16).toString('hex');
    const chatLiteral = sqlQuote(workerData.chatId);
    const blockedList = workerData.blockedUserIds.map(sqlQuote).join(', ');
    const messagesBlockedClause = blockedList.length > 0
      ? ' AND (sender_id IS NULL OR sender_id NOT IN (' + blockedList + '))'
      : '';
    const eventsBlockedClause = blockedList.length > 0
      ? " AND NOT (type IN ('message', 'edit') AND sender_id IN (" + blockedList + '))'
      : '';

    db.exec(
      'CREATE TEMP VIEW ' + secretMessagesView + ' AS SELECT '
      + 'id AS event_id, '
      + 'message_id, '
      + 'timestamp, '
      + "strftime('%Y-%m-%d %H:%M:%S', timestamp + utc_offset_min * 60, 'unixepoch') AS sent_at, "
      + 'utc_offset_min, '
      + 'sender_id, '
      + 'is_self_sent, '
      + "json_extract(payload, '$.sender.displayName') AS sender_name, "
      + "json_extract(payload, '$.sender.contactName') AS sender_contact_name, "
      + "json_extract(payload, '$.sender.username') AS sender_username, "
      + "json_extract(payload, '$.sender.tag') AS sender_tag, "
      + "json_extract(payload, '$.plainText') AS text, "
      + "json_extract(payload, '$.replyToMessageId') AS reply_to_message_id, "
      + "COALESCE(json_array_length(payload, '$.attachments'), 0) AS attachment_count, "
      + "json_extract(payload, '$.attachments') AS attachments_json "
      + 'FROM main.events '
      + 'WHERE chat_id = ' + chatLiteral + " AND type = 'message'" + messagesBlockedClause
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

    if (workerData.dbPath === null) {
      db.exec('PRAGMA query_only = ON');
    }

    db.setAuthorizer((action, arg1, arg2, arg3, arg4) => {
      if (action === C.SQLITE_SELECT) return C.SQLITE_OK;
      if (action === C.SQLITE_FUNCTION) {
        return DENIED_FUNCTIONS.has(String(arg2).toLowerCase()) ? C.SQLITE_DENY : C.SQLITE_OK;
      }
      if (action === C.SQLITE_READ) {
        if (arg3 === null) return C.SQLITE_OK;
        if (arg3 === 'main' && (arg1 === 'json_each' || arg1 === 'json_tree')) return C.SQLITE_OK;
        if (arg3 === 'temp' && (arg1 === 'messages' || arg1 === 'events')) return C.SQLITE_OK;
        if (arg3 === 'temp' && arg1 === secretMessagesView && arg4 === 'messages') return C.SQLITE_OK;
        if (arg3 === 'temp' && arg1 === secretEventsView && arg4 === 'events') return C.SQLITE_OK;
        if (arg3 === 'main' && arg1 === 'events' && (arg4 === secretMessagesView || arg4 === secretEventsView)) {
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
    parentPort.postMessage({
      ok: true,
      columns,
      rows,
      truncated,
      durationMs: Date.now() - startedAt,
    });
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
    parentPort.postMessage({ ok: false, kind, message });
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close error on failed initialization.
      }
    }
  }
};

run();
`;

const clampInt = (value: number | undefined, fallback: number, min: number, max: number): number => {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
};

/**
 * Executes a single read-only SQLite `SELECT` against chat-scoped `messages`
 * and `events` views inside an isolated worker thread with a hard timeout.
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

  const maxRows = clampInt(options?.maxRows, CHAT_DB_DEFAULT_MAX_ROWS, 1, CHAT_DB_HARD_MAX_ROWS);
  const timeoutMs = clampInt(options?.timeoutMs, CHAT_DB_DEFAULT_TIMEOUT_MS, 500, CHAT_DB_MAX_TIMEOUT_MS);
  const blockedUserIds = options?.blockedUserIds ? [...options.blockedUserIds] : [];
  const rawDbName = db.$client.name;
  const isInMemory = rawDbName === '' || rawDbName === ':memory:';

  const workerData: QueryWorkerInput = {
    dbPath: isInMemory ? null : rawDbName,
    serializedDb: isInMemory ? db.$client.serialize() : null,
    chatId,
    blockedUserIds,
    sql: trimmedSql,
    maxRows,
    maxCellChars: CHAT_DB_MAX_CELL_CHARS,
  };

  return new Promise<ChatDbQueryResult>((resolve, reject) => {
    const worker = new Worker(SQLITE_QUERY_WORKER_SOURCE, {
      eval: true,
      workerData,
    });

    let settled = false;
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

    const onAbort = (): void => {
      finish(() => {
        void worker.terminate();
        const reason: unknown = signal?.reason;
        reject(reason instanceof Error ? reason : new DOMException('Aborted', 'AbortError'));
      });
    };

    const timer = setTimeout(() => {
      finish(() => {
        void worker.terminate();
        reject(new ChatDbQueryError(
          'timeout',
          `SQL query timed out after ${timeoutMs}ms. Add narrower WHERE filters (event_id, message_id, sender_id, timestamp) or a smaller LIMIT.`,
        ));
      });
    }, timeoutMs);

    signal?.addEventListener('abort', onAbort, { once: true });

    worker.on('message', (msg: QueryWorkerOutput) => {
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

    worker.on('error', err => {
      finish(() => reject(err));
    });

    worker.on('exit', code => {
      if (!settled && code !== 0) {
        finish(() => reject(new Error(`SQLite query worker exited unexpectedly with code ${code}`)));
      }
    });
  });
};
