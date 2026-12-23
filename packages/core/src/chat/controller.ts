import {
  createAgent,
  createSerialExecutor,
  runWithOverflowRecovery,
} from '@cahciua/agent';
import type { Agent, AgentTurnEvent } from '@cahciua/agent';
import { estimateTextTokens } from '@cahciua/context';
import type { ChatEvent, RunningCodeCellSummary, SubagentSummary } from '@cahciua/contracts';
import { isDecisionEndpoint } from '@cahciua/llm';
import {
  renderPrimaryColdCompactionPrompt,
  renderPrimaryCompactionSystemPrompt,
  renderPrimarySystemPrompt,
  renderProbeSystemPrompt,
  renderSendGuardSystemPrompt,
} from '@cahciua/prompts';
import type { PrimaryTurnTrigger } from '@cahciua/prompts';
import {
  createPrimaryToolset,
  DEFAULT_MAX_TOOL_TEXT_BYTES,
  formatUnobservedCellCompletion,
} from '@cahciua/tools';
import type { CodemodeToolset } from '@cahciua/tools';

import { executeChatSlashCommand } from './command-executor';
import type { QueuedCommand } from './command-executor';
import { isAuthorizedOperator, parseChatSlashCommand } from './commands';
import { createImageGenControl } from './image-gen';
import { createPrimaryContextSource, createPrimaryHistory } from './primary-context';
import { runProbe } from './probe';
import { createSendMessageGuard } from './send-guard';
import type { SendMessageGuardController } from './send-guard';
import { createSubagentManager } from './subagent-manager';
import { createChatTypingController } from './typing';
import { classifyEventWakeup, messageMentionsBot } from './wakeup';
import type { ChatEnv } from '../env';

/**
 * Per-chat coordinator layering group-chat ingress concerns (slash commands,
 * debounce + typing extension, wakeup routing, stateless Probe, typing
 * indicator, subagents) over the unified `Agent` and `SerialExecutor`.
 */
export interface ChatController {
  readonly handleEvent: (eventId: number, event: ChatEvent) => void;
  readonly handleTyping: (userId: string, isBot?: boolean) => void;
  readonly rehydrateOnStart: () => Promise<void>;
  readonly dispose: () => Promise<void>;
}

interface DebounceState {
  readonly timer: ReturnType<typeof setTimeout>;
  readonly firstMs: number;
  readonly fireAtMs: number;
  readonly senderId?: string;
}

export const createChatController = (env: ChatEnv): ChatController => {
  const { chatId, config, services, stores } = env;
  const log = env.logger.withContext('chat');
  const wakeupPolicy = {
    botUserId: services.platform.botUserId,
    blockedUserIds: config.blockedUserIds,
  };

  const typing = createChatTypingController({
    enabled: config.sendTypingAction,
    sendTypingAction: () => services.platform.sendTypingAction(chatId),
    logger: env.logger,
  });

  let started = false;
  let disposed = false;
  let debounce: DebounceState | null = null;
  let failedAtEventId = 0;
  let compactionStalledAtEventId = 0;
  const bootCommands: QueuedCommand[] = [];

  // Initialized once inside `rehydrateOnStart()` after `platform.start()` populates bot identity.
  let primary: Agent | null = null;
  let primaryToolset: CodemodeToolset | null = null;
  let primaryModel = '';
  let probeSystemPrompt = '';
  let coldCompactionOverheadTokens = 0;
  let sendGuardController: SendMessageGuardController | undefined;

  const isSlashCommandEvent = (event: ChatEvent): boolean =>
    event.payload.type === 'message'
    && !event.payload.isSelfSent
    && parseChatSlashCommand(event.payload.plainText, services.platform.botUsername) !== null;

  const getRunningTasks = (): RunningCodeCellSummary[] =>
    primaryToolset?.listActiveCells() ?? [];

  const subagents = config.subagents
    ? createSubagentManager({
        env,
        config: config.subagents,
        onSubagentReport: (eventId, event) => handleEvent(eventId, event),
      })
    : undefined;

  const getActiveSubagents = (): SubagentSummary[] => subagents?.listActiveSummaries() ?? [];

  const primaryHistory = createPrimaryHistory({
    env,
    wakeupPolicy,
    isSlashCommandEvent,
    getPrimaryModel: () => primaryModel,
    getColdCompactionOverheadTokens: () => coldCompactionOverheadTokens,
  });

  const primaryContextDeps = {
    env,
    getPrimaryModel: () => primaryModel,
    getRunningTasks,
    getActiveSubagents,
  };

  const cancelDebounce = (): void => {
    if (!debounce) return;
    clearTimeout(debounce.timer);
    debounce = null;
    services.platform.setTypingPolling(chatId, false);
  };

  const armDebounce = (firstMs: number, fireAtMs: number, senderId?: string): void => {
    if (disposed || lane.isBusy()) return;
    if (debounce) clearTimeout(debounce.timer);
    else services.platform.setTypingPolling(chatId, true);

    const delay = Math.max(0, fireAtMs - Date.now());
    const timer = setTimeout(() => {
      cancelDebounce();
      lane.wake();
    }, delay);
    debounce = {
      timer,
      firstMs,
      fireAtMs,
      ...(senderId !== undefined ? { senderId } : {}),
    };
  };

  const scheduleProbeDebounce = (senderId?: string): void => {
    if (disposed || lane.isBusy()) return;
    const now = Date.now();
    const firstMs = debounce ? debounce.firstMs : now;
    const maxFireAt = firstMs + config.debounce.maxDelayMs;
    const desiredFireAt = Math.min(now + config.debounce.initialDelayMs, maxFireAt);
    // Never shorten an active typing extension when another message arrives.
    const nextFireAt = debounce
      ? Math.min(Math.max(debounce.fireAtMs, desiredFireAt), maxFireAt)
      : desiredFireAt;
    armDebounce(firstMs, nextFireAt, senderId ?? debounce?.senderId);
  };

  const evaluateUnprocessedRoute = (): {
    readonly route: 'none' | 'compact' | 'probe' | 'direct_primary' | 'restart';
    readonly maxEventId: number;
  } => {
    const window = stores.window.load();
    if (window.offline) return { route: 'none', maxEventId: 0 };
    const latestEventId = stores.events.loadLatestEventId();
    const watermark = Math.max(window.lastProcessedEventId, failedAtEventId);
    const events = stores.events.loadEventsFromId(Math.max(window.cursorEventId, watermark + 1));
    const maxEventId = events.at(-1)?.id ?? Math.max(watermark, latestEventId);
    if (primary?.hasUnfinishedTurn()) return { route: 'restart', maxEventId };
    let route: 'none' | 'probe' | 'direct_primary' = 'none';
    for (const stored of events) {
      if (isSlashCommandEvent(stored.event)) continue;
      const r = classifyEventWakeup(stored.event, wakeupPolicy);
      if (r === 'direct_primary') return { route: 'direct_primary', maxEventId };
      if (r === 'probe') route = 'probe';
    }
    if (route !== 'none') return { route, maxEventId };
    if (
      latestEventId > Math.max(failedAtEventId, compactionStalledAtEventId)
      && primary?.needsCompaction()
    ) {
      return { route: 'compact', maxEventId: latestEventId };
    }
    return { route: 'none', maxEventId };
  };

  const handleTypingEvent = (event: AgentTurnEvent): void => {
    switch (event.type) {
    case 'step_completed':
      typing.onStepCompleted(event.stepNumber, event.willContinue);
      break;
    case 'tool_started':
      if (event.name === 'send_message' || event.name === 'forward_messages') typing.onSendMessageStarted();
      break;
    case 'tool_ended':
      if (event.name === 'send_message' || event.name === 'forward_messages') typing.onSendMessageEnded(event.turnControl === 'continue');
      break;
    case 'turn_ended':
      typing.onRunEnded();
      break;
    }
  };

  const runPrimaryTurn = async (trigger: PrimaryTurnTrigger, signal: AbortSignal): Promise<void> => {
    const agent = primary;
    if (!agent) return;
    sendGuardController?.resetTurn();
    try {
      await agent.runTurn({
        context: createPrimaryContextSource(primaryContextDeps, trigger),
        triggerLabel: trigger.kind,
        signal,
        onEvent: handleTypingEvent,
      });
    } finally {
      typing.onRunEnded();
    }
  };

  const lane = createSerialExecutor({
    onWake: async signal => {
      const agent = primary;
      if (!agent || disposed || stores.window.load().offline) return;

      const evaluated = evaluateUnprocessedRoute();
      if (evaluated.route === 'none') return;
      const { route, maxEventId } = evaluated;

      try {
        if (route === 'compact') {
          const compacted = await agent.compact(
            { mode: 'threshold', maxContextTokens: config.compaction.maxContextTokens },
            signal,
          );
          if (disposed || signal.aborted || stores.window.load().offline) return;
          failedAtEventId = 0;
          if (compacted) compactionStalledAtEventId = 0;
          else compactionStalledAtEventId = Math.max(compactionStalledAtEventId, maxEventId);
          return;
        }

        if (route === 'probe') {
          // Bring oversized windows under budget before Probe renders its observer prompt
          // so Probe's image budgeter never spends time describing backlog images that
          // compaction is about to evict.
          if (agent.needsCompaction()) {
            const compacted = await agent.compact(
              { mode: 'threshold', maxContextTokens: config.compaction.maxContextTokens },
              signal,
            );
            if (disposed || signal.aborted || stores.window.load().offline) return;
            if (compacted) {
              compactionStalledAtEventId = 0;
              const post = evaluateUnprocessedRoute();
              if (post.route === 'none' || post.route === 'compact') return;
              if (post.route === 'restart' || post.route === 'direct_primary') {
                await runPrimaryTurn(post.route === 'restart' ? { kind: 'restart' } : { kind: 'direct' }, signal);
                failedAtEventId = 0;
                return;
              }
            }
          }

          const probeRes = await runWithOverflowRecovery({
            label: 'probe',
            logger: env.logger,
            run: () => runProbe({
              env,
              primaryModel,
              systemPrompt: probeSystemPrompt,
              window: stores.window.load(),
              activeTasks: getRunningTasks(),
              activeSubagents: getActiveSubagents(),
              signal,
            }),
            onOverflow: () => agent.compact({ mode: 'overflow' }, signal),
          });

          if (disposed || signal.aborted || stores.window.load().offline) return;

          failedAtEventId = 0;
          if (probeRes.decision !== 'act') {
            if (probeRes.decision === 'invalid')
              log.withFields({ reason: probeRes.reason }).warn('Probe returned invalid JSON; staying silent');
            if (probeRes.fedUpToEventId > 0)
              stores.window.advanceLastProcessedEventId(probeRes.fedUpToEventId);
            await agent.compact(
              {
                mode: 'threshold',
                maxContextTokens: config.compaction.maxContextTokens,
                observedInputTokens: probeRes.usage.inputTokens,
              },
              signal,
            );
            return;
          }

          await runPrimaryTurn(
            {
              kind: 'probe',
              ...(probeRes.encourageSticker ? { encourageSticker: true } : {}),
              ...(probeRes.encourageEcho ? { encourageEcho: true } : {}),
            },
            signal,
          );
          failedAtEventId = 0;
          return;
        }

        await runPrimaryTurn(route === 'restart' ? { kind: 'restart' } : { kind: 'direct' }, signal);
        failedAtEventId = 0;
      } catch (error) {
        if (disposed || signal.aborted) return;
        // Latch strictly against the evaluated frontier so events arriving in-flight are never swallowed.
        failedAtEventId = Math.max(failedAtEventId, maxEventId);
        const failMsg = route === 'compact'
          ? 'Background compaction failed'
          : (route === 'probe' ? 'Probe/Primary cycle failed' : 'Primary turn failed');
        log.withError(error).error(failMsg);
      }
    },

    onIdle: () => {
      if (!started || disposed || debounce !== null) return;
      const { route: trailing } = evaluateUnprocessedRoute();
      if (trailing === 'compact' || trailing === 'restart' || trailing === 'direct_primary') lane.wake();
      else if (trailing === 'probe') scheduleProbeDebounce();
    },

    onError: error => {
      if (!disposed) log.withError(error).error('Unexpected chat lane error');
    },
  });

  const enqueueCommand = (item: QueuedCommand): void => {
    const preempt = item.command === 'clear' || item.command === 'offline';
    cancelDebounce();
    void lane.enqueue(async signal => {
      if (!primary || disposed) return;
      failedAtEventId = 0;
      compactionStalledAtEventId = 0;
      await executeChatSlashCommand({
        env,
        agent: primary,
        clearCodemode: async () => {
          await primaryToolset?.terminateAllCells();
          await primaryToolset?.clearStore();
        },
        ...(subagents ? { subagents } : {}),
        getRunningTasks,
        getActiveSubagents,
        isDisposed: () => disposed,
        log,
      }, item, signal);
    }, { preempt }).catch(error => {
      if (!disposed)
        log.withError(error).withFields({ command: item.command }).error('Slash command failed');
    });
  };

  const handleEvent = (eventId: number, event: ChatEvent): void => {
    if (disposed) return;

    // Slash commands from authorized operators bypass offline mode and debounce.
    if (event.payload.type === 'message' && !event.payload.isSelfSent) {
      const cmd = parseChatSlashCommand(event.payload.plainText, services.platform.botUsername);
      if (cmd !== null) {
        if (!isAuthorizedOperator(event.payload.sender, config.operatorUserIds)) {
          log.withFields({ command: cmd, senderId: event.payload.sender?.id }).warn('Ignored unauthorized slash command');
          return;
        }
        const item: QueuedCommand = {
          command: cmd,
          messageId: event.payload.messageId,
          eventId,
          operator: event.payload.sender?.username ?? event.payload.sender?.displayName ?? event.payload.sender?.id,
        };
        if (!started) bootCommands.push(item);
        else enqueueCommand(item);
        return;
      }
    }

    if (!started) return;

    const window = stores.window.load();
    if (eventId > 0 && eventId <= window.lastProcessedEventId) return;

    const route = classifyEventWakeup(event, wakeupPolicy);

    if (window.offline) {
      if (route !== 'probe' || event.payload.type !== 'message') return;
      const msg = event.payload;
      const wakesFromOffline = messageMentionsBot(msg, services.platform.botUserId, services.platform.botUsername)
        || (
          msg.replyToMessageId !== undefined
          && stores.events.loadMessageSnapshot(msg.replyToMessageId, eventId)?.sender?.id === services.platform.botUserId
        );
      if (!wakesFromOffline) return;
      log.withFields({ eventId, messageId: msg.messageId })
        .log('Waking from offline mode on direct @mention or reply');
      stores.window.setOnline(Math.max(window.lastProcessedEventId, eventId - 1));
    }

    if (eventId > failedAtEventId) failedAtEventId = 0;
    if (eventId > compactionStalledAtEventId) compactionStalledAtEventId = 0;

    if (lane.isBusy()) {
      if (route !== 'silent') {
        if (primary?.getActivity().running) primary.notifyNewEvents();
        if (route === 'direct_primary') lane.wake();
      }
      return;
    }

    if (route === 'silent') {
      if (eventId > compactionStalledAtEventId && primary?.needsCompaction()) {
        cancelDebounce();
        lane.wake();
      }
      return;
    }

    if (route === 'direct_primary') {
      cancelDebounce();
      lane.wake();
      return;
    }

    const senderId = event.payload.type === 'message' || event.payload.type === 'edit'
      ? event.payload.sender?.id
      : undefined;
    scheduleProbeDebounce(senderId);
  };

  const handleTyping = (userId: string, isBot?: boolean): void => {
    if (!debounce) return;
    if (isBot || userId === services.platform.botUserId || config.blockedUserIds.has(userId)) return;
    if (debounce.senderId !== undefined && userId !== debounce.senderId) return;
    const now = Date.now();
    const maxFireAt = debounce.firstMs + config.debounce.maxDelayMs;
    if (now >= maxFireAt) return;
    const desiredFireAt = Math.min(now + config.debounce.typingExtendMs, maxFireAt);
    if (desiredFireAt <= debounce.fireAtMs) return;
    armDebounce(debounce.firstMs, desiredFireAt, debounce.senderId);
  };

  const rehydrateOnStart = async (): Promise<void> => {
    if (started || disposed) return;

    const primaryDriver = services.createDriver(
      { kind: config.primary.kind, key: config.primary.key },
      { chatId, role: 'primary', logger: env.logger },
    );

    // All static prompt invariants (model, botUsername) are now finalized.
    primaryModel = primaryDriver.model;
    const [
      primarySystemPrompt,
      renderedProbeSystemPrompt,
      renderedSendGuardSystemPrompt,
      primaryCompactionSystemPrompt,
      primaryColdCompactionPrompt,
    ] = await Promise.all([
      renderPrimarySystemPrompt({
        platform: services.platform.channelName,
        chatId,
        model: primaryModel,
        botUserId: services.platform.botUserId,
        botUsername: services.platform.botUsername,
        systemFiles: config.systemFiles,
        hasSubagents: Boolean(subagents),
        hasModeration: config.tools.banSpammer,
      }),
      renderProbeSystemPrompt({
        platform: services.platform.channelName,
        chatId,
        model: primaryModel,
        probeModel: config.probe.model.model,
        botUserId: services.platform.botUserId,
        botUsername: services.platform.botUsername,
        systemFiles: config.systemFiles,
        hasModeration: config.tools.banSpammer,
        mode: isDecisionEndpoint(config.probe.model) ? 'decisions' : 'llm',
      }),
      config.sendGuard
        ? renderSendGuardSystemPrompt({
            platform: services.platform.channelName,
            chatId,
            model: primaryModel,
            guardModel: config.sendGuard.model.model,
            botUserId: services.platform.botUserId,
            botUsername: services.platform.botUsername,
            systemFiles: config.systemFiles,
            hasModeration: config.tools.banSpammer,
            mode: isDecisionEndpoint(config.sendGuard.model) ? 'decisions' : 'llm',
          })
        : Promise.resolve(undefined),
      renderPrimaryCompactionSystemPrompt({
        model: primaryModel,
        botUserId: services.platform.botUserId,
        botUsername: services.platform.botUsername,
      }),
      renderPrimaryColdCompactionPrompt({ model: primaryModel }),
    ]);

    if (disposed) {
      await primaryDriver.dispose();
      return;
    }

    probeSystemPrompt = renderedProbeSystemPrompt;
    coldCompactionOverheadTokens = estimateTextTokens(primaryCompactionSystemPrompt)
      + estimateTextTokens(primaryColdCompactionPrompt);
    sendGuardController = config.sendGuard && renderedSendGuardSystemPrompt !== undefined
      ? createSendMessageGuard({
          env,
          primaryModel,
          systemPrompt: renderedSendGuardSystemPrompt,
          model: config.sendGuard.model,
          maxRejectionsPerTurn: config.sendGuard.maxRejectionsPerTurn,
          getActiveTasks: getRunningTasks,
          getActiveSubagents,
        })
      : undefined;
    const imageGen = env.imageGen ?? (
      config.imageGen
        ? createImageGenControl({ chatId, models: config.imageGen, logger: env.logger })
        : undefined
    );
    primaryToolset = createPrimaryToolset({
      chatId,
      platform: services.platform,
      eventStore: stores.events,
      toolOutputStore: stores.toolOutputs,
      generatedImages: stores.generatedImages,
      memories: stores.memories,
      memoryLimits: services.memoryLimits,
      stickerPacks: services.stickerPacks.control,
      runtime: services.runtime,
      toolsConfig: config.tools,
      maxToolTextBytes: DEFAULT_MAX_TOOL_TEXT_BYTES,
      blockedUserIds: config.blockedUserIds,
      lookupCustomEmoji: stores.lookupCustomEmoji,
      lookupMediaBlob: stores.lookupMediaBlob,
      downloadPreviewImage: services.downloadPreviewImage,
      ...(imageGen ? { imageGen } : {}),
      logger: env.logger,
      ...(subagents ? { collab: subagents.rootCollab } : {}),
      ...(sendGuardController ? { sendGuard: sendGuardController.guard } : {}),
      kvStore: stores.codemodeStore('primary'),
      onNotify: ({ cellId, callId, text }) => {
        if (disposed) return;
        const delivered = primary?.injectToolNotification({
          callId,
          cellId,
          toolName: 'exec',
          text,
        }) ?? false;
        if (!delivered) {
          log.withFields({ cellId, callId }).warn('Dropped code cell notify: no active turn');
        }
      },
      onUnobservedCompletion: completion => {
        if (disposed) return;
        const now = Date.now();
        const payload = formatUnobservedCellCompletion(completion, stores.toolOutputs, DEFAULT_MAX_TOOL_TEXT_BYTES);
        const event: ChatEvent = {
          chatId,
          receivedAtMs: now,
          timestampSec: Math.floor(now / 1000),
          utcOffsetMin: -new Date(now).getTimezoneOffset(),
          payload: { type: 'task_completed', ...payload },
        };
        const { id } = stores.events.persistEvent(event);
        handleEvent(id, event);
      },
    });
    primary = createAgent(
      {
        role: 'primary',
        systemPrompt: primarySystemPrompt,
        tools: primaryToolset.tools,
        compaction: {
          maxContextTokens: config.compaction.maxContextTokens,
          eager: true,
          fallbackSystemPrompt: primaryCompactionSystemPrompt,
          fallbackInstruction: primaryColdCompactionPrompt,
        },
      },
      {
        driver: primaryDriver,
        sessionStore: stores.session('primary'),
        toolOutputStore: stores.toolOutputs,
        history: primaryHistory,
        describeImage: env.describeImage,
        logger: env.logger,
      },
    );

    started = true;
    await subagents?.rehydrateOnStart();
    if (disposed) return;

    const queuedDuringBoot = bootCommands.splice(0, bootCommands.length);
    const hasInterruptingCommand = queuedDuringBoot.some(c => c.command === 'clear' || c.command === 'offline');
    for (const cmd of queuedDuringBoot) enqueueCommand(cmd);

    if (!hasInterruptingCommand && evaluateUnprocessedRoute().route !== 'none')
      lane.wake();
  };

  const dispose = async (): Promise<void> => {
    if (disposed) return;
    disposed = true;
    cancelDebounce();
    typing.onRunEnded();
    await lane.dispose();
    const results = await Promise.allSettled([
      subagents?.dispose() ?? Promise.resolve(),
      primaryToolset?.dispose() ?? Promise.resolve(),
      primary?.dispose({ closeRemote: false }) ?? Promise.resolve(),
    ]);
    for (const res of results) {
      if (res.status === 'rejected')
        log.withError(res.reason).error('Error while disposing chat controller resource');
    }
  };

  return {
    handleEvent,
    handleTyping,
    rehydrateOnStart,
    dispose,
  };
};
