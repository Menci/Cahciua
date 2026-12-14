import type { ChatAttachment, SendMessageAttachment, SendStickerTarget, StickerOrAnimationAttachment } from '@cahciua/contracts';
import * as v from 'valibot';

import { createTool } from './create-tool';
import type { CahciuaTool } from './types';

interface SendMessageToolDeps {
  sendMessage: (
    text: string,
    replyTo?: string,
    attachments?: SendMessageAttachment[],
  ) => Promise<{ messageId: string }>;
  sendSticker: (
    sticker: SendStickerTarget,
    replyTo?: string,
    caption?: string,
  ) => Promise<{ messageId: string }>;
  messageExists: (messageId: string) => boolean;
  loadMessageAttachments: (messageId: string) => ChatAttachment[] | undefined;
}

const validationError = (error: string) => ({
  content: JSON.stringify({ error }),
  requiresFollowUp: true,
});

const isStickerOrAnimationAttachment = (attachment: ChatAttachment): attachment is StickerOrAnimationAttachment =>
  attachment.type === 'sticker' || attachment.type === 'animation';

export const createSendMessageTool = (deps: SendMessageToolDeps): CahciuaTool => createTool({
  name: 'send_message',
  description: 'Send a message to the current conversation, optionally with media attachments, or send an in-context sticker or animation via `sticker_file_id`.',
  schema: v.object({
    text: v.optional(v.pipe(
      v.string(),
      v.description('The message to send. When sending attachments or an animation via `sticker_file_id`, this becomes the caption. Omit or leave empty when sending a sticker via `sticker_file_id`.'),
    )),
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
    sticker_file_id: v.optional(v.pipe(
      v.string(),
      v.description('`file-id` (e.g. `"123:0"`) of a sticker or animation that appeared in this chat\'s context.'),
    )),
  }),
  executionMode: ({ attachments }) => (attachments && attachments.length > 0 ? 'barrier' : 'ordered'),
  execute: async ({ text, reply_to, still_working, attachments, sticker_file_id }) => {
    const replyTo = reply_to != null && reply_to !== '' ? reply_to : undefined;
    if (replyTo !== undefined && !deps.messageExists(replyTo)) {
      return validationError(
        `No such reply_to message_id ${replyTo} in this chat — refusing to call Telegram with an unknown id. Send the message without reply_to, or use a valid id.`,
      );
    }

    const messageText = text ?? '';
    const hasText = messageText.trim().length > 0;
    const hasAttachments = (attachments?.length ?? 0) > 0;
    const stickerFileId = sticker_file_id !== undefined && sticker_file_id !== '' ? sticker_file_id : undefined;

    if (stickerFileId !== undefined) {
      if (hasAttachments)
        return validationError('Cannot combine `sticker_file_id` with `attachments`. Send the sticker/animation and file attachments in separate `send_message` calls.');

      const match = /^([^\s:]+):(0|[1-9]\d*)$/.exec(stickerFileId);
      const attachmentIndex = match ? Number.parseInt(match[2]!, 10) : Number.NaN;
      if (!match || !Number.isSafeInteger(attachmentIndex)) {
        return validationError(
          `Invalid sticker_file_id "${stickerFileId}". Expected "<messageId>:<index>" matching a sticker or animation file-id from this chat.`,
        );
      }

      const sourceMessageId = match[1]!;
      const attachment = deps.loadMessageAttachments(sourceMessageId)?.[attachmentIndex];
      if (!attachment) {
        return validationError(
          `No attachment found for sticker_file_id "${stickerFileId}" in this chat. Use a sticker or animation file-id that appeared in the chatlog.`,
        );
      }
      if (!isStickerOrAnimationAttachment(attachment)) {
        return validationError(
          `Attachment "${stickerFileId}" has type "${attachment.type}", not "sticker" or "animation". Only stickers and animations can be sent via sticker_file_id.`,
        );
      }
      if (attachment.type === 'sticker' && hasText) {
        return validationError(
          'Cannot combine `sticker_file_id` with `text` when sending a sticker; stickers do not support captions. Send the text in a separate `send_message` call.',
        );
      }

      const result = await deps.sendSticker({
        sourceMessageId,
        attachment,
      }, replyTo, hasText ? messageText : undefined);
      return {
        content: JSON.stringify({ ok: true, message_id: result.messageId }),
        requiresFollowUp: still_working ?? false,
      };
    }

    if (!hasText && !hasAttachments)
      return validationError('Provide non-empty `text`, `attachments`, or `sticker_file_id`.');

    const normalizedAttachments: SendMessageAttachment[] | undefined = attachments?.map(
      ({ file_name, ...rest }) => ({ ...rest, ...(file_name !== undefined ? { fileName: file_name } : {}) }),
    );
    const result = await deps.sendMessage(messageText, replyTo, normalizedAttachments);
    return {
      content: JSON.stringify({ ok: true, message_id: result.messageId }),
      requiresFollowUp: still_working ?? false,
    };
  },
});
