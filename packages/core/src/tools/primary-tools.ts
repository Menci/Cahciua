import type {
  BanSpammerResult,
  ChatAttachment,
  ChatLinkPreview,
  SendMessageAttachment,
  SendStickerTarget,
} from '@cahciua/contracts';
import type { ToolOutputStore } from '@cahciua/db';
import type { Logger } from '@guiiai/logg';

import { createAttachmentDownloader } from './attachment-downloader';
import { createBanSpammerTool } from './ban-spammer';
import { createBashTool } from './bash';
import type { BashToolDeps } from './bash';
import { createDownloadFileTool } from './download-file';
import { createManageTaskTool } from './manage-task';
import type { ManageTaskToolDeps } from './manage-task';
import { createReactTool } from './react';
import { createReadImageTool } from './read-image';
import { createReadOldMessagesTool } from './read-old-messages';
import { createReadToolOutputTool } from './read-tool-output';
import { createSendMessageTool } from './send-message';
import { createMainSubagentTools } from './subagent-tools';
import type { MainSubagentToolDeps } from './subagent-tools';
import { wrapToolWithOutputTruncation } from './tool-output-truncation';
import type { CahciuaTool } from './types';
import { createWebFetchTool, createWebSearchTool } from './web';
import type { ResolvedChatConfig, RuntimeConfig } from '../config/config';
import { createWorkspaceFileReader } from '../runtime-file';

export interface InternalToolsDependencies {
  chatId: string;
  toolsConfig: Omit<ResolvedChatConfig['tools'], 'banSpammer'>;
  runtimeConfig: RuntimeConfig;
  loadMessageAttachments: (messageId: string) => ChatAttachment[] | undefined;
  loadMessageLinkPreviews: (messageId: string) => ChatLinkPreview[] | undefined;
  downloadMessageMedia: (messageId: string) => Promise<Buffer | undefined>;
  downloadWebPagePhoto: (messageId: string) => Promise<Buffer | undefined>;
  downloadPreviewImage: (imageUrl: string, referer?: string) => Promise<Buffer>;
  downloadUserAvatar?: (userId: string, photoId: string) => Promise<Buffer | undefined>;
  downloadChatAvatar?: (photoId: string) => Promise<Buffer | undefined>;
  readOldMessages: (messageIds: string[]) => Promise<string> | string;
  backgroundTask: Pick<BashToolDeps, 'runCommand'> & ManageTaskToolDeps;
  toolOutputStore: ToolOutputStore;
  log: Logger;
}

export interface PrimaryToolsDependencies extends InternalToolsDependencies {
  toolsConfig: ResolvedChatConfig['tools'];
  sendMessage: (
    text: string,
    replyToMessageId?: string,
    attachments?: SendMessageAttachment[],
  ) => Promise<{ messageId: string }>;
  sendSticker: (
    sticker: SendStickerTarget,
    replyToMessageId?: string,
    caption?: string,
  ) => Promise<{ messageId: string }>;
  banSpammer: (messageId: string) => Promise<BanSpammerResult>;
  setMessageReaction: (messageId: string, emoji: string | undefined) => Promise<void>;
  messageExists: (messageId: string) => boolean;
  subagents?: MainSubagentToolDeps;
}

const buildInternalTools = (deps: InternalToolsDependencies): CahciuaTool[] => {
  const downloadAttachment = createAttachmentDownloader({
    chatId: deps.chatId,
    loadMessageAttachments: deps.loadMessageAttachments,
    downloadMessageMedia: deps.downloadMessageMedia,
    loadMessageLinkPreviews: deps.loadMessageLinkPreviews,
    downloadWebPagePhoto: deps.downloadWebPagePhoto,
    downloadPreviewImage: deps.downloadPreviewImage,
    ...(deps.downloadUserAvatar ? { downloadUserAvatar: deps.downloadUserAvatar } : {}),
    ...(deps.downloadChatAvatar ? { downloadChatAvatar: deps.downloadChatAvatar } : {}),
  });

  const tools: CahciuaTool[] = [
    createBashTool({
      runCommand: deps.backgroundTask.runCommand,
      defaultWaitMs: deps.toolsConfig.bash.defaultWaitMs,
    }),
  ];

  if (deps.toolsConfig.webSearch)
    tools.push(createWebSearchTool(deps.toolsConfig.webSearch));
  if (deps.toolsConfig.webFetch)
    tools.push(createWebFetchTool(deps.toolsConfig.webFetch));

  tools.push(
    createDownloadFileTool({
      downloadAttachment,
      runtime: deps.runtimeConfig,
    }),
    createReadImageTool({
      downloadAttachment,
      readFile: createWorkspaceFileReader(deps.runtimeConfig),
    }),
    createManageTaskTool(deps.backgroundTask),
    createReadOldMessagesTool(deps.readOldMessages),
    createReadToolOutputTool(deps.toolOutputStore),
  );

  return tools;
};

export const createInternalTools = (deps: InternalToolsDependencies): CahciuaTool[] =>
  buildInternalTools(deps).map(tool => wrapToolWithOutputTruncation(tool, deps.toolOutputStore));

export const createPrimaryTools = (deps: PrimaryToolsDependencies): CahciuaTool[] => {
  const sendMessageTool = createSendMessageTool({
    sendMessage: async (text, replyTo, attachments) => {
      deps.log.withFields({
        chatId: deps.chatId,
        text: text.length > 100 ? `${text.slice(0, 100)}...` : text,
        replyTo,
        attachments: attachments?.length ?? 0,
      }).log('send_message tool called');
      const sent = await deps.sendMessage(text, replyTo, attachments);
      return { messageId: sent.messageId };
    },
    sendSticker: async (sticker, replyTo, caption) => {
      deps.log.withFields({
        chatId: deps.chatId,
        sourceMessageId: sticker.sourceMessageId,
        attachmentType: sticker.attachment.type,
        ...(caption ? { caption: caption.length > 100 ? `${caption.slice(0, 100)}...` : caption } : {}),
        replyTo,
      }).log('send_message tool called');
      const sent = await deps.sendSticker(sticker, replyTo, caption);
      return { messageId: sent.messageId };
    },
    messageExists: deps.messageExists,
    loadMessageAttachments: deps.loadMessageAttachments,
  });

  return [
    sendMessageTool,
    ...(deps.toolsConfig.banSpammer
      ? [createBanSpammerTool(deps.banSpammer)]
      : []),
    createReactTool(deps.setMessageReaction, deps.messageExists),
    ...buildInternalTools(deps),
    ...(deps.subagents ? createMainSubagentTools(deps.subagents) : []),
  ].map(tool => wrapToolWithOutputTruncation(tool, deps.toolOutputStore));
};
