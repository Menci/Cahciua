import { createAcpDriver, createAcpRuntime } from '@cahciua/acp';
import { createBackgroundTaskManager } from '@cahciua/agent';
import type { AgentDriver, BackendRef } from '@cahciua/contracts';
import {
  createChatStores,
  createDatabase,
  createPlatformStore,
  createStickerPackStore,
  loadAvatar,
  loadCustomEmoji,
  loadMediaDescription,
  persistAvatar,
  persistCustomEmoji,
  persistMediaBlob,
  persistMediaDescription,
  runMigrations,
  warmChatFts,
} from '@cahciua/db';
import { createLinkPreviewer } from '@cahciua/link-preview';
import type { LinkPreviewConfig } from '@cahciua/link-preview';
import { callLlm, createLlmDriver, isDecisionEndpoint } from '@cahciua/llm';
import type { LlmEndpoint } from '@cahciua/llm';
import { createMediaDescriber } from '@cahciua/media';
import type { ChatMediaPolicy, VisionModelCaller } from '@cahciua/media';
import {
  createTelegramClients,
  createTelegramGateway,
  loadUserbotSession,
  resolveBotSessionPath,
} from '@cahciua/platform-telegram';
import { createWorkspaceFileReader } from '@cahciua/tools';
import type { Logger } from '@guiiai/logg';

import { CHAT_SLASH_COMMANDS } from './chat/commands';
import { createChatController } from './chat/controller';
import type { ChatController } from './chat/controller';
import { loadConfig } from './config/config';
import type { AppConfig } from './config/config';
import { createScopedFieldLogger, formatChatLabel, useLogger } from './config/logger';
import type { ChatEnv, DriverScope, RuntimeServices } from './env';
import { createAvatarEnricher } from './inbound/avatar-stage';
import {
  createInboundEnrichmentPipeline,
  createLinkPreviewEnrichStage,
  createMediaEnrichStage,
} from './inbound/enrichment-pipeline';
import { createStickerPackService } from './sticker-packs';

/**
 * Top-level composition root wiring SQLite stores, media/link enrichment,
 * platform ingress, `RuntimeServices`, per-chat controllers, `AcpRuntime`,
 * and phased shutdown.
 */
export interface ChatRuntime {
  start: () => Promise<void>;
  stop: () => Promise<void>;
}

export const createChatRuntime = (config: AppConfig, logger: Logger): ChatRuntime => {
  const log = logger.withContext('runtime');
  const db = createDatabase(config.database.path, logger);
  runMigrations(db, logger);
  warmChatFts(db, [...config.chats.keys()], logger);

  const acp = createAcpRuntime({ logger });
  const tasks = createBackgroundTaskManager({
    maxOutputBytes: config.backgroundTasks.maxOutputBytes,
    maxTasksPerScope: config.backgroundTasks.maxTasksPerScope,
  }, logger);

  const userbotSession = loadUserbotSession({
    ...(config.telegram.userbotSessionPath ? { userbotSessionPath: config.telegram.userbotSessionPath } : {}),
  });
  const botSessionPath = resolveBotSessionPath({
    ...(config.telegram.botSessionPath ? { botSessionPath: config.telegram.botSessionPath } : {}),
  });

  const clients = createTelegramClients({
    apiId: config.telegram.apiId,
    apiHash: config.telegram.apiHash,
    botToken: config.telegram.botToken,
    userbotSession,
    botSessionPath,
  }, logger);

  const mediaPolicies = new Map<string, ChatMediaPolicy>();
  const linkPreviewConfigs = new Map<string, LinkPreviewConfig>();
  const moderationEnabledChatIds = new Set<string>();

  const createVisionCaller = (endpoint: LlmEndpoint): VisionModelCaller => ({
    model: endpoint.model,
    call: async ({ system, prompt, signal, label }) => {
      const result = await callLlm({ endpoint, system, prompt, signal, logger, label });
      return result.text;
    },
  });

  for (const [chatId, chatCfg] of config.chats) {
    mediaPolicies.set(chatId, {
      maxAnimationFrames: chatCfg.maxAnimationFrames,
      ...(chatCfg.imageToText
        ? {
            imageToText: {
              caller: createVisionCaller(chatCfg.imageToText.model),
              maxConcurrency: chatCfg.imageToText.maxConcurrency,
            },
          }
        : {}),
    });
    if (chatCfg.linkPreview) linkPreviewConfigs.set(chatId, chatCfg.linkPreview);
    if (chatCfg.tools.banSpammer) moderationEnabledChatIds.add(chatId);
  }

  const persistBlob = (dataWebp: Buffer): string => persistMediaBlob(db, dataWebp);

  const media = createMediaDescriber({
    policies: mediaPolicies,
    persistMediaBlob: persistBlob,
    lookupDescription: hash => loadMediaDescription(db, hash),
    persistDescription: record => persistMediaDescription(db, record),
    lookupCustomEmoji: id => loadCustomEmoji(db, id),
    persistCustomEmoji: record => persistCustomEmoji(db, record),
    getCustomEmojiInfo: ids => clients.bot.getCustomEmojiInfo(ids),
    logger,
  });

  const linkPreviewer = linkPreviewConfigs.size > 0
    ? createLinkPreviewer({ configs: linkPreviewConfigs, persistMediaBlob: persistBlob, logger })
    : undefined;

  const avatarEnricher = createAvatarEnricher({
    loadAvatar: photoId => loadAvatar(db, photoId),
    persistAvatar: record => persistAvatar(db, record),
    logger,
  });

  const enricher = createInboundEnrichmentPipeline({
    requiredStages: [createMediaEnrichStage(media)],
    bestEffortStages: [
      avatarEnricher.stage,
      ...(linkPreviewer ? [createLinkPreviewEnrichStage(linkPreviewer)] : []),
    ],
    logger,
    enrichAvatar: avatarEnricher.enrichAvatar,
    enrichLateWebPage: linkPreviewer
      ? linkPreviewer.buildPreviewFromNativePage
      : async () => null,
  });

  const platform = createTelegramGateway({
    clients,
    store: createPlatformStore(db),
    enricher,
    readFile: createWorkspaceFileReader(config.runtime),
    configuredChatIds: new Set(config.chats.keys()),
    moderationEnabledChatIds,
    contacts: { ...(config.telegram.contactsPath ? { path: config.telegram.contactsPath } : {}) },
    logger,
  });

  const createDriver = (ref: BackendRef, scope: DriverScope): AgentDriver => {
    if (ref.kind === 'llm') {
      const endpoint = config.models.get(ref.key);
      if (!endpoint)
        throw new Error(`Chat ${scope.chatId} (${scope.role}): unknown LLM model "${ref.key}"`);
      if (isDecisionEndpoint(endpoint))
        throw new Error(`Chat ${scope.chatId} (${scope.role}): model "${ref.key}" (${endpoint.apiFormat}) cannot be used as a generative agent backend`);
      return createLlmDriver({ endpoint, ...scope });
    }
    const endpoint = config.acp.get(ref.key);
    if (!endpoint)
      throw new Error(`Chat ${scope.chatId} (${scope.role}): unknown ACP backend "${ref.key}"`);
    return createAcpDriver({ endpoint, acp });
  };

  const chatStoresByChatId = new Map<string, ReturnType<typeof createChatStores>>();
  for (const chatId of config.chats.keys())
    chatStoresByChatId.set(chatId, createChatStores(db, chatId));

  const stickerPackStore = createStickerPackStore(db);
  const stickerPacks = createStickerPackService({
    store: stickerPackStore,
    platform,
    config: config.stickerPacks,
    chatIds: [...config.chats.keys()],
    loadLatestGroupPackId: chatId =>
      chatStoresByChatId.get(chatId)?.events.loadChatProfileBeforeEventId(Number.MAX_SAFE_INTEGER)?.groupStickerPackId,
    persistChatEvent: (chatId, event) => {
      chatStoresByChatId.get(chatId)?.events.persistEvent(event);
    },
    logger,
  });

  const services: RuntimeServices = {
    platform,
    runtime: config.runtime,
    tasks,
    memoryLimits: config.memory,
    stickerPacks,
    createDriver,
    ...(linkPreviewer ? { downloadPreviewImage: linkPreviewer.downloadPreviewImage } : {}),
    logger,
  };

  const controllers = new Map<string, ChatController>();
  const chatTitles = new Map<string, string>();
  for (const [chatId, chatCfg] of config.chats) {
    const stores = chatStoresByChatId.get(chatId)!;
    const initialTitle = stores.events.loadChatProfileBeforeEventId(Number.MAX_SAFE_INTEGER)?.title;
    if (initialTitle) chatTitles.set(chatId, initialTitle);
    const chatLogger = createScopedFieldLogger(logger, () => ({
      chat: formatChatLabel(chatId, chatTitles.get(chatId)),
    }));
    const env: ChatEnv = {
      chatId,
      config: chatCfg,
      services,
      stores,
      ...(chatCfg.imageToText
        ? {
            describeImage: ({ buffer, detail, meta, signal }) =>
              media.describeImage({ chatId, buffer, detail, meta, signal }),
          }
        : {}),
      logger: chatLogger,
    };
    controllers.set(chatId, createChatController(env));
  }

  let stopped = false;

  const start = async (): Promise<void> => {
    // Controllers capture slash commands and defer wakeups until `rehydrateOnStart()` runs.
    await platform.start({
      onEvent: (chatId, eventId, event) => {
        if (event.payload.type === 'chat_profile') {
          if (event.payload.profile.title) chatTitles.set(chatId, event.payload.profile.title);
          else chatTitles.delete(chatId);
          stickerPacks.onChatProfile(chatId, event.payload);
        }
        controllers.get(chatId)?.handleEvent(eventId, event);
      },
      onTyping: (chatId, userId, isBot) => {
        controllers.get(chatId)?.handleTyping(userId, isBot);
      },
    });

    if (stopped) return;

    if (platform.registerCommands) {
      const operatorUserIdsByChat = new Map(
        [...config.chats].map(([chatId, chatCfg]) => [chatId, chatCfg.operatorUserIds]),
      );
      await platform.registerCommands({
        operatorCommands: CHAT_SLASH_COMMANDS,
        operatorUserIdsByChat,
      });
    }

    if (stopped) return;

    await stickerPacks.syncTracked();
    if (stopped) return;
    stickerPacks.startPolling();

    await Promise.all([...controllers.values()].map(controller => controller.rehydrateOnStart()));

    log.withFields({ chats: controllers.size }).log('Cahciua runtime started');
  };

  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    log.log('Stopping Cahciua runtime');
    const errors: unknown[] = [];

    const runStep = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
      try {
        await fn();
      } catch (error) {
        log.withError(error).withFields({ step: name }).error('Error during runtime shutdown step');
        errors.push(error);
      }
    };

    await runStep('stickerPacks.stop', () => stickerPacks.stop());
    await runStep('platform.stop', () => platform.stop());
    await runStep('avatarEnricher.stop', () => avatarEnricher.stop());
    await runStep('controllers.dispose', async () => {
      const results = await Promise.allSettled([...controllers.values()].map(c => c.dispose()));
      for (const res of results) {
        if (res.status === 'rejected') {
          log.withError(res.reason).error('Controller dispose failed');
          errors.push(res.reason);
        }
      }
    });
    await runStep('tasks.disposeAll', () => tasks.disposeAll());
    await runStep('acp.dispose', () => acp.dispose());
    await runStep('db.close', () => { db.$client.close(); });

    log.log('Cahciua runtime stopped');
    if (errors.length > 0)
      throw new AggregateError(errors, 'Cahciua runtime stopped with shutdown errors');
  };

  return { start, stop };
};

export const startApp = async (): Promise<void> => {
  const logger = useLogger('cahciua');
  const config = loadConfig();
  const runtime = createChatRuntime(config, logger);

  let shuttingDown = false;
  const handleSignal = (signalName: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.withFields({ signal: signalName }).log('Received shutdown signal');
    void runtime.stop().then(
      () => process.exit(0),
      error => {
        logger.withError(error).error('Shutdown failed');
        process.exit(1);
      },
    );
  };

  process.once('SIGINT', () => handleSignal('SIGINT'));
  process.once('SIGTERM', () => handleSignal('SIGTERM'));

  await runtime.start();
};
