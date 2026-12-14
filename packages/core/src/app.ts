import { createAcpClientPool, createLoopbackMcpServer } from '@cahciua/acp';
import type { ChatEvent, ImageDescriber, TaskCompletedPayload } from '@cahciua/contracts';
import {
  createAgentSessionStore,
  createChatSettingsStore,
  createCompactionStore,
  createDatabase,
  createEventStore,
  createPlatformStore,
  createProbeStore,
  createSubagentStore,
  createToolOutputStore,
  loadAvatar,
  loadMediaDescription,
  persistAvatar,
  persistEvent,
  persistMediaDescription,
  runMigrations,
} from '@cahciua/db';
import { createMediaDescriber } from '@cahciua/media';
import type { ChatMediaPolicy } from '@cahciua/media';
import {
  createTelegramClients,
  createTelegramGateway,
  loadUserbotSession,
  resolveBotSessionPath,
} from '@cahciua/platform-telegram';

import {
  createAgentSession,
  createSubagentManager,
} from './agent';
import type { SubagentManager } from './agent';
import { createBackgroundCommandManager, parseSubagentOwnerKey } from './background-task';
import type { RunCommandParams } from './background-task';
import { createChatSession } from './chat';
import type { ChatSession } from './chat';
import { loadConfig } from './config/config';
import type { LinkPreviewConfig, ResolvedChatConfig } from './config/config';
import { useLogger } from './config/logger';
import { loadContacts } from './contacts';
import { renderOldMessagesXml } from './context';
import type { ContextBuildParams, DescriptionLookup } from './context';
import { createAvatarEnricher } from './inbound/avatar-stage';
import {
  createInboundEnrichmentPipeline,
  createLinkPreviewEnrichStage,
  createMediaEnrichStage,
} from './inbound/enrichment-pipeline';
import { createLinkPreviewer } from './link-preview';
import { createWorkspaceFileReader } from './runtime-file';
import { createInternalTools, createPrimaryTools } from './tools';
import type { InternalToolsDependencies } from './tools';

interface DisposalStack {
  defer: (op: () => void | Promise<void>) => void;
  disposeAll: () => Promise<void>;
  readonly disposed: boolean;
}

const createDisposalStack = (): DisposalStack => {
  const ops: Array<() => void | Promise<void>> = [];
  let disposePromise: Promise<void> | undefined;

  return {
    defer: op => { ops.push(op); },
    get disposed() { return disposePromise !== undefined; },
    disposeAll: () => {
      disposePromise ??= (async () => {
        const errors: unknown[] = [];
        for (const op of ops.splice(0).reverse()) {
          try {
            await op();
          } catch (err) {
            errors.push(err);
          }
        }
        if (errors.length > 0)
          throw new AggregateError(errors, 'Application shutdown failed');
      })();
      return disposePromise;
    },
  };
};

const toChatMediaPolicy = (chatConfig: ResolvedChatConfig): ChatMediaPolicy => ({
  ...(chatConfig.imageToText ? { image: chatConfig.imageToText } : {}),
  ...(chatConfig.animationToText ? { animation: chatConfig.animationToText } : {}),
});

export const startApp = async (): Promise<void> => {
  const logger = useLogger('cahciua');
  const config = loadConfig();
  const configuredChatIds = new Set(config.chats.keys());
  const moderationEnabledChatIds = new Set(
    [...config.chats.entries()]
      .filter(([, chatConfig]) => chatConfig.tools.banSpammer)
      .map(([chatId]) => chatId),
  );

  const disposal = createDisposalStack();
  const db = createDatabase(config.database.path, logger);
  disposal.defer(() => { db.$client.close(); });

  const handleSignal = (): void => {
    logger.log('Shutting down...');
    void disposal.disposeAll()
      .then(() => process.exit(0))
      .catch(error => {
        logger.withError(error).error('Shutdown failed');
        process.exit(1);
      });
  };
  process.once('SIGINT', handleSignal);
  process.once('SIGTERM', handleSignal);

  try {
    runMigrations(db, logger);

    const contactNames = loadContacts(logger, config.contactsPath);
    const clients = createTelegramClients({
      apiId: config.telegram.apiId,
      apiHash: config.telegram.apiHash,
      botToken: config.telegram.botToken,
      userbotSession: loadUserbotSession(config.telegram),
      botSessionPath: resolveBotSessionPath(config.telegram),
    }, logger);

    const mediaPolicies = new Map(
      [...config.chats.entries()].map(([chatId, cc]) => [chatId, toChatMediaPolicy(cc)]),
    );

    const media = createMediaDescriber({
      policies: mediaPolicies,
      logger,
      lookupDescription: hash => loadMediaDescription(db, hash),
      persistDescription: record => persistMediaDescription(db, record),
      getCustomEmojiInfo: clients.bot.getCustomEmojiInfo,
    });

    const linkPreviewConfigs = new Map<string, LinkPreviewConfig>(
      [...config.chats.entries()].flatMap(([chatId, cc]) => (cc.linkPreview ? [[chatId, cc.linkPreview]] : [])),
    );
    const linkPreviewer = createLinkPreviewer({
      configs: linkPreviewConfigs,
      logger,
    });
    const avatarEnricher = createAvatarEnricher({
      loadAvatar: photoId => loadAvatar(db, photoId),
      persistAvatar: record => persistAvatar(db, record),
      logger,
    });
    const enricher = createInboundEnrichmentPipeline({
      requiredStages: [createMediaEnrichStage(media)],
      bestEffortStages: [createLinkPreviewEnrichStage(linkPreviewer), avatarEnricher.stage],
      logger,
      enrichAvatar: avatarEnricher.enrichAvatar,
      enrichLateWebPage: linkPreviewer.buildPreviewFromNativePage,
    });

    const platform = createTelegramGateway({
      clients,
      store: createPlatformStore(db),
      enricher,
      readFile: createWorkspaceFileReader(config.runtime),
      configuredChatIds,
      moderationEnabledChatIds,
      logger,
    });
    disposal.defer(() => platform.stop());

    const sessions = new Map<string, ChatSession>();
    const subagentManagers = new Map<string, SubagentManager>();

    const backgroundTasks = createBackgroundCommandManager({
      shell: config.runtime.shell,
      onTaskCompleted: (ownerKey, completion) => {
        const subagentOwner = parseSubagentOwnerKey(ownerKey);
        if (subagentOwner) {
          void subagentManagers.get(subagentOwner.chatId)
            ?.onBackgroundTaskCompleted(subagentOwner.subagentId, completion)
            .catch(error => {
              logger.withError(error)
                .withFields({ chatId: subagentOwner.chatId, subagentId: subagentOwner.subagentId })
                .error('Failed to deliver background task completion to subagent');
            });
          return;
        }
        const event: ChatEvent<TaskCompletedPayload> = {
          chatId: ownerKey,
          receivedAtMs: completion.receivedAtMs,
          timestampSec: completion.timestampSec,
          utcOffsetMin: completion.utcOffsetMin,
          payload: completion.payload,
        };
        const { id } = persistEvent(db, event);
        sessions.get(ownerKey)?.onEvent(id, event);
      },
      outputDir: config.backgroundTasks.outputDir,
      retentionCount: config.backgroundTasks.retentionCount,
      logger,
    });
    disposal.defer(() => { backgroundTasks.shutdown(); });

    const mcpServer = createLoopbackMcpServer({ logger });
    disposal.defer(() => mcpServer.close());
    const acpPool = createAcpClientPool({ logger });
    disposal.defer(() => acpPool.disposeAll());
    const acpResources = { mcpServer, acpPool };

    disposal.defer(async () => {
      const managers = [...subagentManagers.values()];
      subagentManagers.clear();
      await Promise.all(managers.map(manager => manager.dispose()));
    });

    disposal.defer(async () => {
      const active = [...sessions.values()];
      sessions.clear();
      await Promise.all(active.map(s => s.dispose()));
    });

    for (const [chatId, chatConfig] of config.chats) {
      const eventStore = createEventStore(db, chatId);
      const sessionStore = createAgentSessionStore(db, chatId);
      const probeStore = createProbeStore(db, chatId);
      const compactionStore = createCompactionStore(db, chatId);
      const toolOutputStore = createToolOutputStore(db, chatId);
      const chatSettingsStore = createChatSettingsStore(db, chatId);
      const blockedUserIds = new Set(chatConfig.blockedUserIds);
      const lookupDescription: DescriptionLookup | undefined = chatConfig.animationToText
        ? key => loadMediaDescription(db, key)
        : undefined;
      const lookupImageDescription: DescriptionLookup | undefined = chatConfig.imageToText
        ? key => loadMediaDescription(db, key)
        : undefined;
      const describeImage: ImageDescriber | undefined = chatConfig.imageToText
        ? params => media.describeImage({ chatId, ...params })
        : undefined;
      const lookupAvatar = (photoId: string) => loadAvatar(db, photoId);
      const chatLog = logger.withContext(`chat:${chatId}`);
      const buildContextParams = (cursorMs?: number): ContextBuildParams => {
        const hasCursor = cursorMs != null && cursorMs > 0;
        const priorProfile = hasCursor ? eventStore.loadChatProfileBefore(cursorMs) : undefined;
        return {
          ...(hasCursor ? { compactCursorMs: cursorMs } : {}),
          ...(hasCursor && priorProfile
            ? {
                initialChatProfile: {
                  chatId,
                  profile: priorProfile,
                  cursorMs,
                  utcOffsetMin: -new Date(cursorMs).getTimezoneOffset(),
                },
              }
            : {}),
          botUserId: platform.botUserId,
          contactNames,
          blockedUserIds,
          ...(lookupDescription ? { lookupDescription } : {}),
          lookupAvatar,
          lookupMessageSnapshot: eventStore.loadMessageSnapshot,
        };
      };

      const makeBackgroundTaskDeps = (ownerKey: string): InternalToolsDependencies['backgroundTask'] => ({
        runCommand: (params: RunCommandParams) => backgroundTasks.runCommand(ownerKey, params),
        listTasks: () => backgroundTasks.listTasks(ownerKey),
        readTaskOutput: (taskId, offset, limit) => backgroundTasks.readTaskOutput(ownerKey, taskId, offset, limit),
        killTask: taskId => backgroundTasks.killTask(ownerKey, taskId),
      });

      const sharedInternalToolDeps = {
        chatId,
        toolsConfig: chatConfig.tools,
        runtimeConfig: config.runtime,
        loadMessageAttachments: eventStore.loadMessageAttachments,
        loadMessageLinkPreviews: eventStore.loadMessageLinkPreviews,
        downloadMessageMedia: messageId => platform.downloadMessageMedia(chatId, messageId),
        downloadWebPagePhoto: messageId => platform.downloadWebPagePhoto?.(chatId, messageId) ?? Promise.resolve(undefined),
        downloadPreviewImage: linkPreviewer.downloadPreviewImage,
        ...(platform.downloadUserAvatar ? { downloadUserAvatar: platform.downloadUserAvatar } : {}),
        ...(platform.downloadChatAvatar
          ? { downloadChatAvatar: photoId => platform.downloadChatAvatar!(chatId, photoId) }
          : {}),
        readOldMessages: messageIds =>
          renderOldMessagesXml(eventStore.loadEventsByMessageIds(messageIds), buildContextParams(), describeImage),
        toolOutputStore,
        log: chatLog,
      } satisfies Omit<InternalToolsDependencies, 'backgroundTask'>;

      const internalToolDeps = {
        ...sharedInternalToolDeps,
        backgroundTask: makeBackgroundTaskDeps(chatId),
      } satisfies InternalToolsDependencies;

      const subagentManager = chatConfig.subagents
        ? createSubagentManager({
            chatId,
            config: chatConfig.subagents,
            maxContextEstTokens: chatConfig.compaction.maxContextEstTokens,
            models: config.models,
            acp: { endpoints: config.acp, ...acpResources },
            ...(describeImage ? { describeImage } : {}),
            createInternalTools: ownerKey => createInternalTools({
              ...sharedInternalToolDeps,
              backgroundTask: makeBackgroundTaskDeps(ownerKey),
            }),
            reapBackgroundTasks: ownerKey => { backgroundTasks.reapOwner(ownerKey); },
            subagentStore: createSubagentStore(db, chatId),
            createSessionStore: role => createAgentSessionStore(db, chatId, role),
            onAgentMessageEvent: event => {
              const { id } = eventStore.persistEvent(event);
              sessions.get(chatId)?.onEvent(id, event);
            },
            logger,
          })
        : undefined;
      if (subagentManager) subagentManagers.set(chatId, subagentManager);

      const tools = createPrimaryTools({
        ...internalToolDeps,
        sendMessage: (text, replyTo, attachments) => platform.sendMessage(chatId, text, replyTo, attachments),
        sendSticker: (sticker, replyTo, caption) => platform.sendSticker(chatId, sticker, replyTo, caption),
        banSpammer: messageId => platform.banSpammer(chatId, messageId),
        setMessageReaction: (messageId, emoji) => platform.setMessageReaction(chatId, messageId, emoji),
        messageExists: eventStore.messageExists,
        ...(subagentManager ? { subagents: subagentManager } : {}),
      });

      const agentSession = createAgentSession({
        chatId,
        backend: chatConfig.primary,
        maxContextEstTokens: chatConfig.compaction.maxContextEstTokens,
        store: sessionStore,
        acpResources,
        ...(describeImage ? { describeImage } : {}),
        logger,
      });

      sessions.set(chatId, createChatSession({
        chatId,
        chatConfig,
        channelName: platform.channelName,
        botUserId: platform.botUserId,
        tools,
        agentSession,
        eventStore,
        sessionStore,
        probeStore,
        compactionStore,
        chatSettingsStore,
        getBotUsername: () => platform.botUsername,
        sendOperatorReply: async (text, replyToMessageId) => {
          await platform.sendMessage(chatId, text, replyToMessageId);
        },
        getActiveBackgroundTasks: () => backgroundTasks.getActiveTasks(chatId),
        ...(subagentManager ? { getActiveSubagents: subagentManager.getActiveSubagents } : {}),
        sendTypingAction: () => platform.sendTypingAction(chatId),
        setTypingPolling: active => platform.setTypingPolling(chatId, active),
        buildContextParams,
        ...(lookupImageDescription ? { lookupImageDescription } : {}),
        ...(describeImage ? { describeImage } : {}),
        logger,
      }));
    }

    await platform.start({
      onEvent: (chatId, eventId, event) => {
        sessions.get(chatId)?.onEvent(eventId, event);
      },
      onTyping: (chatId, userId, isBot) => {
        sessions.get(chatId)?.onTyping(userId, isBot);
      },
    });
    if (disposal.disposed) return;

    for (const session of sessions.values()) session.start();
    for (const manager of subagentManagers.values()) manager.start();
    logger.withFields({ chats: sessions.size }).log('Cahciua is running');
  } catch (error) {
    process.removeListener('SIGINT', handleSignal);
    process.removeListener('SIGTERM', handleSignal);
    try {
      await disposal.disposeAll();
    } catch (shutdownError) {
      throw new AggregateError([error, shutdownError], 'Application startup and rollback failed');
    }
    throw error;
  }
};
