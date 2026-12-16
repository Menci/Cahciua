import { DEFAULT_MAX_TOOL_TEXT_BYTES } from '@cahciua/agent';
import type { BackgroundTaskScope, ToolDefinition } from '@cahciua/agent';
import { renderOldMessages } from '@cahciua/context';
import type { CustomEmojiLookup } from '@cahciua/context';
import { parseFileRef } from '@cahciua/contracts';
import type {
  BanSpammerResult,
  ChatAttachment,
  ChatPlatform,
  ChatToolsConfig,
  EventStore,
  MemoryLimits,
  MemoryStore,
  OutgoingSendDraft,
  PreviewImageDownloader,
  RuntimeConfig,
  SendMessageAttachment,
  SendMessageGuard,
  StickerOrAnimationAttachment,
  StickerPackControl,
  SubagentControl,
  SubagentInternalToolName,
  ToolOutputStore,
} from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';
import * as v from 'valibot';

import { createBashTool } from './bash';
import { createDownloadFileTool, createReadImageTool } from './media-tools';
import { createEditMemoryTool } from './memory';
import { createStickerPackTools } from './sticker-packs';
import { createWebFetchTool, createWebSearchTool } from './web';

export { DEFAULT_MAX_TOOL_TEXT_BYTES };

export interface SharedToolsDeps {
  readonly chatId: string;
  readonly platform: ChatPlatform;
  readonly eventStore: EventStore;
  readonly toolOutputStore: ToolOutputStore;
  readonly taskScope: BackgroundTaskScope;
  readonly runtime: RuntimeConfig;
  readonly toolsConfig: ChatToolsConfig;
  readonly maxToolTextBytes: number;
  readonly blockedUserIds: ReadonlySet<string>;
  readonly lookupCustomEmoji: CustomEmojiLookup;
  readonly contactNames?: ReadonlyMap<string, string>;
  readonly downloadPreviewImage?: PreviewImageDownloader;
  readonly logger: Logger;
}

export interface PrimaryToolsDeps extends SharedToolsDeps {
  readonly memories: MemoryStore;
  readonly memoryLimits?: MemoryLimits;
  readonly stickerPacks: StickerPackControl;
  readonly subagents?: SubagentControl;
  readonly sendGuard?: SendMessageGuard;
}

export interface SubagentToolsDeps extends SharedToolsDeps {
  /** Allowed internal tools; `read_tool_output` is always included unconditionally so truncated outputs remain readable. */
  readonly allowedInternalTools: readonly SubagentInternalToolName[];
  messageMain: (input: { type: 'update' | 'question'; message: string }) => { ok: true } | { error: string };
  finalizeSubagent: (input: { message: string; result?: string }) => { ok: true; status: 'finalized' } | { error: string };
}

const isStickerOrAnimation = (att: ChatAttachment): att is StickerOrAnimationAttachment =>
  att.type === 'sticker' || att.type === 'animation';

const ManageTaskSchema = v.object({
  action: v.pipe(v.picklist(['list', 'output', 'kill']), v.description('Operation to perform on background tasks.')),
  task_id: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.description('Task ID (required for `output` and `kill`).'))),
  offset_chars: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0), v.description('Character offset for `output` inspection.'))),
  limit_chars: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(32_000), v.description('Maximum characters to return for `output`.'))),
});

const createManageTaskTool = (deps: SharedToolsDeps): ToolDefinition => ({
  name: 'manage_task',
  description: 'List, inspect live output of, or kill background tasks in the current scope.',
  schema: ManageTaskSchema,
  meta: { concurrency: 'parallel', recordEvent: true, truncateOutput: true },
  execute: input => {
    const { action, task_id, offset_chars, limit_chars } = input as v.InferOutput<typeof ManageTaskSchema>;
    if (action === 'list')
      return { content: JSON.stringify({ tasks: deps.taskScope.list() }) };
    if (task_id === undefined)
      return { content: JSON.stringify({ error: `\`task_id\` is required for action="${action}".` }) };
    if (action === 'kill')
      return { content: JSON.stringify(deps.taskScope.kill(task_id)) };
    return { content: JSON.stringify(deps.taskScope.peekLiveOutput(task_id, offset_chars, limit_chars)) };
  },
});

const ReadToolOutputSchema = v.object({
  output_id: v.pipe(v.number(), v.integer(), v.minValue(1), v.description('The `output_id` returned in a truncated tool result or `<task-completed>` event.')),
  offset_chars: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0), v.description('Character offset to start reading from (default 0).'))),
  limit_chars: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(32_000), v.description('Maximum characters to read (default 8000).'))),
});

const READ_TOOL_OUTPUT_HEADER_RESERVE_BYTES = 200;

const createReadToolOutputTool = (deps: SharedToolsDeps): ToolDefinition => ({
  name: 'read_tool_output',
  description: 'Read a paginated slice of a previously truncated tool output or completed background task output.',
  schema: ReadToolOutputSchema,
  meta: { concurrency: 'parallel', recordEvent: true, truncateOutput: false },
  execute: input => {
    const { output_id, offset_chars, limit_chars } = input as v.InferOutput<typeof ReadToolOutputSchema>;
    // Return raw unescaped content with a compact header so JSON escaping cannot inflate slices past maxToolTextBytes.
    const contentByteBudget = Math.max(256, deps.maxToolTextBytes - READ_TOOL_OUTPUT_HEADER_RESERVE_BYTES);
    const slice = deps.toolOutputStore.readSlice(
      output_id,
      offset_chars ?? 0,
      limit_chars ?? 8_000,
      contentByteBudget,
    );
    if (!slice)
      return { content: JSON.stringify({ error: `Tool output #${output_id} not found in this chat.` }) };
    const header = `[output_id=${slice.id} tool=${slice.toolName} chars=${slice.offset}..${slice.nextOffset}/${slice.totalChars} total_bytes=${slice.byteLength} has_more=${slice.hasMore}]`;
    return { content: `${header}\n${slice.content}` };
  },
});

const ReadOldMessagesSchema = v.object({
  message_ids: v.optional(v.pipe(v.array(v.string()), v.minLength(1), v.maxLength(50), v.description('Specific message IDs to retrieve.'))),
  before_message_id: v.optional(v.pipe(v.string(), v.minLength(1), v.description('Load messages strictly older than this message ID.'))),
  limit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(50), v.description('Maximum number of historical messages to return (default 20).'))),
});

const createReadOldMessagesTool = (deps: SharedToolsDeps): ToolDefinition => ({
  name: 'read_old_messages',
  description: 'Read archived messages from earlier in this chat history by message IDs or before a message ID.',
  schema: ReadOldMessagesSchema,
  meta: { concurrency: 'parallel', recordEvent: true, truncateOutput: true },
  execute: input => {
    const { message_ids, before_message_id, limit } = input as v.InferOutput<typeof ReadOldMessagesSchema>;
    let targetEvents;
    if (message_ids && message_ids.length > 0) {
      targetEvents = deps.eventStore.loadEventsByMessageIds(message_ids);
    } else {
      const all = deps.eventStore.loadEventsFromId(0);
      const maxMessages = limit ?? 20;
      let cutoffIdx = all.length;
      if (before_message_id) {
        const idx = all.findIndex(e => e.event.payload.type === 'message' && e.event.payload.messageId === before_message_id);
        if (idx === -1)
          return { content: JSON.stringify({ error: `Message "${before_message_id}" not found in history.` }) };
        cutoffIdx = idx;
      }
      const messageIds: string[] = [];
      for (let i = cutoffIdx - 1; i >= 0 && messageIds.length < maxMessages; i--) {
        const payload = all[i]!.event.payload;
        if (payload.type === 'message') messageIds.push(payload.messageId);
      }
      targetEvents = messageIds.length > 0
        ? deps.eventStore.loadEventsByMessageIds(messageIds.reverse())
        : [];
    }

    if (targetEvents.length === 0)
      return { content: 'No matching archived messages found.' };

    const parts = renderOldMessages(targetEvents, {
      chatId: deps.chatId,
      botUserId: deps.platform.botUserId,
      blockedUserIds: deps.blockedUserIds,
      lookupCustomEmoji: deps.lookupCustomEmoji,
      contactNames: deps.contactNames,
      lookupMessageSnapshot: (msgId, beforeEventId) => deps.eventStore.loadMessageSnapshot(msgId, beforeEventId),
      lookupMessageLinkPreviews: (msgId, beforeEventId) => deps.eventStore.loadMessageLinkPreviews(msgId, beforeEventId),
    });
    return { content: parts.length > 0 ? parts : 'No matching archived messages found.' };
  },
});

const SendMessageSchema = v.object({
  text: v.optional(v.pipe(v.string(), v.description('HTML-formatted message text or media caption.'))),
  reply_to: v.optional(v.pipe(v.string(), v.description('Message ID to reply to.'))),
  still_working: v.optional(v.pipe(v.boolean(), v.description('Set true if you have more foreground work to do after sending; false/omitted ends the turn.'))),
  attachments: v.optional(v.array(v.object({
    type: v.picklist(['document', 'photo', 'video', 'audio', 'voice', 'animation', 'video_note']),
    path: v.pipe(v.string(), v.minLength(1)),
    file_name: v.optional(v.string()),
  }))),
  sticker_file_id: v.optional(v.pipe(
    v.string(),
    v.description('In-context sticker/animation `file-id` (`<messageId>:<index>`) or sticker pack item (`sticker:<pack_id>:<index>` where `<index>` is the 1-based `#index` from `view_sticker_pack`).'),
  )),
});

const createSendMessageTool = (deps: PrimaryToolsDeps): ToolDefinition => {
  const checkSendGuard = async (
    draft: OutgoingSendDraft,
    signal?: AbortSignal,
  ): Promise<{ content: string; turnControl: 'continue' } | null> => {
    if (!deps.sendGuard) return null;
    const verdict = await deps.sendGuard.review(draft, signal);
    if (verdict.allow) return null;
    return {
      content: JSON.stringify({
        ok: false,
        blocked_by_guard: true,
        error: verdict.reason,
        ...(verdict.suggestion ? { suggestion: verdict.suggestion } : {}),
      }),
      turnControl: 'continue',
    };
  };

  return {
    name: 'send_message',
    description: 'Send a message to the current chat, optionally with file attachments or a sticker/animation via `sticker_file_id` (`<messageId>:<index>` or `sticker:<pack_id>:<index>`).',
    schema: SendMessageSchema,
    meta: { concurrency: 'exclusive', recordEvent: false, truncateOutput: false },
    execute: async (input, ctx) => {
      const { text, reply_to, still_working, attachments, sticker_file_id } = input as v.InferOutput<typeof SendMessageSchema>;
      const replyTo = reply_to !== undefined && reply_to !== '' ? reply_to : undefined;
      if (replyTo !== undefined && !deps.eventStore.messageExists(replyTo)) {
        return {
          content: JSON.stringify({ error: `Unknown reply_to message_id "${replyTo}" in this chat.` }),
          turnControl: 'continue',
        };
      }

      const messageText = text ?? '';
      const hasText = messageText.trim().length > 0;
      const hasAttachments = (attachments?.length ?? 0) > 0;
      const stickerFileId = sticker_file_id !== undefined && sticker_file_id !== '' ? sticker_file_id : undefined;

      if (stickerFileId !== undefined) {
        if (hasAttachments)
          return { content: JSON.stringify({ error: 'Cannot combine `sticker_file_id` with `attachments`.' }), turnControl: 'continue' };
        const ref = parseFileRef(stickerFileId);
        if (ref?.kind === 'sticker_pack_item') {
          if (hasText)
            return { content: JSON.stringify({ error: 'Stickers do not support captions; send text separately.' }), turnControl: 'continue' };

          const resolved = await deps.stickerPacks.resolvePackSticker(ref.packId, ref.index, ctx.signal);
          const blocked = await checkSendGuard({
            ...(replyTo !== undefined ? { replyToMessageId: replyTo } : {}),
            sticker: {
              kind: 'pack',
              packId: resolved.packId,
              title: resolved.title,
              index: ref.index,
              ...(resolved.sticker.emoji ? { emoji: resolved.sticker.emoji } : {}),
            },
            ...(still_working !== undefined ? { stillWorking: still_working } : {}),
          }, ctx.signal);
          if (blocked) return blocked;

          const sent = await deps.platform.sendSticker(
            deps.chatId,
            { kind: 'pack', ...resolved },
            replyTo,
          );
          deps.stickerPacks.recordPackUsed(resolved.packId);
          return {
            content: JSON.stringify({ ok: true, message_id: sent.messageId }),
            turnControl: still_working ? 'continue' : 'yield',
          };
        }
        if (ref?.kind !== 'attachment')
          return { content: JSON.stringify({ error: `Invalid sticker_file_id "${stickerFileId}". Expected "<messageId>:<index>" or "sticker:<pack_id>:<index>".` }), turnControl: 'continue' };
        const att = deps.eventStore.loadMessageAttachments(ref.messageId)?.[ref.index];
        if (!att)
          return { content: JSON.stringify({ error: `No attachment found for sticker_file_id "${stickerFileId}".` }), turnControl: 'continue' };
        if (!isStickerOrAnimation(att))
          return { content: JSON.stringify({ error: `Attachment "${stickerFileId}" has type "${att.type}", not "sticker" or "animation".` }), turnControl: 'continue' };
        if (att.type === 'sticker' && hasText)
          return { content: JSON.stringify({ error: 'Stickers do not support captions; send text separately.' }), turnControl: 'continue' };

        const blocked = await checkSendGuard({
          ...(hasText ? { text: messageText } : {}),
          ...(replyTo !== undefined ? { replyToMessageId: replyTo } : {}),
          sticker: {
            kind: 'message',
            sourceMessageId: ref.messageId,
            attachmentType: att.type,
            ...(att.stickerSetName ? { pack: att.stickerSetName } : {}),
            ...(att.stickerSetShortName ? { packId: att.stickerSetShortName } : {}),
            ...(att.emoji ? { emoji: att.emoji } : {}),
          },
          ...(still_working !== undefined ? { stillWorking: still_working } : {}),
        }, ctx.signal);
        if (blocked) return blocked;

        const sent = await deps.platform.sendSticker(
          deps.chatId,
          { kind: 'message', sourceMessageId: ref.messageId, attachment: att },
          replyTo,
          hasText ? messageText : undefined,
        );
        if (att.type === 'sticker' && att.stickerSetShortName)
          deps.stickerPacks.recordPackUsed(att.stickerSetShortName);
        return {
          content: JSON.stringify({ ok: true, message_id: sent.messageId }),
          turnControl: still_working ? 'continue' : 'yield',
        };
      }

      if (!hasText && !hasAttachments)
        return { content: JSON.stringify({ error: 'Provide non-empty `text`, `attachments`, or `sticker_file_id`.' }), turnControl: 'continue' };

      const normalized: SendMessageAttachment[] | undefined = attachments?.map(
        ({ file_name, ...rest }) => ({ ...rest, ...(file_name !== undefined ? { fileName: file_name } : {}) }),
      );
      const blocked = await checkSendGuard({
        ...(hasText ? { text: messageText } : {}),
        ...(replyTo !== undefined ? { replyToMessageId: replyTo } : {}),
        ...(normalized ? { attachments: normalized } : {}),
        ...(still_working !== undefined ? { stillWorking: still_working } : {}),
      }, ctx.signal);
      if (blocked) return blocked;

      const sent = await deps.platform.sendMessage(deps.chatId, messageText, replyTo, normalized);
      return {
        content: JSON.stringify({ ok: true, message_id: sent.messageId }),
        turnControl: still_working ? 'continue' : 'yield',
      };
    },
  };
};

const ReactSchema = v.object({
  message_id: v.pipe(v.string(), v.minLength(1), v.description('Target message ID.')),
  emoji: v.optional(v.pipe(v.string(), v.description('Unicode emoji reaction to set, or omit/empty to remove reaction.'))),
  still_working: v.optional(v.pipe(v.boolean(), v.description('Set true if continuing foreground work after reacting; false/omitted ends the turn.'))),
});

const createReactTool = (deps: PrimaryToolsDeps): ToolDefinition => ({
  name: 'react',
  description: 'Attach or remove an emoji reaction on a message.',
  schema: ReactSchema,
  meta: { concurrency: 'parallel', recordEvent: true, truncateOutput: false },
  execute: async input => {
    const { message_id, emoji, still_working } = input as v.InferOutput<typeof ReactSchema>;
    if (!deps.eventStore.messageExists(message_id))
      return { content: JSON.stringify({ error: `Unknown message_id "${message_id}" in this chat.` }), turnControl: 'continue' };
    const normalizedEmoji = emoji && emoji.trim().length > 0 ? emoji.trim() : undefined;
    await deps.platform.setMessageReaction(deps.chatId, message_id, normalizedEmoji);
    return {
      content: JSON.stringify({ ok: true, message_id, emoji: normalizedEmoji ?? null }),
      turnControl: still_working ? 'continue' : 'yield',
    };
  },
});

/**
 * Moderation output becomes public the moment the model writes it, and the
 * material behind it is attacker-controlled: a display name or message body can
 * itself be the advertisement. Repeat this constraint on every error path,
 * because a failed attempt is when the model is tempted to describe what it saw.
 */
const CONFIDENTIALITY_NOTICE = 'Do not repeat the spam message text, the sender display name or username, profile text, or any detail about the content, links, or moderation reasoning. When reporting an error for human administrators, state only the operational failure (and the provided numeric UID link if available) so they can inspect safely.';

/**
 * A target who already left (`unresolved`) or messages that were already gone
 * (`unavailableMessageIds`) are expected outcomes, not operational failures.
 * Only conditions that leave actionable work blocked require human attention.
 */
const hasOperationalProblem = (
  result: Exclude<BanSpammerResult, { status: 'rejected' }>,
): boolean =>
  (result.ban.status !== 'banned' && result.ban.status !== 'unresolved')
  || result.deletion.notDeletableMessageIds.length > 0
  || result.deletion.failedMessageIds.length > 0;

const BanSpammerSchema = v.object({
  message_id: v.pipe(
    v.string(),
    v.regex(/^[1-9][0-9]{0,9}$/),
    v.description('An actual spam message ID in the current chat. Its verified author is the target.'),
  ),
  reason: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(1000),
    v.description('Explain how the account and message meet the group moderation criteria. This reason stays in the private audit record.'),
  ),
});

const createBanSpammerTool = (deps: PrimaryToolsDeps): ToolDefinition => ({
  name: 'ban_spammer',
  description: 'Permanently ban the verified author of a spam message in this chat and delete known messages that Telegram permits within the 48-hour bot window. Apply the group spam moderation policy. Eligible targets have fewer than 10 observed messages. Summoned inline bots and their summoners remain eligible, including accounts outside the group; owners and administrators are protected. Stay silent when moderation succeeds or when the target or its messages were already gone; send a brief anonymous error notice only if an unexpected operational failure requires human administrator attention.',
  schema: BanSpammerSchema,
  meta: { concurrency: 'exclusive', recordEvent: true, truncateOutput: false },
  execute: async (input, ctx) => {
    const { message_id, reason } = input as v.InferOutput<typeof BanSpammerSchema>;
    if (reason.trim().length === 0) throw new Error('A moderation reason is required');

    let result: BanSpammerResult;
    try {
      result = await deps.platform.banSpammer(deps.chatId, message_id);
    } catch (error) {
      if (ctx.signal?.aborted) throw error;
      throw new Error(
        `The moderation request failed with an unexpected error before completion. Report briefly that spam moderation failed so human administrators can inspect. ${CONFIDENTIALITY_NOTICE}`,
        { cause: error },
      );
    }

    if (result.status === 'rejected') {
      return {
        content: JSON.stringify({
          ...result,
          confidentiality: CONFIDENTIALITY_NOTICE,
          next_action: 'Moderation was rejected and nothing was changed. If a genuine spam incident could not be handled automatically (for example, message_limit on a flood), send a brief error notice for human administrators without naming or quoting the account; if no human intervention is needed, stay silent and finish your turn without calling any more tools.',
        }),
      };
    }

    if (!hasOperationalProblem(result)) {
      return {
        content: JSON.stringify({
          ...result,
          next_action: 'Moderation settled with no error (including any target already absent from the group or messages already deleted). Do not send any message about this account or its removal; stay silent and finish your turn without calling any more tools once no other task remains.',
        }),
      };
    }

    const accountLink = `<a href="tg://user?id=${result.userId}">spam account</a>`;
    return {
      content: JSON.stringify({
        ...result,
        account_link: accountLink,
        confidentiality: CONFIDENTIALITY_NOTICE,
        next_action: 'Moderation hit an operational problem requiring human administrator attention (missing bot permissions, protected target, failed message deletions, or messages older than the 48-hour bot deletion window). Send a brief factual error notice via send_message using account_link for audit, and strictly follow confidentiality.',
      }),
    };
  },
});

const createSubagentControlTools = (subagents: SubagentControl): ToolDefinition[] => {
  const presetDesc = subagents.presets.length > 0
    ? `Available presets: ${subagents.presets.map(p => (p.description ? `${p.name} (${p.description})` : p.name)).join(', ')}.`
    : 'Optional preset name.';

  const StartSubagentSchema = v.object({
    task: v.pipe(v.string(), v.minLength(1), v.description('Clear task assignment for the subagent.')),
    context: v.optional(v.pipe(v.string(), v.description('Relevant background context (subagents do not automatically see group chat history).'))),
    expected_output: v.optional(v.pipe(v.string(), v.description('Expected deliverable or format.'))),
    preset: v.optional(v.pipe(v.string(), v.minLength(1), v.description(presetDesc))),
  });

  const MessageSubagentSchema = v.object({
    subagent_id: v.pipe(v.string(), v.minLength(1), v.description('Target subagent ID (e.g. `sa-1`).')),
    type: v.picklist(['instruction', 'status_request']),
    message: v.optional(v.pipe(v.string(), v.description('Instruction text (required for `instruction`, optional for `status_request`).'))),
  });

  const ListSubagentsSchema = v.object({});

  const KillSubagentSchema = v.object({
    subagent_id: v.pipe(v.string(), v.minLength(1), v.description('Target subagent ID to terminate.')),
  });

  return [
    {
      name: 'start_subagent',
      description: 'Spawn an isolated background worker subagent for longer or focused tasks.',
      schema: StartSubagentSchema,
      meta: { concurrency: 'exclusive', recordEvent: true, truncateOutput: false },
      execute: async input => {
        const { task, context, expected_output, preset } = input as v.InferOutput<typeof StartSubagentSchema>;
        const res = await subagents.start({
          task,
          ...(context ? { context } : {}),
          ...(expected_output ? { expectedOutput: expected_output } : {}),
          ...(preset ? { preset } : {}),
        });
        return { content: JSON.stringify(res) };
      },
    },
    {
      name: 'message_subagent',
      description: 'Send a follow-up instruction or status request to an active subagent.',
      schema: MessageSubagentSchema,
      meta: { concurrency: 'exclusive', recordEvent: true, truncateOutput: false },
      execute: async input => {
        const { subagent_id, type, message } = input as v.InferOutput<typeof MessageSubagentSchema>;
        if (type === 'instruction') {
          if (!message || message.trim().length === 0)
            return { content: JSON.stringify({ error: '`message` is required when type="instruction".' }) };
          const res = await subagents.message({ subagentId: subagent_id, type: 'instruction', message });
          return { content: JSON.stringify(res) };
        }
        const res = await subagents.message({
          subagentId: subagent_id,
          type: 'status_request',
          ...(message ? { message } : {}),
        });
        return { content: JSON.stringify(res) };
      },
    },
    {
      name: 'list_subagents',
      description: 'List active and recent subagents for this chat.',
      schema: ListSubagentsSchema,
      meta: { concurrency: 'parallel', recordEvent: true, truncateOutput: false },
      execute: () => ({ content: JSON.stringify({ subagents: subagents.list() }) }),
    },
    {
      name: 'kill_subagent',
      description: 'Terminate an active subagent and its background tasks.',
      schema: KillSubagentSchema,
      meta: { concurrency: 'exclusive', recordEvent: true, truncateOutput: false },
      execute: async input => {
        const { subagent_id } = input as v.InferOutput<typeof KillSubagentSchema>;
        return { content: JSON.stringify(await subagents.kill(subagent_id)) };
      },
    },
  ];
};

const buildSharedToolMap = (deps: SharedToolsDeps): Map<SubagentInternalToolName, ToolDefinition> => {
  const map = new Map<SubagentInternalToolName, ToolDefinition>();
  map.set('bash', createBashTool(deps));
  map.set('manage_task', createManageTaskTool(deps));
  if (deps.toolsConfig.webSearch)
    map.set('web_search', createWebSearchTool(deps.toolsConfig.webSearch));
  if (deps.toolsConfig.webFetch)
    map.set('web_fetch', createWebFetchTool(deps.toolsConfig.webFetch));
  map.set('download_file', createDownloadFileTool(deps));
  map.set('read_image', createReadImageTool(deps));
  map.set('read_old_messages', createReadOldMessagesTool(deps));
  map.set('read_tool_output', createReadToolOutputTool(deps));
  return map;
};

export const createPrimaryTools = (deps: PrimaryToolsDeps): ToolDefinition[] => {
  const tools: ToolDefinition[] = [
    createSendMessageTool(deps),
    createReactTool(deps),
    createEditMemoryTool(deps),
    ...createStickerPackTools(deps.stickerPacks),
  ];
  if (deps.toolsConfig.banSpammer)
    tools.push(createBanSpammerTool(deps));

  tools.push(...buildSharedToolMap(deps).values());

  if (deps.subagents)
    tools.push(...createSubagentControlTools(deps.subagents));

  return tools;
};

const MessageMainSchema = v.object({
  type: v.picklist(['update', 'question']),
  message: v.pipe(v.string(), v.minLength(1), v.description('Concise update or question for main.')),
  still_working: v.optional(v.pipe(v.boolean(), v.description('Set true to keep executing immediately after sending an update; false/omitted pauses to wait for main.'))),
});

const FinalizeSubagentSchema = v.object({
  message: v.pipe(v.string(), v.minLength(1), v.description('Concise summary of the outcome for main.')),
  result: v.optional(v.pipe(v.string(), v.description('Optional detailed deliverable.'))),
});

export const createSubagentTools = (deps: SubagentToolsDeps): ToolDefinition[] => {
  const sharedMap = buildSharedToolMap(deps);
  const allowed = new Set<SubagentInternalToolName>([...deps.allowedInternalTools, 'read_tool_output']);
  const tools: ToolDefinition[] = [];
  for (const [name, tool] of sharedMap) {
    if (allowed.has(name)) tools.push(tool);
  }

  tools.push(
    {
      name: 'message_main',
      description: 'Send a progress update or blocking question to the coordinator agent (`main`).',
      schema: MessageMainSchema,
      meta: { concurrency: 'exclusive', recordEvent: true, truncateOutput: false },
      execute: input => {
        const { type, message, still_working } = input as v.InferOutput<typeof MessageMainSchema>;
        const res = deps.messageMain({ type, message });
        return {
          content: JSON.stringify(res),
          turnControl: 'ok' in res && !still_working ? 'yield' : 'continue',
        };
      },
    },
    {
      name: 'finalize_subagent',
      description: 'Submit the final result to `main` and conclude this subagent session.',
      schema: FinalizeSubagentSchema,
      meta: { concurrency: 'exclusive', recordEvent: true, truncateOutput: false },
      execute: input => {
        const { message, result } = input as v.InferOutput<typeof FinalizeSubagentSchema>;
        const res = deps.finalizeSubagent({ message, ...(result !== undefined ? { result } : {}) });
        return {
          content: JSON.stringify(res),
          turnControl: 'ok' in res ? 'terminate' : 'continue',
        };
      },
    },
  );

  return tools;
};
