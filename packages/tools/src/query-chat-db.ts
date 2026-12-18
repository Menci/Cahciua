import type { ToolDefinition } from '@cahciua/agent';
import { ChatDbQueryError } from '@cahciua/contracts';
import type { EventStore } from '@cahciua/contracts';
import * as v from 'valibot';

export interface QueryChatDbToolDeps {
  readonly eventStore: EventStore;
  readonly blockedUserIds: ReadonlySet<string>;
}

const QUERY_CHAT_DB_DESCRIPTION = [
  'Run a single read-only SQLite SELECT query against the current chat\'s history.',
  'Only `messages`, `events`, and `fts_search(query, scope)` are accessible (other tables, PRAGMA, ATTACH, writes, and recursive CTEs are denied).',
  '',
  '1. `messages` (blocked users excluded):',
  '   `event_id` (INTEGER, timeline order), `message_id` (TEXT), `timestamp` (INTEGER sec), `sent_at` (TEXT local `YYYY-MM-DD HH:MM:SS`), `utc_offset_min` (INTEGER), `sender_id` (TEXT), `is_self_sent` (0/1), `sender_name` (TEXT), `sender_contact_name` / `sender_username` / `sender_tag` (TEXT|NULL), `text` (TEXT, latest edited), `is_edited` (0/1), `is_deleted` (0/1, text kept), `reply_to_message_id` (TEXT|NULL), `attachment_count` (INTEGER), `attachments_json` (JSON array; 0-based index `i` maps to `file_id = message_id || ":" || i`).',
  '',
  '2. `events` (raw immutable timeline: `message`, `edit`, `delete`, `reaction`, `service`, `chat_profile`, `message_enrich`, `tool_call`, `task_completed`, `agent_message`, `sticker_pack_updated`):',
  '   `id` (INTEGER), `type` (TEXT), `received_at` (INTEGER ms), `timestamp` (INTEGER sec), `sent_at` (TEXT), `utc_offset_min` (INTEGER), `message_id` / `sender_id` (TEXT|NULL), `is_self_sent` (0/1), `payload` (JSON; use `json_extract` / `json_each`).',
  '',
  '3. Full-text search (prefer over `LIKE`):',
  '   - `fts_search(query, scope)` in `FROM`/`JOIN` returns `(event_id INTEGER, rank REAL)` (lower `rank` = better BM25). Both string literals are required; `scope` is `\'messages\'` (latest text, link previews, attachment filenames) or `\'events\'` (all raw events, including pre-edit text).',
  '   - `query`: CJK substrings (1+ chars), words, space=AND, `OR`, `NOT`, `( )`, `"phrase"`, `prefix*`, `NEAR(a b, N)`.',
  '   - `fts_snippet(text, query [, max_chars])`: highlighted excerpt around matches.',
  '',
  'Examples:',
  '  SELECT m.message_id, m.sent_at, m.sender_name, m.text, m.is_edited, m.is_deleted',
  '  FROM fts_search(\'关键词 keyword\', \'messages\') s JOIN messages m ON m.event_id = s.event_id',
  '  WHERE m.is_deleted = 0 ORDER BY s.rank LIMIT 20',
  '',
  '  SELECT e.id, e.type, e.sent_at, fts_snippet(e.payload, \'error OR timeout\', 160) AS snip',
  '  FROM fts_search(\'error OR timeout\', \'events\') s JOIN events e ON e.id = s.event_id',
  '  ORDER BY s.rank LIMIT 10',
  '',
  'Indexed columns: `event_id`/`id`, `message_id`, `sender_id`, `timestamp`. Add `LIMIT` when browsing.',
].join('\n');

const QueryChatDbSchema = v.object({
  sql: v.pipe(
    v.string(),
    v.minLength(1),
    v.description('Single read-only SQLite SELECT query referencing `messages`, `events`, and/or `fts_search(query, scope)`.'),
  ),
  max_rows: v.optional(v.pipe(
    v.number(),
    v.integer(),
    v.minValue(1),
    v.maxValue(200),
    v.description('Maximum rows to return (default 100, max 200).'),
  )),
});

export const createQueryChatDbTool = (deps: QueryChatDbToolDeps): ToolDefinition => ({
  name: 'query_chat_db',
  description: QUERY_CHAT_DB_DESCRIPTION,
  schema: QueryChatDbSchema,
  meta: { concurrency: 'parallel', recordEvent: true, truncateOutput: true },
  execute: async (input, ctx) => {
    const { sql, max_rows } = input as v.InferOutput<typeof QueryChatDbSchema>;
    try {
      const result = await deps.eventStore.querySql(sql, {
        blockedUserIds: deps.blockedUserIds,
        ...(max_rows !== undefined ? { maxRows: max_rows } : {}),
        signal: ctx.signal,
      });
      return {
        content: JSON.stringify({
          columns: result.columns,
          rows: result.rows,
          row_count: result.rows.length,
          truncated: result.truncated,
          duration_ms: result.durationMs,
        }),
      };
    } catch (err) {
      if (err instanceof ChatDbQueryError) {
        return {
          content: JSON.stringify({
            error: err.message,
            kind: err.kind,
          }),
        };
      }
      throw err;
    }
  },
});
