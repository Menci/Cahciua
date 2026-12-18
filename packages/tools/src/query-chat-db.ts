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
  'Only two chat-scoped views are accessible (other tables, PRAGMA, ATTACH, writes, and recursive CTEs are denied):',
  '',
  '1. `messages` — messages as initially posted (blocked users excluded):',
  '   `event_id` (INTEGER, monotonic timeline order), `message_id` (TEXT), `timestamp` (INTEGER Unix sec), `sent_at` (TEXT local `YYYY-MM-DD HH:MM:SS`), `utc_offset_min` (INTEGER), `sender_id` (TEXT), `is_self_sent` (INTEGER 0/1), `sender_name` (TEXT), `sender_contact_name` (TEXT|NULL), `sender_username` (TEXT|NULL), `sender_tag` (TEXT|NULL), `text` (TEXT), `reply_to_message_id` (TEXT|NULL), `attachment_count` (INTEGER), `attachments_json` (TEXT JSON array).',
  '   Attachment index `i` (0-based) maps to `file_id = message_id || ":" || i` for `read_image` / `download_file`. `messages` reflects initial posts; check `events` for later edits/deletions.',
  '',
  '2. `events` — full raw timeline for this chat (`type` in `message`, `edit`, `delete`, `reaction`, `service`, `chat_profile`, `message_enrich`, `tool_call`, `task_completed`, `sticker_pack_updated`):',
  '   `id` (INTEGER), `type` (TEXT), `received_at` (INTEGER ms), `timestamp` (INTEGER sec), `sent_at` (TEXT local `YYYY-MM-DD HH:MM:SS`), `utc_offset_min` (INTEGER), `message_id` (TEXT|NULL), `sender_id` (TEXT|NULL), `is_self_sent` (INTEGER 0/1), `payload` (TEXT JSON; use `json_extract` / `json_each`).',
  '',
  'Indexed filters: `event_id`/`id`, `message_id`, `sender_id`, `timestamp`. Add `LIMIT` when browsing.',
].join('\n');

const QueryChatDbSchema = v.object({
  sql: v.pipe(
    v.string(),
    v.minLength(1),
    v.description('Single read-only SQLite SELECT query referencing `messages` and/or `events`.'),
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
