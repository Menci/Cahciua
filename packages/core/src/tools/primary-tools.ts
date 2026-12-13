import type { BanSpammerResult, ChatAttachment, SendMessageAttachment } from '@cahciua/contracts';
import type { LlmEndpoint } from '@cahciua/llm';
import { describeImage } from '@cahciua/media';
import type { Logger } from '@guiiai/logg';

import {
  createAttachmentDownloader,
  createBanSpammerTool,
  createBashTool,
  createDownloadFileTool,
  createKillTaskTool,
  createReactTool,
  createReadImageTool,
  createReadOldMessagesTool,
  createReadTaskOutputTool,
  createSendMessageTool,
  createSleepTool,
  createWebFetchTool,
  createWebSearchTool,
} from './index';
import type { CahciuaTool } from './index';
import type { ResolvedChatConfig, RuntimeConfig } from '../config/config';
import { createWorkspaceFileReader } from '../runtime-file';
import { createWebFetcher } from '../web-fetch';
import { createWebSearcher } from '../web-search';

type ImageDetail = 'low' | 'high';

export interface PrimaryToolsConfig {
  imageToText: Pick<ResolvedChatConfig['imageToText'], 'enabled' | 'model'>;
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
  messageExists: (messageId: string) => boolean;
  downloadMessageMedia: (messageId: string) => Promise<Buffer | undefined>;
  readOldMessages: (messageIds: string[]) => Promise<string> | string;
  resolveModel: (name: string) => LlmEndpoint;
  backgroundTask: {
    startTask: (
      typeName: string,
      sessionId: string,
      params: unknown,
      intention: string | undefined,
      timeoutMs: number,
    ) => number;
    killTask: (taskId: number) => { ok: boolean; error?: string };
    readTaskOutput: (
      taskId: number,
      offset?: number,
      limit?: number,
    ) => Promise<{ content: string; totalLines: number; truncated: boolean } | { error: string }>;
  };
  log: Logger;
}

const createImageToTextResolver = (
  deps: PrimaryToolsDependencies,
): ((buffer: Buffer, detail: ImageDetail) => Promise<string>) | undefined => {
  if (!deps.chatConfig.imageToText.enabled) return undefined;
  const modelName = deps.chatConfig.imageToText.model;
  if (!modelName) throw new Error('imageToText.model is required when imageToText.enabled=true');

  return async (buffer, detail) => await describeImage({
    model: deps.resolveModel(modelName),
    buffer,
    detail,
    log: deps.log,
  });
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
    loadMessageAttachments: (_chatId, messageId) => deps.loadMessageAttachments(messageId),
    downloadMessageMedia: (_chatId, messageId) => deps.downloadMessageMedia(messageId),
  });

  const tools: CahciuaTool[] = [
    sendMessageTool,
    ...(deps.chatConfig.tools.banSpammer
      ? [createBanSpammerTool(deps.banSpammer)]
      : []),
    createReactTool(deps.setMessageReaction, deps.messageExists),
    createBashTool(deps.runtimeConfig, {
      startTask: deps.backgroundTask.startTask,
      sessionId: deps.chatId,
      backgroundThresholdSec: deps.chatConfig.tools.bash.backgroundThresholdSec,
    }),
  ];

  if (deps.chatConfig.tools.webSearch)
    tools.push(createWebSearchTool(createWebSearcher(deps.chatConfig.tools.webSearch)));
  if (deps.chatConfig.tools.webFetch)
    tools.push(createWebFetchTool(createWebFetcher(deps.chatConfig.tools.webFetch)));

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
    createKillTaskTool(deps.backgroundTask.killTask),
    createReadTaskOutputTool(deps.backgroundTask.readTaskOutput),
    createReadOldMessagesTool(deps.readOldMessages),
    createSleepTool(),
  );

  return tools;
};
