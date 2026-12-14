import * as v from 'valibot';

import { createTool } from './create-tool';
import type { CahciuaTool } from './types';

export const createReactTool = (
  setReaction: (messageId: string, emoji: string | undefined) => Promise<void>,
  messageExists: (messageId: string) => boolean,
): CahciuaTool => createTool({
  name: 'react',
  description: 'Add or remove your emoji reaction on a message in the current chat. Bot accounts can only set one reaction per message; calling react again replaces the previous one.',
  schema: v.object({
    message_id: v.pipe(v.string(), v.description('The ID of an existing message.')),
    emoji: v.optional(v.pipe(v.string(), v.description('A single emoji (e.g. "👍", "❤️"). Required unless remove=true.'))),
    remove: v.optional(v.pipe(v.boolean(), v.description('Set to `true` to clear your reaction on this message instead of adding one. Defaults to `false`.'))),
    still_working: v.optional(v.pipe(
      v.boolean(),
      v.description('Set to `true` if you still have more actions or a message to send after reacting. Defaults to `false`.'),
    )),
  }),
  executionMode: 'ordered',
  execute: async ({ message_id, emoji, remove, still_working }) => {
    if (!messageExists(message_id))
      return { content: JSON.stringify({ error: `No such message_id ${message_id} in this chat — refusing to call Telegram with an unknown id.` }), requiresFollowUp: true };
    const targetEmoji = remove ? undefined : emoji;
    if (!remove && !emoji) throw new Error('emoji is required when remove is not true');
    await setReaction(message_id, targetEmoji);
    return { content: JSON.stringify({ ok: true }), requiresFollowUp: still_working ?? false };
  },
});
