---
name: updating-memory
description: >-
  Inspect or update Cahciua's durable SQLite chat or user memory out of band
  (reading or editing `chat_memory_revisions` / `user_memory_revisions` in
  `data/cahciua.db` and refreshing idle warm sessions cleanly without restarting
  the bot).
---

# Updating Cahciua Memory

Use this skill when reading, appending, revising, or pruning Cahciua's persistent chat or user memory directly in the SQLite database (`database.path` from `config.yaml`, usually `data/cahciua.db`).

## 1. Locate Targets & Current Memory

- **Chat IDs**: check `config.yaml` (`chats.entries`) or `chat_windows`.
- **User IDs**: check `user_memory_revisions`, `events` (`json_extract(payload_json, '$.sender')`), or `contacts.json`.
- **Read current text** (immutable revision tables — always take the row with the highest `id`):
  - Chat: `SELECT id, after_event_id, content FROM chat_memory_revisions WHERE chat_id = ? ORDER BY id DESC LIMIT 1`
  - User: `SELECT id, content FROM user_memory_revisions WHERE user_id = ? ORDER BY id DESC LIMIT 1`

## 2. Formatting & Budget Rules

- Preserve existing valid entries; update or delete stale facts cleanly.
- Prefix new entries with `[YYYY-MM-DD]` in local date.
- When derived from chat history, cite source message anchors in `<chatId>#<messageId>` format (e.g. `-100123456#789`).
- Stay within limits (`memory.maxChatChars`, default `8000`; `memory.maxUserChars`, default `2000`).
- Never rewrite historical rows in `events` or overwrite prior revision rows — always `INSERT` a new revision row.

## 3. Writing Chat Memory (`chat_memory_revisions`)

Window prompts load chat memory via `after_event_id < chat_windows.cursor_event_id` (`ORDER BY id DESC LIMIT 1`), and warm `primary` sessions already cached the prior `<chat-profile><memory>` inside `agent_session_chunks`.

To make an out-of-band edit take effect on the very next turn without restarting the bot:

1. Check `agent_sessions` for `(chat_id, role = 'primary')` and verify `JSON.parse(turn_state).status !== 'running'`. Wait or abort if a turn is actively running.
2. Read `cursor_event_id` from `chat_windows` for `chat_id`.
3. In a single `BEGIN IMMEDIATE` SQLite transaction:
   - `INSERT INTO chat_memory_revisions (chat_id, after_event_id, content, created_at)` with `after_event_id = max(1, cursor_event_id - 1)` so both `readChat()` and the active window's `loadChatBeforeEventId(cursor_event_id)` see the new revision immediately.
   - `DELETE FROM agent_sessions WHERE chat_id = ? AND role = 'primary'` (cascades to `agent_session_chunks` while preserving `chat_windows` summary and cursors) so the next turn re-seeds cleanly with the updated memory.

## 4. Writing User Memory (`user_memory_revisions`)

`user_memory_revisions` is cross-chat and stamped onto `sender.memoryRevisionId` whenever that user sends a new event; `ProfileTracker` automatically emits `<user-updated>` on their next message.

- Simply `INSERT INTO user_memory_revisions (user_id, content, created_at)` inside `BEGIN IMMEDIATE` (skip if `content` is unchanged from the latest revision).
- No session reset or service restart is needed unless a chat must see the update before that user speaks again.

## 5. Verify

Query the latest revision row back (`ORDER BY id DESC LIMIT 1`) and confirm character length and exact text before reporting.
