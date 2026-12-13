import type { Logger } from '@guiiai/logg';
import { signal } from 'alien-signals';

import { createCompactionController } from './compaction-controller';
import { wasToolLoopInterrupted } from './context';
import { createAcpPrimarySession, createLlmPrimarySession, createMemoryPrimarySessionStore } from './primary';
import type { PrimarySession, PrimarySessionStore } from './primary';
import { createPrimaryTools } from './primary-tools';
import { createReplyScheduler } from './scheduler';
import type { SendMessageAttachment } from './tools';
import type { CompactionSessionMeta, DriverConfig, ProbeResponseV2, TurnResponseV2 } from './types';
import { executeWakeup } from './wakeup';
import { createAcpClientPool } from '../acp';
import type { AcpClientPool } from '../acp';
import type { ActiveTaskInfo } from '../background-task/types';
import type { RuntimeConfig } from '../config/config';
import type { LlmEndpoint } from '../llm/types';
import { createLoopbackMcpServer } from '../mcp';
import type { LoopbackMcpServer } from '../mcp';
import type { PrimaryDeltaResult, PrimaryWatermark, RenderedContext } from '../rendering';
import type { Attachment } from '../telegram/message/types';
import type { BanSpammerResult } from '../telegram/moderation-types';

export { mergeContext } from './merge';
export { renderLateBindingPrompt, renderSystemPrompt } from './prompt';
export type { DriverConfig } from './types';
export type { TurnResponseV2, ProbeResponseV2 } from './types';

export const createDriver = (config: DriverConfig, deps: {
  loadTurnResponses: (chatId: string, afterMs?: number) => Promise<TurnResponseV2[]>;
  persistTurnResponse: (chatId: string, tr: TurnResponseV2) => Promise<void>;
  persistProbeResponse: (chatId: string, probe: ProbeResponseV2) => Promise<void>;
  loadLastActivatedProbe: (chatId: string) => Promise<ProbeResponseV2 | null>;
  sendMessage: (chatId: string, text: string, replyToMessageId?: number, attachments?: SendMessageAttachment[]) => Promise<{ messageId: number; date: number }>;
  banSpammer: (chatId: string, messageId: number) => Promise<BanSpammerResult>;
  setMessageReaction: (chatId: string, messageId: number, emoji: string | undefined) => Promise<void>;
  sendTypingAction: (chatId: string) => Promise<void>;
  // Called when a chat enters (true) / leaves (false) its debounce window, so the
  // host can run an active typing poll for large supergroups only while waiting.
  onDebounceStateChange: (chatId: string, isDebouncing: boolean) => void;
  loadCompaction: (chatId: string) => CompactionSessionMeta | null;
  loadLastProbeTime: (chatId: string) => number;
  persistCompaction: (chatId: string, meta: CompactionSessionMeta) => void;
  setCompactCursor: (chatId: string, cursorMs: number) => RenderedContext;
  getChatTitle: (chatId: string) => string | undefined;
  runtimeConfig: RuntimeConfig;
  loadMessageAttachments: (chatId: string, messageId: number) => Attachment[] | undefined;
  messageExists: (chatId: string, messageId: number) => boolean;
  downloadMessageMedia: (chatId: string, messageId: number) => Promise<Buffer | undefined>;
  readOldMessages: (chatId: string, messageIds: string[]) => Promise<string> | string;
  resolveModel: (name: string) => LlmEndpoint;
  primarySessionStore?: PrimarySessionStore;
  getPrimaryDelta?: (chatId: string, after: PrimaryWatermark) => PrimaryDeltaResult;
  acpClientPool?: AcpClientPool;
  mcpServer?: LoopbackMcpServer;
  backgroundTask: {
    startTask: (typeName: string, sessionId: string, params: unknown, intention: string | undefined, timeoutMs: number) => number;
    killTask: (taskId: number) => { ok: boolean; error?: string };
    getActiveTasks: (sessionId: string) => ActiveTaskInfo[];
    readTaskOutput: (taskId: number, offset?: number, limit?: number) => Promise<{ content: string; totalLines: number; truncated: boolean } | { error: string }>;
  };
  logger: Logger;
}) => {
  const { logger } = deps;
  const log = logger.withContext('driver');
  const chatIds = new Set(config.chatIds);
  const sessionStore = deps.primarySessionStore ?? createMemoryPrimarySessionStore();

  let ownedMcpServer: LoopbackMcpServer | null = null;
  let ownedAcpPool: AcpClientPool | null = null;

  const getMcpServer = (): LoopbackMcpServer => {
    if (deps.mcpServer) return deps.mcpServer;
    ownedMcpServer ??= createLoopbackMcpServer({ logger });
    return ownedMcpServer;
  };

  const getAcpPool = (): AcpClientPool => {
    if (deps.acpClientPool) return deps.acpClientPool;
    ownedAcpPool ??= createAcpClientPool({ logger });
    return ownedAcpPool;
  };

  const getLastProcessedTime = async (chatId: string): Promise<number> => {
    const trs = await deps.loadTurnResponses(chatId);
    const lastTr = trs.length > 0 ? trs[trs.length - 1]!.requestedAtMs : 0;
    const lastProbe = deps.loadLastProbeTime(chatId);
    return Math.max(lastTr, lastProbe);
  };

  const chatScopes = new Map<string, {
    rc: ReturnType<typeof signal<RenderedContext>>;
    notifyTyping: () => void;
    cleanup: () => Promise<void>;
  }>();

  const getOrCreateScope = (chatId: string) => {
    const existing = chatScopes.get(chatId);
    if (existing) return existing;

    const chatConfig = config.resolveChatConfig(chatId);

    const rc = signal<RenderedContext>([]);
    const lastProcessedMs = signal(0);
    // A persisted requiresFollowUp result keeps the wake-up eligible after restart.
    const lastTRInterrupted = signal(false);
    void getLastProcessedTime(chatId).then(v => lastProcessedMs(Math.max(lastProcessedMs(), v)));
    void deps.loadTurnResponses(chatId).then(trs => lastTRInterrupted(wasToolLoopInterrupted(trs)));
    const failedRc = signal<RenderedContext | null>(null);

    const compactionMeta = signal<CompactionSessionMeta | null>(
      deps.loadCompaction(chatId),
    );

    const primarySession: PrimarySession = chatConfig.primary.kind === 'acp'
      ? createAcpPrimarySession({
          chatId,
          endpoint: chatConfig.primary.acp,
          client: getAcpPool().getClient(chatConfig.primary.acp),
          mcpServer: getMcpServer(),
          store: sessionStore,
          logger,
        })
      : createLlmPrimarySession({
          chatId,
          endpoint: chatConfig.primary.model,
          maxContextEstTokens: chatConfig.compaction.maxContextEstTokens,
          store: sessionStore,
          logger,
        });

    const compaction = createCompactionController({
      chatId,
      chatConfig,
      context: rc,
      compactionMeta,
      loadTurnResponses: deps.loadTurnResponses,
      persistCompaction: deps.persistCompaction,
      setCompactCursor: deps.setCompactCursor,
      onCompactionComplete: meta => primarySession.reset(meta.newCursorMs),
      log,
    });
    const { cursorMs, summary } = compaction;

    const createTools = () => createPrimaryTools({
      chatId,
      chatConfig,
      runtimeConfig: deps.runtimeConfig,
      sendMessage: deps.sendMessage,
      banSpammer: deps.banSpammer,
      setMessageReaction: deps.setMessageReaction,
      loadMessageAttachments: deps.loadMessageAttachments,
      messageExists: deps.messageExists,
      downloadMessageMedia: deps.downloadMessageMedia,
      readOldMessages: deps.readOldMessages,
      resolveModel: deps.resolveModel,
      backgroundTask: deps.backgroundTask,
      log,
    });

    const scheduler = createReplyScheduler({
      chatId,
      debounce: chatConfig.debounce,
      context: rc,
      lastProcessedMs,
      lastTurnInterrupted: lastTRInterrupted,
      failedContext: failedRc,
      onDebounceStateChange: deps.onDebounceStateChange,
      execute: async contextAtStart => {
        try {
          await executeWakeup({
            chatId,
            chatConfig,
            contextAtStart,
            currentContext: rc,
            cursorMs: cursorMs(),
            summary: summary(),
            loadTurnResponses: deps.loadTurnResponses,
            persistTurnResponse: deps.persistTurnResponse,
            persistProbeResponse: deps.persistProbeResponse,
            loadLastActivatedProbe: deps.loadLastActivatedProbe,
            getChatTitle: deps.getChatTitle,
            getActiveBackgroundTasks: deps.backgroundTask.getActiveTasks,
            sendTypingAction: deps.sendTypingAction,
            createTools,
            primarySession,
            getPrimaryDelta: deps.getPrimaryDelta,
            getLastProcessedMs: lastProcessedMs,
            setLastProcessedMs: lastProcessedMs,
            log,
          });
        } catch (error) {
          log.withError(error).withFields({ chatId }).error('Primary turn failed');
          failedRc(contextAtStart);
        } finally {
          try {
            const responses = await deps.loadTurnResponses(chatId, cursorMs());
            lastTRInterrupted(wasToolLoopInterrupted(responses));
          } catch (error) {
            log.withError(error).withFields({ chatId }).warn('Failed to refresh lastTRInterrupted');
          }
        }
      },
    });

    const cleanup = async (): Promise<void> => {
      scheduler.dispose();
      compaction.dispose();
      await primarySession.dispose();
    };

    const entry = { rc, notifyTyping: scheduler.notifyTyping, cleanup };
    chatScopes.set(chatId, entry);
    return entry;
  };

  const handleEvent = (chatId: string, newRC: RenderedContext) => {
    if (!chatIds.has(chatId)) return;
    getOrCreateScope(chatId).rc(newRC);
  };

  const handleTyping = (chatId: string) => {
    if (!chatIds.has(chatId)) return;
    getOrCreateScope(chatId).notifyTyping();
  };

  const stop = async (): Promise<void> => {
    const scopes = [...chatScopes.values()];
    chatScopes.clear();
    await Promise.all(scopes.map(scope => scope.cleanup()));
    if (ownedAcpPool) {
      await ownedAcpPool.disposeAll();
      ownedAcpPool = null;
    }
    if (ownedMcpServer) {
      await ownedMcpServer.close();
      ownedMcpServer = null;
    }
  };

  return { handleEvent, handleTyping, stop };
};
