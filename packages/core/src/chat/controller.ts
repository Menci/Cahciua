import {
  createAgent,
  createSerialExecutor,
  runWithOverflowRecovery,
} from '@cahciua/agent';
import type { Agent } from '@cahciua/agent';
import type { ActiveSubagentInfo, ChatEvent, RunningBackgroundTaskSummary } from '@cahciua/contracts';
import { isDecisionEndpoint } from '@cahciua/llm';
import {
  renderPrimaryColdCompactionPrompt,
  renderPrimaryCompactionSystemPrompt,
  renderPrimarySystemPrompt,
  renderProbeSystemPrompt,
  renderSendGuardSystemPrompt,
} from '@cahciua/prompts';
import type { PrimaryTurnTrigger } from '@cahciua/prompts';
import { createPrimaryTools, DEFAULT_MAX_TOOL_TEXT_BYTES } from '@cahciua/tools';

import { executeChatSlashCommand } from './command-executor';
import type { QueuedCommand } from './command-executor';
import { isAuthorizedOperator, parseChatSlashCommand } from './commands';
import { createPrimaryContextSource, createPrimaryHistory } from './primary-context';
import { runProbe } from './probe';
import { createSendMessageGuard } from './send-guard';
import type { SendMessageGuardController } from './send-guard';
import { createSubagentManager } from './subagent-manager';
import { createChatTypingController } from './typing';
import { classifyEventWakeup } from './wakeup';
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
  const bootCommands: QueuedCommand[] = [];

  // Initialized once inside `rehydrateOnStart()` after `platform.start()` populates bot identity.
  let primary: Agent | null = null;
  let primaryModel = '';
  let probeSystemPrompt = '';
  let sendGuardController: SendMessageGuardController | undefined;

  const isSlashCommandEvent = (event: ChatEvent): boolean =>
    event.payload.type === 'message'
    && !event.payload.isSelfSent
    && parseChatSlashCommand(event.payload.plainText, services.platform.botUsername) !== null;

  const taskScope = services.tasks.createScope({
    toolOutputStore: stores.toolOutputs,
    logger: env.logger,
    onCompleted: completion => {
      if (disposed) return;
      const now = Date.now();
      const event: ChatEvent = {
        chatId,
        receivedAtMs: now,
        timestampSec: Math.floor(now / 1000),
        utcOffsetMin: -new Date(now).getTimezoneOffset(),
        payload: { type: 'task_completed', ...completion },
      };
      const { id } = stores.events.persistEvent(event);
      handleEvent(id, event);
    },
  });

  const getRunningTasks = (): RunningBackgroundTaskSummary[] =>
    taskScope.list().filter(
      (t): t is RunningBackgroundTaskSummary => t.status === 'running',
    );

  const subagents = config.subagents
    ? createSubagentManager({
        env,
        config: config.subagents,
        onSubagentReport: (eventId, event) => handleEvent(eventId, event),
      })
    : undefined;

  const getActiveSubagents = (): ActiveSubagentInfo[] => subagents?.listActiveInfo() ?? [];

  const primaryHistory = createPrimaryHistory({
    env,
    wakeupPolicy,
    isSlashCommandEvent,
    getPrimaryModel: () => primaryModel,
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
    readonly route: 'none' | 'probe' | 'direct_primary' | 'restart';
    readonly maxEventId: number;
  } => {
    const window = stores.window.load();
    if (window.offline) return { route: 'none', maxEventId: 0 };
    const watermark = Math.max(window.lastProcessedEventId, failedAtEventId);
    const events = stores.events.loadEventsFromId(Math.max(window.cursorEventId, watermark + 1));
    const maxEventId = events.at(-1)?.id ?? watermark;
    if (primary?.hasUnfinishedTurn()) return { route: 'restart', maxEventId };
    let route: 'none' | 'probe' | 'direct_primary' = 'none';
    for (const stored of events) {
      if (isSlashCommandEvent(stored.event)) continue;
      const r = classifyEventWakeup(stored.event, wakeupPolicy);
      if (r === 'direct_primary') return { route: 'direct_primary', maxEventId };
      if (r === 'probe') route = 'probe';
    }
    return { route, maxEventId };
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
        onPhaseChange: phase => {
          if (phase === 'thinking' || phase === 'running_tools') typing.start();
          else typing.stop();
        },
      });
    } finally {
      typing.stop();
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
        if (route === 'probe') {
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
            { kind: 'probe', ...(probeRes.encourageSticker ? { encourageSticker: true } : {}) },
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
        log.withError(error).error(route === 'probe' ? 'Probe/Primary cycle failed' : 'Primary turn failed');
      }
    },

    onIdle: () => {
      if (!started || disposed || debounce !== null) return;
      const { route: trailing } = evaluateUnprocessedRoute();
      if (trailing === 'restart' || trailing === 'direct_primary') lane.wake();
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
      await executeChatSlashCommand({
        env,
        agent: primary,
        taskScope,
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
    if (window.offline) return;
    if (eventId > 0 && eventId <= window.lastProcessedEventId) return;

    const route = classifyEventWakeup(event, wakeupPolicy);
    if (route === 'silent') return;

    if (eventId > failedAtEventId) failedAtEventId = 0;

    if (lane.isBusy()) {
      if (primary?.getActivity().running) primary.notifyNewEvents();
      if (route === 'direct_primary') lane.wake();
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

    // All static prompt invariants (model, botUsername, messageLinkPrefix) are now finalized.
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
        bashDefaultWaitMs: config.tools.bash.defaultWaitMs,
        messageLinkPrefix: services.platform.getMessageLinkPrefix?.(chatId),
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
      renderPrimaryCompactionSystemPrompt({ model: primaryModel }),
      renderPrimaryColdCompactionPrompt({ model: primaryModel }),
    ]);

    if (disposed) {
      await primaryDriver.dispose();
      return;
    }

    probeSystemPrompt = renderedProbeSystemPrompt;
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
    primary = createAgent(
      {
        role: 'primary',
        systemPrompt: primarySystemPrompt,
        tools: createPrimaryTools({
          chatId,
          platform: services.platform,
          eventStore: stores.events,
          toolOutputStore: stores.toolOutputs,
          memories: stores.memories,
          memoryLimits: services.memoryLimits,
          stickerPacks: services.stickerPacks.control,
          taskScope,
          runtime: services.runtime,
          toolsConfig: config.tools,
          maxToolTextBytes: DEFAULT_MAX_TOOL_TEXT_BYTES,
          blockedUserIds: config.blockedUserIds,
          lookupCustomEmoji: stores.lookupCustomEmoji,
          lookupMediaBlob: stores.lookupMediaBlob,
          contactNames: services.contactNames,
          downloadPreviewImage: services.downloadPreviewImage,
          logger: env.logger,
          subagents,
          ...(sendGuardController ? { sendGuard: sendGuardController.guard } : {}),
        }),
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
        backgroundTasks: taskScope,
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
    typing.stop();
    await lane.dispose();
    const results = await Promise.allSettled([
      subagents?.dispose() ?? Promise.resolve(),
      taskScope.dispose(),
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
