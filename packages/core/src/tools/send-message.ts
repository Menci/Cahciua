import type { SendMessageAttachment } from '@cahciua/contracts';
import * as v from 'valibot';

import { createTool } from './create-tool';
import type { CahciuaTool } from './types';

export type { SendMessageAttachment };

export const createSendMessageTool = (
  send: (text: string, replyTo?: string, attachments?: SendMessageAttachment[]) => Promise<{ messageId: string }>,
  messageExists: (messageId: string) => boolean,
): CahciuaTool => createTool({
  name: 'send_message',
  description: 'Send a message to the current conversation, optionally with media attachments.',
  schema: v.object({
    text: v.pipe(
      v.string(),
      v.description('The message to send. When sending attachments, this becomes the caption.'),
    ),
    reply_to: v.optional(v.pipe(
      v.string(),
      v.description('The ID of an earlier message to create a quoted reply. A quoted reply is always preferred whenever your response is related to an earlier message.'),
    )),
    still_working: v.optional(v.pipe(
      v.boolean(),
      v.description('Set to `true` while you are still working on an agentic task and need another step after this message. Defaults to `false`.'),
    )),
    attachments: v.optional(v.pipe(
      v.array(v.object({
        type: v.pipe(
          v.picklist(['document', 'photo', 'video', 'audio', 'voice', 'animation', 'video_note']),
          v.description('The type of media to send.'),
        ),
        path: v.pipe(v.string(), v.description('File path in the workspace.')),
        file_name: v.optional(v.pipe(v.string(), v.description('Override filename (for document type only).'))),
      })),
      v.description('Media attachments to send. Up to 10 attachments can be sent as a media group (album). A media group can only contain either a mix of photos and videos, or a single media type.'),
    )),
  }),
  execute: async ({ text, reply_to, still_working, attachments }) => {
    const replyTo = reply_to != null && reply_to !== '' ? reply_to : undefined;
    if (replyTo !== undefined && !messageExists(replyTo)) {
      return {
        content: JSON.stringify({ error: `No such reply_to message_id ${replyTo} in this chat — refusing to call Telegram with an unknown id. Send the message without reply_to, or use a valid id.` }),
        requiresFollowUp: true,
      };
    }
    const normalizedAttachments: SendMessageAttachment[] | undefined = attachments?.map(
      ({ file_name, ...rest }) => ({ ...rest, ...(file_name !== undefined ? { fileName: file_name } : {}) }),
    );
    const result = await send(text, replyTo, normalizedAttachments);
    return {
      content: JSON.stringify({ ok: true, message_id: result.messageId }),
      requiresFollowUp: still_working ?? false,
    };
  },
});
