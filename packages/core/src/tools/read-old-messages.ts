import * as v from 'valibot';

import { createTool } from './create-tool';
import type { CahciuaTool } from './types';

/** Maximum number of message IDs accepted by a single `read_old_messages` call. */
export const MAX_READ_OLD_MESSAGE_IDS = 10;

/**
 * Look up older messages in the current chat by their message IDs.
 *
 * The chat is implicit: the tool is bound to the chat whose context is being
 * built, so the model can never read another chat's history. `read` receives
 * already-deduplicated IDs and returns the messages rendered in the canonical
 * chatlog XML format.
 */
export const createReadOldMessagesTool = (
  read: (messageIds: string[]) => Promise<string> | string,
): CahciuaTool => createTool({
  name: 'read_old_messages',
  description:
    'Read older messages in the current chat by their message IDs. '
    + 'Use this when you are interested in a message which you know its ID but not its content.',
  schema: v.object({
    message_ids: v.pipe(
      v.array(v.string()),
      v.minLength(1),
      v.maxLength(MAX_READ_OLD_MESSAGE_IDS),
      v.description(`The message IDs to read. Accepts up to ${MAX_READ_OLD_MESSAGE_IDS} IDs per call.`),
    ),
  }),
  execute: async ({ message_ids }) => {
    const messageIds = [...new Set(message_ids.map(id => String(id)).filter(id => id !== ''))];
    if (messageIds.length === 0)
      return { content: JSON.stringify({ error: 'message_ids must contain at least one message ID.' }), requiresFollowUp: true };
    if (messageIds.length > MAX_READ_OLD_MESSAGE_IDS)
      return { content: JSON.stringify({ error: `Too many message IDs: ${messageIds.length} (max ${MAX_READ_OLD_MESSAGE_IDS}).` }), requiresFollowUp: true };

    const xml = await read(messageIds);
    if (xml.trim() === '')
      return { content: JSON.stringify({ error: 'No messages found for the given IDs in this chat.' }), requiresFollowUp: true };
    return { content: xml, requiresFollowUp: true };
  },
});
