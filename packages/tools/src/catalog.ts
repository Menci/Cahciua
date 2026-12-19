import { DEFAULT_MAX_TOOL_TEXT_BYTES } from '@cahciua/agent';
import type { ToolDefinition } from '@cahciua/agent';
import type {
  CellExecutionLimits,
  CodemodeDialect,
  CodemodeNotificationEvent,
  UnobservedCellCompletion,
} from '@cahciua/codemode';
import type { CustomEmojiLookup } from '@cahciua/context';
import { parseFileRef } from '@cahciua/contracts';
import type {
  BanSpammerResult,
  ChatAttachment,
  ChatPlatform,
  ChatToolsConfig,
  CodemodeKvStore,
  EventStore,
  GeneratedImageStore,
  ImageGenControl,
  MediaBlobLookup,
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
import { encodeOutboundImage, inspectImageWithAlpha, prepareTelegramStickerWebp } from '@cahciua/media';
import type { Logger } from '@guiiai/logg';
import * as v from 'valibot';

import { createBashTool } from './bash';
import {
  createDeleteOwnMessageTool,
  createEditOwnMessageTool,
  createGetChatInfoTool,
  createGetUserProfileTool,
  createListChatMembersTool,
} from './chat-ops';
import { createCodemodeToolset } from './codemode-adapter';
import type { CodemodeToolset } from './codemode-adapter';
import { createGenerateImageTool } from './image-gen';
import {
  createDownloadFileTool,
  createReadImageTool,
  downloadByFileId,
  extractStaticImageBuffer,
  mimeTypeToExtension,
} from './media-tools';
import { createEditMemoryTool } from './memory';
import { createQueryChatDbTool } from './query-chat-db';
import { createWorkspaceFileReader } from './runtime-file';
import { createStickerPackTools } from './sticker-packs';
import { createWebFetchTool, createWebSearchTool } from './web';

export { DEFAULT_MAX_TOOL_TEXT_BYTES };

export interface SharedToolsDeps {
  readonly chatId: string;
  readonly platform: ChatPlatform;
  readonly eventStore: EventStore;
  readonly toolOutputStore: ToolOutputStore;
  readonly runtime: RuntimeConfig;
  readonly toolsConfig: ChatToolsConfig;
  readonly maxToolTextBytes: number;
  readonly blockedUserIds: ReadonlySet<string>;
  readonly lookupCustomEmoji: CustomEmojiLookup;
  readonly lookupMediaBlob: MediaBlobLookup;
  readonly downloadPreviewImage?: PreviewImageDownloader;
  readonly generatedImages?: GeneratedImageStore;
  readonly stickerPacks?: StickerPackControl;
  readonly imageGen?: ImageGenControl;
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

export interface ToolPartition {
  readonly direct: readonly ToolDefinition[];
  readonly nested: readonly ToolDefinition[];
}

export interface CodemodeToolsetOptions {
  readonly kvStore: CodemodeKvStore;
  readonly dialect?: CodemodeDialect;
  readonly limits?: CellExecutionLimits;
  readonly maxActiveCells?: number;
  readonly onNotify?: (event: CodemodeNotificationEvent) => Promise<void> | void;
  readonly onUnobservedCompletion?: (event: UnobservedCellCompletion) => Promise<void> | void;
}

export type PrimaryToolsetDeps = PrimaryToolsDeps & CodemodeToolsetOptions;
export type SubagentToolsetDeps = SubagentToolsDeps & CodemodeToolsetOptions;

const isStickerOrAnimation = (att: ChatAttachment): att is StickerOrAnimationAttachment =>
  att.type === 'sticker' || att.type === 'animation';

const ReadToolOutputSchema = v.object({
  output_id: v.pipe(v.number(), v.integer(), v.minValue(1), v.description('The `output_id` returned in a truncated tool result or `<task-completed>` event.')),
  offset_chars: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0), v.description('Character offset to start reading from (default 0).'))),
  limit_chars: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(32_000), v.description('Maximum characters to read (default 8000).'))),
});

const READ_TOOL_OUTPUT_HEADER_RESERVE_BYTES = 200;

const createReadToolOutputTool = (deps: SharedToolsDeps): ToolDefinition => ({
  name: 'read_tool_output',
  description: 'Read a paginated slice of a previously truncated tool output or completed background cell output.',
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

const SendMessageSchema = v.object({
  text: v.optional(v.pipe(v.string(), v.description('HTML-formatted message text or media caption.'))),
  reply_to: v.optional(v.pipe(v.string(), v.description('Message ID to reply to.'))),
  still_working: v.optional(v.pipe(v.boolean(), v.description('Set true if you have more foreground work to do after sending; false/omitted ends the turn.'))),
  attachments: v.optional(v.array(v.object({
    type: v.picklist(['document', 'photo', 'video', 'audio', 'voice', 'animation', 'video_note']),
    path: v.optional(v.pipe(v.string(), v.minLength(1), v.description('Workspace file path (mutually exclusive with `file_id`).'))),
    file_id: v.optional(v.pipe(v.string(), v.minLength(1), v.description('Context `file-id` such as `generated:<id>` (mutually exclusive with `path`).'))),
    file_name: v.optional(v.string()),
  }))),
  sticker: v.optional(v.pipe(
    v.string(),
    v.description('Sticker or animation to send: pack item (`sticker:<pack_id>:<index>`), in-chat sticker/animation (`<messageId>:<index>`), or any image `file-id` (e.g. `generated:<id>`) or workspace image path (ideal when making or editing a sticker image — auto-converted to a standalone 512px WebP sticker with transparency preserved).'),
  )),
});

const createSendMessageTool = (deps: PrimaryToolsDeps): ToolDefinition => {
  const readWorkspaceFile = createWorkspaceFileReader(deps.runtime);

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
        next_step: 'Either rewrite the message to address the feedback and call `send_message` again, or stay silent (or use `react`) if not worth sending.',
      }),
      turnControl: 'continue',
    };
  };

  const sendConvertedSticker = async (
    sourceBuffer: Buffer,
    replyTo: string | undefined,
    stillWorking: boolean | undefined,
  ) => {
    const prepared = await prepareTelegramStickerWebp(sourceBuffer);
    const sent = await deps.platform.sendSticker(
      deps.chatId,
      {
        kind: 'upload',
        buffer: prepared.data,
        width: prepared.width,
        height: prepared.height,
      },
      replyTo,
    );
    return {
      content: JSON.stringify({ ok: true, message_id: sent.messageId }),
      turnControl: (stillWorking ? 'continue' : 'yield') as 'continue' | 'yield',
    };
  };

  return {
    name: 'send_message',
    description: 'Send a message to the current chat, optionally with file/generated-image `attachments` or a `sticker` (pack item `sticker:<pack_id>:<index>`, in-chat sticker/animation `<messageId>:<index>`, or any image `file-id` / workspace image path auto-converted to a standalone WebP sticker).',
    schema: SendMessageSchema,
    meta: { concurrency: 'exclusive', recordEvent: false, truncateOutput: false },
    execute: async (input, ctx) => {
      const { text, reply_to, still_working, attachments, sticker } = input as v.InferOutput<typeof SendMessageSchema>;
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
      const stickerTarget = sticker !== undefined && sticker !== '' ? sticker : undefined;

      if (stickerTarget !== undefined) {
        if (hasAttachments)
          return { content: JSON.stringify({ error: 'Cannot combine `sticker` with `attachments`.' }), turnControl: 'continue' };
        const ref = parseFileRef(stickerTarget);
        if (ref?.kind === 'sticker_pack_item') {
          if (hasText)
            return { content: JSON.stringify({ error: 'Stickers do not support captions; send text separately.' }), turnControl: 'continue' };

          const resolved = await deps.stickerPacks.resolvePackSticker(ref.packId, ref.index, ctx.signal);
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
        if (ref?.kind === 'sticker_pack_sheet') {
          return {
            content: JSON.stringify({
              error: `"${stickerTarget}" is a sticker pack contact sheet, not an individual sticker. Pick a specific item like "sticker:${ref.packId}:1".`,
            }),
            turnControl: 'continue',
          };
        }
        if (ref?.kind === 'attachment') {
          const att = deps.eventStore.loadMessageAttachments(ref.messageId)?.[ref.index];
          if (!att)
            return { content: JSON.stringify({ error: `No attachment found for sticker "${stickerTarget}".` }), turnControl: 'continue' };
          if (isStickerOrAnimation(att)) {
            if (att.type === 'sticker' && hasText)
              return { content: JSON.stringify({ error: 'Stickers do not support captions; send text separately.' }), turnControl: 'continue' };

            if (hasText) {
              const blocked = await checkSendGuard({
                text: messageText,
                ...(replyTo !== undefined ? { replyToMessageId: replyTo } : {}),
                animation: { sourceMessageId: ref.messageId },
                ...(still_working !== undefined ? { stillWorking: still_working } : {}),
              }, ctx.signal);
              if (blocked) return blocked;
            }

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

          if (hasText)
            return { content: JSON.stringify({ error: 'Stickers do not support captions; send text separately.' }), turnControl: 'continue' };
          const downloaded = await downloadByFileId(deps, stickerTarget, ctx.signal);
          const staticBuf = await extractStaticImageBuffer(downloaded, ctx.signal);
          return await sendConvertedSticker(staticBuf, replyTo, still_working);
        }

        if (hasText)
          return { content: JSON.stringify({ error: 'Stickers do not support captions; send text separately.' }), turnControl: 'continue' };

        const sourceBuffer = ref !== null
          ? await extractStaticImageBuffer(await downloadByFileId(deps, stickerTarget, ctx.signal), ctx.signal)
          : await readWorkspaceFile(stickerTarget, ctx.signal);
        return await sendConvertedSticker(sourceBuffer, replyTo, still_working);
      }

      if (!hasText && !hasAttachments)
        return { content: JSON.stringify({ error: 'Provide non-empty `text`, `attachments`, or `sticker`.' }), turnControl: 'continue' };

      let normalized: SendMessageAttachment[] | undefined;
      if (attachments && attachments.length > 0) {
        normalized = [];
        for (const att of attachments) {
          const hasPath = att.path !== undefined;
          const hasFileId = att.file_id !== undefined;
          if (hasPath === hasFileId) {
            return {
              content: JSON.stringify({ error: 'Each attachment must provide exactly one of `path` or `file_id`.' }),
              turnControl: 'continue',
            };
          }
          if (hasPath) {
            normalized.push({
              type: att.type,
              path: att.path!,
              ...(att.file_name !== undefined ? { fileName: att.file_name } : {}),
            });
            continue;
          }

          const downloaded = await downloadByFileId(deps, att.file_id!, ctx.signal);
          let buffer = downloaded.buffer;
          let mimeType = downloaded.mimeType;
          if (att.type === 'photo') {
            const staticBuf = await extractStaticImageBuffer(downloaded, ctx.signal);
            const inspected = await inspectImageWithAlpha(staticBuf, mimeType);
            const encoded = await encodeOutboundImage(staticBuf, inspected.mimeType, undefined, {
              passthroughFormats: ['png', 'jpeg'],
              fallbackFormat: 'png',
            });
            buffer = encoded ? encoded.data : staticBuf;
            mimeType = encoded ? encoded.mimeType : inspected.mimeType;
          }
          const defaultFileName = downloaded.fileName ?? `file.${mimeTypeToExtension(mimeType)}`;
          const fileName = att.file_name ?? (
            att.type === 'photo' && mimeType === 'image/png' && !/\.(png|jpe?g)$/i.test(defaultFileName)
              ? `${defaultFileName.replace(/\.[^.]+$/, '')}.png`
              : defaultFileName
          );
          normalized.push({
            type: att.type,
            buffer,
            fileName,
          });
        }
      }

      if (hasText) {
        const blocked = await checkSendGuard({
          text: messageText,
          ...(replyTo !== undefined ? { replyToMessageId: replyTo } : {}),
          ...(normalized ? { attachments: normalized } : {}),
          ...(still_working !== undefined ? { stillWorking: still_working } : {}),
        }, ctx.signal);
        if (blocked) return blocked;
      }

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
      description: 'Terminate an active subagent and its running code cells.',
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
  map.set('bash', createBashTool({ runtime: deps.runtime }));
  if (deps.toolsConfig.webSearch)
    map.set('web_search', createWebSearchTool(deps.toolsConfig.webSearch));
  if (deps.toolsConfig.webFetch)
    map.set('web_fetch', createWebFetchTool(deps.toolsConfig.webFetch));
  map.set('download_file', createDownloadFileTool(deps));
  map.set('read_image', createReadImageTool(deps));
  if (deps.imageGen && deps.imageGen.models.length > 0 && deps.generatedImages) {
    map.set('generate_image', createGenerateImageTool({
      ...deps,
      generatedImages: deps.generatedImages,
      imageGen: deps.imageGen,
    }));
  }
  map.set('query_chat_db', createQueryChatDbTool(deps));
  if (deps.platform.listChatMembers)
    map.set('list_chat_members', createListChatMembersTool(deps));
  if (deps.platform.getUserProfile)
    map.set('get_user_profile', createGetUserProfileTool(deps));
  if (deps.platform.getChatInfo)
    map.set('get_chat_info', createGetChatInfoTool(deps));
  map.set('read_tool_output', createReadToolOutputTool(deps));
  return map;
};

export const createPrimaryToolPartition = (deps: PrimaryToolsDeps): ToolPartition => {
  const direct: ToolDefinition[] = [
    createSendMessageTool(deps),
    createReactTool(deps),
  ];
  if (deps.toolsConfig.banSpammer)
    direct.push(createBanSpammerTool(deps));

  const nested: ToolDefinition[] = [
    createEditMemoryTool(deps),
    ...createStickerPackTools(deps.stickerPacks),
    ...buildSharedToolMap(deps).values(),
  ];
  if (deps.platform.editOwnMessage)
    nested.push(createEditOwnMessageTool(deps));
  if (deps.platform.deleteOwnMessage)
    nested.push(createDeleteOwnMessageTool(deps));
  if (deps.subagents)
    nested.push(...createSubagentControlTools(deps.subagents));

  return { direct, nested };
};

export const createPrimaryToolset = (deps: PrimaryToolsetDeps): CodemodeToolset => {
  const { direct, nested } = createPrimaryToolPartition(deps);
  return createCodemodeToolset({
    directTools: direct,
    nestedTools: nested,
    kvStore: deps.kvStore,
    toolOutputStore: deps.toolOutputStore,
    logger: deps.logger,
    ...(deps.dialect ? { dialect: deps.dialect } : {}),
    ...(deps.limits ? { limits: deps.limits } : {}),
    ...(deps.maxActiveCells !== undefined ? { maxActiveCells: deps.maxActiveCells } : {}),
    ...(deps.onNotify ? { onNotify: deps.onNotify } : {}),
    ...(deps.onUnobservedCompletion ? { onUnobservedCompletion: deps.onUnobservedCompletion } : {}),
  });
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

export const createSubagentToolPartition = (deps: SubagentToolsDeps): ToolPartition => {
  const sharedMap = buildSharedToolMap(deps);
  const allowed = new Set<SubagentInternalToolName>([...deps.allowedInternalTools, 'read_tool_output']);
  const nested: ToolDefinition[] = [];
  for (const [name, tool] of sharedMap) {
    if (allowed.has(name)) nested.push(tool);
  }

  const direct: ToolDefinition[] = [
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
  ];

  return { direct, nested };
};

export const createSubagentToolset = (deps: SubagentToolsetDeps): CodemodeToolset => {
  const { direct, nested } = createSubagentToolPartition(deps);
  return createCodemodeToolset({
    directTools: direct,
    nestedTools: nested,
    kvStore: deps.kvStore,
    toolOutputStore: deps.toolOutputStore,
    logger: deps.logger,
    ...(deps.dialect ? { dialect: deps.dialect } : {}),
    ...(deps.limits ? { limits: deps.limits } : {}),
    ...(deps.maxActiveCells !== undefined ? { maxActiveCells: deps.maxActiveCells } : {}),
    ...(deps.onNotify ? { onNotify: deps.onNotify } : {}),
    ...(deps.onUnobservedCompletion ? { onUnobservedCompletion: deps.onUnobservedCompletion } : {}),
  });
};
