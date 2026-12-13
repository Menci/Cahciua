import { createAcpClientPool, createLoopbackMcpServer } from '@cahciua/acp';
import type { AgentSession } from '@cahciua/contracts';
import {
  createAgentSessionStore,
  createCompactionStore,
  createDatabase,
  createEventStore,
  createPlatformStore,
  createProbeStore,
  loadMediaDescription,
  persistEvent,
  persistMediaDescription,
  runMigrations,
} from '@cahciua/db';
import type { LlmEndpoint } from '@cahciua/llm';
import { createMediaDescriber } from '@cahciua/media';
import type { ChatMediaPolicy } from '@cahciua/media';
import {
  createTelegramClients,
  createTelegramGateway,
  loadUserbotSession,
  resolveBotSessionPath,
} from '@cahciua/platform-telegram';

import { createAcpAgentSession, createLlmAgentSession } from './agent';
import { createBackgroundCommandManager } from './background-task';
import { createChatSession } from './chat';
import type { ChatSession } from './chat';
import { getChatIds, loadConfig, resolveChatConfig, resolveModel } from './config/config';
import type { Config, ResolvedChatConfig } from './config/config';
import { useLogger } from './config/logger';
import { loadContacts } from './contacts';
import { createDescriptionLookup, renderOldMessagesXml } from './context';
import type { ContextBuildParams } from './context';
import { createWorkspaceFileReader } from './runtime-file';
import { createPrimaryTools } from './tools';
import type { CahciuaTool } from './tools';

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

const resolveMediaModel = (
  config: Config,
  chatId: string,
  sectionName: string,
  modelName: string | undefined,
): LlmEndpoint => {
  if (!modelName) throw new Error(`Chat ${chatId}: ${sectionName}.model is required when enabled`);
  return resolveModel(config, modelName);
};

const buildChatMediaPolicy = (
  config: Config,
  chatId: string,
  chatConfig: ResolvedChatConfig,
): ChatMediaPolicy => {
  const { imageToText, animationToText, customEmojiToText } = chatConfig;
  const framePolicy = (
    sectionName: 'animationToText' | 'customEmojiToText',
    sec: { enabled: boolean; model?: string; maxConcurrency: number; maxFrames: number },
  ) => (sec.enabled
    ? {
        model: resolveMediaModel(config, chatId, sectionName, sec.model),
        maxConcurrency: sec.maxConcurrency,
        maxFrames: sec.maxFrames,
      }
    : undefined);

  const image = imageToText.enabled
    ? {
        model: resolveMediaModel(config, chatId, 'imageToText', imageToText.model),
        maxConcurrency: imageToText.maxConcurrency,
      }
    : undefined;
  const animation = framePolicy('animationToText', animationToText);
  const customEmoji = framePolicy('customEmojiToText', customEmojiToText);

  return {
    ...(image ? { image } : {}),
    ...(animation ? { animation } : {}),
    ...(customEmoji ? { customEmoji } : {}),
  };
};

export const startApp = async (): Promise<void> => {
  const logger = useLogger('cahciua');
  const config = loadConfig();
  const chatIds = getChatIds(config);
  const configuredChatIds = new Set(chatIds);
  const resolvedChats = new Map(chatIds.map(chatId => [chatId, resolveChatConfig(config, chatId)]));
  const moderationEnabledChatIds = new Set(
    [...resolvedChats.entries()]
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
      [...resolvedChats.entries()].map(([chatId, cc]) => [chatId, buildChatMediaPolicy(config, chatId, cc)]),
    );

    const media = createMediaDescriber({
      policies: mediaPolicies,
      logger,
      lookupDescription: hash => loadMediaDescription(db, hash),
      persistDescription: record => persistMediaDescription(db, record),
      getCustomEmojiInfo: clients.bot.getCustomEmojiInfo,
    });

    const platform = createTelegramGateway({
      clients,
      store: createPlatformStore(db),
      media,
      readFile: createWorkspaceFileReader(config.runtime),
      configuredChatIds,
      moderationEnabledChatIds,
      logger,
    });
    disposal.defer(() => platform.stop());

    const sessions = new Map<string, ChatSession>();

    const backgroundTasks = createBackgroundCommandManager({
      shell: config.runtime.shell,
      onTaskCompleted: (chatId, event) => {
        const { id } = persistEvent(db, event);
        sessions.get(chatId)?.onEvent(id, event);
      },
      outputDir: config.backgroundTasks.outputDir,
      retentionCount: config.backgroundTasks.retentionCount,
      logger,
    });
    disposal.defer(() => { backgroundTasks.shutdown(); });

    const acpResources = [...resolvedChats.values()].some(cc => cc.primary.kind === 'acp')
      ? (() => {
          const mcpServer = createLoopbackMcpServer({ logger });
          disposal.defer(() => mcpServer.close());
          const acpPool = createAcpClientPool({ logger });
          disposal.defer(() => acpPool.disposeAll());
          return { mcpServer, acpPool };
        })()
      : undefined;

    disposal.defer(async () => {
      const active = [...sessions.values()];
      sessions.clear();
      await Promise.all(active.map(s => s.dispose()));
    });

    for (const [chatId, chatConfig] of resolvedChats) {
      const eventStore = createEventStore(db, chatId);
      const sessionStore = createAgentSessionStore(db, chatId);
      const probeStore = createProbeStore(db, chatId);
      const compactionStore = createCompactionStore(db, chatId);
      const blockedUserIds = new Set(chatConfig.blockedUserIds);
      const lookupDescription = createDescriptionLookup(db, chatConfig);
      const chatLog = logger.withContext(`chat:${chatId}`);
      const buildContextParams = (cursorMs?: number): ContextBuildParams => ({
        ...(cursorMs != null && cursorMs > 0 ? { compactCursorMs: cursorMs } : {}),
        botUserId: platform.botUserId,
        contactNames,
        blockedUserIds,
        lookupDescription,
        lookupMessageSnapshot: eventStore.loadMessageSnapshot,
      });

      const tools = createPrimaryTools({
        chatId,
        chatConfig,
        runtimeConfig: config.runtime,
        sendMessage: (text, replyTo, attachments) => platform.sendMessage(chatId, text, replyTo, attachments),
        banSpammer: messageId => platform.banSpammer(chatId, messageId),
        setMessageReaction: (messageId, emoji) => platform.setMessageReaction(chatId, messageId, emoji),
        loadMessageAttachments: eventStore.loadMessageAttachments,
        messageExists: eventStore.messageExists,
        downloadMessageMedia: messageId => platform.downloadMessageMedia(chatId, messageId),
        readOldMessages: messageIds =>
          renderOldMessagesXml(eventStore.loadEventsByMessageIds(messageIds), buildContextParams()),
        resolveModel: name => resolveModel(config, name),
        backgroundTask: {
          runCommand: params => backgroundTasks.runCommand(chatId, params),
          listTasks: () => backgroundTasks.listTasks(chatId),
          readTaskOutput: (taskId, offset, limit) => backgroundTasks.readTaskOutput(chatId, taskId, offset, limit),
          killTask: taskId => backgroundTasks.killTask(chatId, taskId),
        },
        log: chatLog,
      });

      const agentSession: AgentSession<CahciuaTool> = chatConfig.primary.kind === 'acp'
        ? (() => {
            if (!acpResources) throw new Error(`Chat ${chatId}: ACP resources were not initialized`);
            return createAcpAgentSession({
              chatId,
              client: acpResources.acpPool.getClient(chatConfig.primary.acp),
              mcpServer: acpResources.mcpServer,
              store: sessionStore,
              logger,
            });
          })()
        : createLlmAgentSession({
            chatId,
            endpoint: chatConfig.primary.model,
            maxContextEstTokens: chatConfig.compaction.maxContextEstTokens,
            store: sessionStore,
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
        getActiveBackgroundTasks: () => backgroundTasks.getActiveTasks(chatId),
        sendTypingAction: () => platform.sendTypingAction(chatId),
        setTypingPolling: active => platform.setTypingPolling(chatId, active),
        buildContextParams,
        logger,
      }));
    }

    await platform.start({
      onEvent: (chatId, eventId, event) => {
        sessions.get(chatId)?.onEvent(eventId, event);
      },
      onTyping: chatId => {
        sessions.get(chatId)?.onTyping();
      },
    });
    if (disposal.disposed) return;

    for (const session of sessions.values()) session.start();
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
