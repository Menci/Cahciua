import type { BanSpammerResult, ChatAttachment, ChatLinkPreview, SendMessageAttachment } from '@cahciua/contracts';
import { describeImage } from '@cahciua/media';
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
import { createSendMessageTool } from './send-message';
import type { CahciuaTool } from './types';
import { createWebFetchTool, createWebSearchTool } from './web';
import type { ResolvedChatConfig, RuntimeConfig } from '../config/config';
import { createWorkspaceFileReader } from '../runtime-file';

type ImageDetail = 'low' | 'high';

export interface PrimaryToolsConfig {
  imageToText?: Pick<NonNullable<ResolvedChatConfig['imageToText']>, 'model'>;
  tools: ResolvedChatConfig['tools'];
}

export interface PrimaryToolsDependencies {
  chatId: string;
  chatConfig: PrimaryToolsConfig;
  runtimeConfig: RuntimeConfig;
  sendMessage: (
    text: string,
    replyToMessageId?: string,
    attachments?: SendMessageAttachment[],
  ) => Promise<{ messageId: string }>;
  banSpammer: (messageId: string) => Promise<BanSpammerResult>;
  setMessageReaction: (messageId: string, emoji: string | undefined) => Promise<void>;
  loadMessageAttachments: (messageId: string) => ChatAttachment[] | undefined;
  loadMessageLinkPreviews: (messageId: string) => ChatLinkPreview[] | undefined;
  messageExists: (messageId: string) => boolean;
  downloadMessageMedia: (messageId: string) => Promise<Buffer | undefined>;
  downloadWebPagePhoto: (messageId: string) => Promise<Buffer | undefined>;
  downloadPreviewImage: (imageUrl: string, referer?: string) => Promise<Buffer>;
  downloadUserAvatar?: (userId: string, photoId: string) => Promise<Buffer | undefined>;
  downloadChatAvatar?: (photoId: string) => Promise<Buffer | undefined>;
  readOldMessages: (messageIds: string[]) => Promise<string> | string;
  backgroundTask: Pick<BashToolDeps, 'runCommand'> & ManageTaskToolDeps;
  log: Logger;
}

const createImageToTextResolver = (
  deps: PrimaryToolsDependencies,
): ((buffer: Buffer, detail: ImageDetail) => Promise<string>) | undefined => {
  const model = deps.chatConfig.imageToText?.model;
  if (!model) return undefined;
  return async (buffer, detail) => await describeImage({ model, buffer, detail, log: deps.log });
};

export const createPrimaryTools = (deps: PrimaryToolsDependencies): CahciuaTool[] => {
  const sendMessageTool = createSendMessageTool(async (text, replyTo, attachments) => {
    deps.log.withFields({
      chatId: deps.chatId,
      text: text.length > 100 ? `${text.slice(0, 100)}...` : text,
      replyTo,
      attachments: attachments?.length ?? 0,
    }).log('send_message tool called');
    const sent = await deps.sendMessage(text, replyTo, attachments);
    return { messageId: sent.messageId };
  }, deps.messageExists);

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
    sendMessageTool,
    ...(deps.chatConfig.tools.banSpammer
      ? [createBanSpammerTool(deps.banSpammer)]
      : []),
    createReactTool(deps.setMessageReaction, deps.messageExists),
    createBashTool({
      runCommand: deps.backgroundTask.runCommand,
      defaultWaitMs: deps.chatConfig.tools.bash.defaultWaitMs,
    }),
  ];

  if (deps.chatConfig.tools.webSearch)
    tools.push(createWebSearchTool(deps.chatConfig.tools.webSearch));
  if (deps.chatConfig.tools.webFetch)
    tools.push(createWebFetchTool(deps.chatConfig.tools.webFetch));

  tools.push(
    createDownloadFileTool({
      downloadAttachment,
      runtime: deps.runtimeConfig,
    }),
    createReadImageTool({
      downloadAttachment,
      readFile: createWorkspaceFileReader(deps.runtimeConfig),
      resolveImageToText: createImageToTextResolver(deps),
    }),
    createManageTaskTool(deps.backgroundTask),
    createReadOldMessagesTool(deps.readOldMessages),
  );

  return tools;
};
