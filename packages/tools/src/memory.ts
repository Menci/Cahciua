import type { ToolDefinition } from '@cahciua/agent';
import { DEFAULT_MEMORY_LIMITS } from '@cahciua/contracts';
import type { MemoryLimits, MemoryStore } from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';
import * as v from 'valibot';

export interface CreateEditMemoryToolDeps {
  readonly chatId: string;
  readonly memories: MemoryStore;
  readonly memoryLimits?: MemoryLimits;
  readonly logger: Logger;
}

const EditMemorySchema = v.object({
  target: v.pipe(
    v.picklist(['chat', 'user']),
    v.description('Memory scope: `chat` for this group chat, or `user` for cross-chat notes about a specific person.'),
  ),
  user_id: v.optional(v.pipe(
    v.string(),
    v.minLength(1),
    v.description('User ID from `<user-profile uid="...">` (required when `target="user"`).'),
  )),
  action: v.pipe(
    v.picklist(['append', 'replace', 'overwrite', 'read']),
    v.description('`append` adds text at the end, `replace` swaps one unique exact substring (`new_text=""` deletes it), `overwrite` replaces the entire text (`text=""` clears it), `read` returns current text.'),
  ),
  text: v.optional(v.pipe(
    v.string(),
    v.description('Plain text to append (`action="append"`) or full replacement text (`action="overwrite"`, `""` clears memory).'),
  )),
  old_text: v.optional(v.pipe(
    v.string(),
    v.description('Exact unique substring to find (`action="replace"`).'),
  )),
  new_text: v.optional(v.pipe(
    v.string(),
    v.description('Replacement substring (`action="replace"`; pass `""` to delete `old_text`).'),
  )),
});

const findOccurrences = (haystack: string, needle: string): { count: number; firstIndex: number } => {
  let count = 0;
  let firstIndex = -1;
  let from = 0;
  while (true) {
    const idx = haystack.indexOf(needle, from);
    if (idx === -1) break;
    if (firstIndex === -1) firstIndex = idx;
    count += 1;
    from = idx + needle.length;
  }
  return { count, firstIndex };
};

export const createEditMemoryTool = (deps: CreateEditMemoryToolDeps): ToolDefinition => {
  const limits = deps.memoryLimits ?? DEFAULT_MEMORY_LIMITS;
  const log = deps.logger.withContext('tools');

  return {
    name: 'edit_memory',
    description: `Read or update your durable plain-text memory notes for this group chat (\`target="chat"\`, current chat ID \`${deps.chatId}\`) or a specific user across chats (\`target="user"\`). Cite source message IDs in \`<chatId>#<messageId>\` format (e.g. \`${deps.chatId}#12345\`) for every recorded fact so surrounding context can be queried directly.`,
    schema: EditMemorySchema,
    meta: { concurrency: 'exclusive', recordEvent: true, truncateOutput: false },
    execute: input => {
      const { target, user_id, action, text, old_text, new_text } = input as v.InferOutput<typeof EditMemorySchema>;

      if (target === 'user' && !user_id)
        return { content: JSON.stringify({ error: '`user_id` is required when `target="user"`.' }) };
      if (target === 'chat' && user_id !== undefined)
        return { content: JSON.stringify({ error: '`user_id` must be omitted when `target="chat"`.' }) };

      const current = target === 'user' ? deps.memories.readUser(user_id!) : deps.memories.readChat();
      const maxChars = target === 'user' ? limits.maxUserChars : limits.maxChatChars;

      if (action === 'read') {
        return {
          content: JSON.stringify({
            target,
            ...(user_id ? { user_id } : {}),
            content: current,
            chars: current.length,
            max_chars: maxChars,
          }),
        };
      }

      let next: string;
      if (action === 'append') {
        if (text === undefined || text.length === 0)
          return { content: JSON.stringify({ error: '`text` must be a non-empty string for `action="append"`.' }) };
        next = current.length === 0
          ? text
          : (current.endsWith('\n') || text.startsWith('\n') ? `${current}${text}` : `${current}\n${text}`);
      } else if (action === 'replace') {
        if (!old_text)
          return { content: JSON.stringify({ error: '`old_text` must be a non-empty string for `action="replace"`.' }) };
        if (new_text === undefined)
          return { content: JSON.stringify({ error: '`new_text` is required for `action="replace"` (pass `""` to delete).' }) };
        const { count, firstIndex } = findOccurrences(current, old_text);
        if (count === 0) {
          return {
            content: JSON.stringify({
              error: '`old_text` was not found in current memory.',
              current_content: current,
              chars: current.length,
              max_chars: maxChars,
            }),
          };
        }
        if (count > 1) {
          return {
            content: JSON.stringify({
              error: `\`old_text\` matched ${count} times; provide more surrounding context for a unique match.`,
              current_content: current,
              chars: current.length,
              max_chars: maxChars,
            }),
          };
        }
        const replaced = `${current.slice(0, firstIndex)}${new_text}${current.slice(firstIndex + old_text.length)}`;
        next = replaced.trim() === '' ? '' : replaced;
      } else {
        if (text === undefined)
          return { content: JSON.stringify({ error: '`text` is required for `action="overwrite"` (pass `""` to clear).' }) };
        next = text.trim() === '' ? '' : text;
      }

      if (next.length > maxChars) {
        return {
          content: JSON.stringify({
            error: `Updated memory (${next.length} chars) exceeds limit (${maxChars} chars) by ${next.length - maxChars} chars. Condense or remove outdated entries first.`,
            new_chars: next.length,
            max_chars: maxChars,
            current_content: current,
          }),
        };
      }

      const saved = target === 'user'
        ? deps.memories.saveUser(user_id!, next)
        : deps.memories.saveChat(next);

      log.withFields({
        target,
        ...(user_id ? { userId: user_id } : {}),
        action,
        chars: next.length,
        maxChars,
        changed: saved.changed,
      }).log('Memory updated');

      return {
        content: JSON.stringify({
          ok: true,
          target,
          ...(user_id ? { user_id } : {}),
          chars: next.length,
          max_chars: maxChars,
          ...(saved.changed ? {} : { unchanged: true }),
        }),
      };
    },
  };
};
