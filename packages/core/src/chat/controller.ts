import {
  createAgent,
  createSerialExecutor,
  runWithOverflowRecovery,
} from '@cahciua/agent';
import type {
  Agent,
  AgentHistory,
  ContextSource,
  FallbackSliceOptions,
} from '@cahciua/agent';
import type { ChatEvent, RunningBackgroundTaskSummary } from '@cahciua/contracts';
import { isDecisionEndpoint } from '@cahciua/llm';
import {
  renderPrimaryColdCompactionPrompt,
  renderPrimaryCompactionSystemPrompt,
  renderPrimaryLiveCompactionPrompt,
  renderPrimarySystemPrompt,
  renderPrimaryVolatileTail,
  renderProbeSystemPrompt,
  renderSendGuardSystemPrompt,
} from '@cahciua/prompts';
import type { PrimaryTurnTrigger } from '@cahciua/prompts';
import { createPrimaryTools, DEFAULT_MAX_TOOL_TEXT_BYTES } from '@cahciua/tools';

import { isAuthorizedOperator, parseChatSlashCommand } from './commands';
import type { ChatSlashCommand } from './commands';
import { selectCompactionBreakpoint } from './compaction-breakpoint';
import { runProbe } from './probe';
import { createSendMessageGuard } from './send-guard';
import type { SendMessageGuardController } from './send-guard';
import { createSubagentManager } from './subagent-manager';
import { createChatTypingController } from './typing';
import { classifyEventWakeup } from './wakeup';
import { reduceChatWindow, renderChatWindowPrompt } from './window-prompt';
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

interface QueuedCommand {
  readonly command: ChatSlashCommand;
  readonly messageId: string;
  readonly eventId: number;
  readonly operator?: string;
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

  const primaryHistory: AgentHistory = {
    getEpoch: () => stores.window.load().windowEpochId,

    advanceCursor: eventId => stores.window.advanceLastProcessedEventId(eventId),

    appendToolCall: call => {
      const now = call.requestedAtMs;
      stores.events.persistEvent({
        receivedAtMs: now,
        timestampSec: Math.floor(now / 1000),
        utcOffsetMin: -new Date(now).getTimezoneOffset(),
        payload: {
          type: 'tool_call',
          callId: call.callId,
          name: call.name,
          args: call.args,
          ...(call.result !== undefined ? { result: [...call.result] } : {}),
        },
      });
    },

    selectCompaction: async ({ mode, lastFedCursor }) => {
      const window = stores.window.load();
      const events = stores.events.loadEventsFromId(window.cursorEventId);
      if (events.every(e => isSlashCommandEvent(e.event))) return null;

      const bp = selectCompactionBreakpoint(events, config.compaction, {
        force: mode === 'overflow' || mode === 'manual',
        blockedUserIds: config.blockedUserIds,
        botUserId: services.platform.botUserId,
      });
      if (!bp) return null;

      const evictedEvents = events.filter(e => e.id < bp.nextCursorEventId);
      if (evictedEvents.length === 0) return null;

      const hasUnseenExternal = evictedEvents.some(
        e => e.id > lastFedCursor && classifyEventWakeup(e.event, wakeupPolicy) !== 'silent',
      );
      const anchor = bp.nextCursorEventId <= lastFedCursor ? bp.anchor : undefined;
      let evictedTimeline: ReturnType<typeof reduceChatWindow> | null = null;
      const getEvictedTimeline = () => {
        evictedTimeline ??= reduceChatWindow({
          env,
          cursorEventId: window.cursorEventId,
          events: evictedEvents,
        });
        return evictedTimeline;
      };

      return {
        nextCursor: bp.nextCursorEventId,
        // Partial-window live compaction requires an explicit anchor so kept messages are not duplicated into summary.
        allowLive: !hasUnseenExternal && (bp.nextCursorEventId > lastFedCursor || anchor !== undefined),
        livePrompt: await renderPrimaryLiveCompactionPrompt({ model: primaryModel, anchor }),
        buildFallbackSlice: (sliceOpts?: FallbackSliceOptions) => {
          const timeline = getEvictedTimeline();
          const sliceItems = sliceOpts?.range
            ? timeline.items.slice(sliceOpts.range.start, sliceOpts.range.end)
            : timeline.items;
          const summary = sliceOpts?.summaryOverride ?? window.summary ?? undefined;
          const prompt = renderChatWindowPrompt(
            env,
            { items: sliceItems, lastCursor: timeline.lastCursor, hasExternalContent: true },
            summary ? { summary } : undefined,
          );
          return { prompt, itemCount: sliceItems.length };
        },
      };
    },

    commitCompaction: ({ nextCursor, summary, usage, modelName }) => {
      stores.window.advanceWindow({ cursorEventId: nextCursor, summary, usage, modelName });
    },
  };

  const buildPrimaryContext = (trigger: PrimaryTurnTrigger): ContextSource => ({
    loadFullWindow: async () => {
      const window = stores.window.load();
      const timeline = reduceChatWindow({ env, cursorEventId: window.cursorEventId });
      const stickerPacks = stores.window.ensureStickerPacksSnapshot(
        () => services.stickerPacks.buildWindowSnapshot(chatId),
      );
      const nowMs = Date.now();
      const volatileTail = await renderPrimaryVolatileTail({
        model: primaryModel,
        nowMs,
        utcOffsetMin: -new Date(nowMs).getTimezoneOffset(),
        activeTasks: getRunningTasks(),
        activeSubagents: subagents?.listActiveInfo() ?? [],
        trigger,
      });
      return {
        cursor: timeline.lastCursor,
        prompt: renderChatWindowPrompt(env, timeline, {
          ...(window.summary ? { summary: window.summary } : {}),
          stickerPacks,
          volatileTail,
        }),
      };
    },

    loadDelta: async (afterCursor, reason) => {
      const window = stores.window.load();
      const timeline = reduceChatWindow({
        env,
        cursorEventId: window.cursorEventId,
        slice: { afterEventId: afterCursor, excludeSelfGenerated: true },
      });
      const nowMs = Date.now();
      const volatileTail = await renderPrimaryVolatileTail({
        model: primaryModel,
        nowMs,
        utcOffsetMin: -new Date(nowMs).getTimezoneOffset(),
        activeTasks: getRunningTasks(),
        activeSubagents: subagents?.listActiveInfo() ?? [],
        ...(reason === 'turn_start' ? { trigger } : {}),
      });
      return {
        cursor: timeline.lastCursor,
        prompt: renderChatWindowPrompt(env, timeline, { volatileTail }),
        hasExternalContent: timeline.hasExternalContent,
      };
    },
  });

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

  const sendCommandReply = async (replyToMessageId: string, text: string): Promise<string | undefined> => {
    try {
      const sent = await services.platform.sendMessage(chatId, text, replyToMessageId);
      return sent.messageId;
    } catch (error) {
      log.withError(error).warn('Failed to send slash command reply');
      return undefined;
    }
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

  const executeSlashCommand = async (item: QueuedCommand, signal: AbortSignal): Promise<void> => {
    const agent = primary;
    if (!agent || disposed) return;
    const { command, messageId, eventId, operator } = item;
    failedAtEventId = 0;
    log.withFields({ command, messageId, ...(operator ? { operator } : {}) }).log('Operator command');

    switch (command) {
    case 'offline':
      if (agent.hasUnfinishedTurn()) await agent.reset();
      stores.window.setOffline();
      if (eventId > 0) stores.window.advanceLastProcessedEventId(eventId);
      await sendCommandReply(messageId, 'Switched to offline mode.');
      break;

    case 'online': {
      const latestId = stores.events.loadLatestEventId();
      stores.window.setOnline(latestId);
      await sendCommandReply(messageId, 'Back online.');
      break;
    }

    case 'clear': {
      taskScope.killAll();
      if (subagents) await subagents.killAllActive();
      await agent.reset();
      const preReplyLatestId = stores.events.loadLatestEventId();
      const replyMessageId = await sendCommandReply(
        messageId,
        'Context cleared and active background tasks/subagents stopped.',
      );
      let clearCursor = preReplyLatestId + 1;
      if (replyMessageId !== undefined) {
        const firstPost = stores.events.loadEventsFromId(preReplyLatestId + 1)[0];
        if (firstPost?.event.payload.type === 'message'
          && firstPost.event.payload.isSelfSent
          && firstPost.event.payload.messageId === replyMessageId) {
          clearCursor = firstPost.id + 1;
        }
      }
      stores.window.clearWindow(clearCursor);
      break;
    }

    case 'compact': {
      const compacted = await agent.compact({ mode: 'manual' }, signal);
      if (eventId > 0) stores.window.advanceLastProcessedEventId(eventId);
      if (!disposed && !signal.aborted) {
        await sendCommandReply(
          messageId,
          compacted ? 'Context compacted.' : 'Nothing to compact in the current window.',
        );
      }
      break;
    }

    case 'status': {
      if (eventId > 0) stores.window.advanceLastProcessedEventId(eventId);
      const w = stores.window.load();
      const stats = agent.getStats();
      const lines = [
        '<b>Status</b>',
        `mode: ${w.offline ? 'offline' : 'online'}`,
        `backend: ${agent.backendKind} (${agent.model})`,
        `window: epoch=${w.windowEpochId}, cursor=${w.cursorEventId}, processed=${w.lastProcessedEventId}, summary=${w.summary ? `${w.summary.length} chars` : 'none'}`,
        `session: warm=${stats.warm}, tokens=${stats.lastInputTokens}, images=${stats.activeImageCount}, steps=${stats.stepCount}`,
        `running: ${getRunningTasks().length} tasks, ${subagents?.listActiveInfo().length ?? 0} subagents`,
      ];
      await sendCommandReply(messageId, lines.join('\n'));
      break;
    }
    }
  };

  const runPrimaryTurn = async (trigger: PrimaryTurnTrigger, signal: AbortSignal): Promise<void> => {
    const agent = primary;
    if (!agent) return;
    sendGuardController?.resetTurn();
    try {
      await agent.runTurn({
        context: buildPrimaryContext(trigger),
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
              activeSubagents: subagents?.listActiveInfo() ?? [],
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
    void lane.enqueue(signal => executeSlashCommand(item, signal), { preempt }).catch(error => {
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
          getActiveSubagents: () => subagents?.listActiveInfo() ?? [],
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
