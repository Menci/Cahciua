import type {
  ActiveSubagentInfo,
  AgentActivationAction,
  AgentSeedContext,
  AgentSession,
  AgentTurnDelta,
  ChatEvent,
  ContextPass,
  ImageDescriber,
  StoredChatEvent,
} from '@cahciua/contracts';
import type {
  AgentSessionStore,
  ChatSettingsStore,
  CompactionStore,
  EventStore,
  ProbeStore,
} from '@cahciua/db';
import { isContextOverflowError } from '@cahciua/llm';
import type { Logger } from '@guiiai/logg';

import { isAuthorizedOperator, parseOperatorCommand } from './commands';
import type { OperatorCommand } from './commands';
import {
  classifyEventWakeup,
  computeDebounceDelayMs,
  extractProbeSenderId,
  findLatestExternalEventId,
  findPendingTrigger,
} from './phase';
import type { ChatPhase, EventWakeupPolicy } from './phase';
import { runProbe } from './probe';
import { maybeCompactChat } from '../agent';
import type { ActiveTaskInfo } from '../background-task';
import type { ResolvedChatConfig } from '../config/config';
import { buildContextWithImageBudget, formatTimestamp, isExternalActor } from '../context';
import type { ContextBuildParams, DescriptionLookup } from '../context';
import { renderPrimaryLateBindingPrompt, renderPrimarySystemPrompt } from '../prompt';
import type { CahciuaTool } from '../tools';

export interface ChatSessionDeps {
  chatId: string;
  chatConfig: ResolvedChatConfig;
  channelName: string;
  botUserId: string;
  tools: CahciuaTool[];
  agentSession: AgentSession<CahciuaTool>;
  eventStore: EventStore;
  sessionStore: AgentSessionStore;
  probeStore: ProbeStore;
  compactionStore: CompactionStore;
  chatSettingsStore: ChatSettingsStore;
  getBotUsername: () => string | undefined;
  sendOperatorReply: (text: string, replyToMessageId: string) => Promise<void>;
  getActiveBackgroundTasks: () => ActiveTaskInfo[];
  getActiveSubagents?: () => ActiveSubagentInfo[];
  sendTypingAction: () => Promise<void>;
  setTypingPolling: (active: boolean) => void;
  buildContextParams: (cursorMs?: number) => ContextBuildParams;
  lookupImageDescription?: DescriptionLookup;
  describeImage?: ImageDescriber;
  passes?: readonly ContextPass[];
  logger: Logger;
}

export interface ChatSession {
  readonly chatId: string;
  start: () => void;
  onEvent: (eventId: number, event: ChatEvent) => void;
  onTyping: (userId: string, isBot?: boolean) => void;
  dispose: () => Promise<void>;
}

const createTypingController = (
  enabled: boolean,
  sendTyping: () => Promise<void>,
  log: Logger,
) => {
  let interval: ReturnType<typeof setInterval> | undefined;
  let active = false;
  const fire = (): void => {
    void sendTyping().catch(err => log.withError(err).debug('Typing action failed'));
  };
  const start = (): void => {
    if (!enabled || active) return;
    active = true;
    fire();
    interval = setInterval(fire, 5_000);
  };
  const stop = (): void => {
    if (!active) return;
    active = false;
    if (interval) {
      clearInterval(interval);
      interval = undefined;
    }
  };
  return { start, stop };
};

export const createChatSession = (deps: ChatSessionDeps): ChatSession => {
  const {
    chatId,
    chatConfig,
    channelName,
    botUserId,
    tools,
    agentSession,
    eventStore,
    sessionStore,
    probeStore,
    compactionStore,
    chatSettingsStore,
    getBotUsername,
    sendOperatorReply,
    getActiveBackgroundTasks,
    getActiveSubagents,
    sendTypingAction,
    setTypingPolling,
    buildContextParams,
    lookupImageDescription,
    describeImage,
    passes,
    logger,
  } = deps;
  const log = logger.withContext(`chat:${chatId}`);
  const blockedUserIds = new Set(chatConfig.blockedUserIds);
  const wakeupPolicy: EventWakeupPolicy = { botUserId, blockedUserIds };
  const primaryMaxImagesAllowed = chatConfig.primary.kind === 'acp'
    ? chatConfig.primary.acp.maxImagesAllowed
    : chatConfig.primary.model.maxImagesAllowed;
  const probeMaxImagesAllowed = chatConfig.probe.model.maxImagesAllowed;

  let phase: ChatPhase = { kind: 'idle' };
  let started = false;
  let pendingRestartRecovery = false;
  let pendingManualCompactions = 0;
  let offline = chatSettingsStore.isOffline();
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let inFlightTurn: Promise<void> | null = null;
  let lastProcessedEventId = Math.max(
    probeStore.loadLatestProcessedEventId(),
    sessionStore.loadActive()?.lastFedEventId ?? 0,
    chatSettingsStore.loadLastProcessedEventId(),
  );

  const isDisposed = (): boolean => phase.kind === 'disposed';

  const setOffline = (next: boolean): void => {
    offline = next;
    chatSettingsStore.setOffline(next);
  };

  const sendReplySafe = async (text: string, replyToMessageId: string): Promise<void> => {
    try {
      await sendOperatorReply(text, replyToMessageId);
    } catch (error) {
      log.withError(error).warn('Failed to send operator command reply');
    }
  };

  const clearDebounceTimer = (): void => {
    if (!debounceTimer) return;
    clearTimeout(debounceTimer);
    debounceTimer = undefined;
  };

  const setPhase = (next: ChatPhase): void => {
    if (isDisposed()) return;
    const prev = phase;
    if (prev.kind === 'debouncing' && next.kind !== 'debouncing') {
      clearDebounceTimer();
      setTypingPolling(false);
    }
    phase = next;
    if (prev.kind !== 'debouncing' && next.kind === 'debouncing')
      setTypingPolling(true);
  };

  const currentWindow = (): { cursorMs: number; summary?: string } => {
    const active = sessionStore.loadActive();
    if (active)
      return { cursorMs: active.cursorMs, ...(active.seedSummary ? { summary: active.seedSummary } : {}) };
    const comp = compactionStore.loadLatest();
    return { cursorMs: comp?.newCursorMs ?? 0, ...(comp?.summary ? { summary: comp.summary } : {}) };
  };

  const loadWindowEvents = (cursorMs: number): StoredChatEvent[] =>
    eventStore.loadEvents(cursorMs > 0 ? cursorMs : undefined);

  const computeDelta = async (
    events: readonly StoredChatEvent[],
    afterEventId: number,
    renderParams: ContextBuildParams,
    maxImagesAllowed?: number,
  ): Promise<AgentTurnDelta> => {
    const res = await buildContextWithImageBudget(events, renderParams, {
      frozenCheckpoints: afterEventId > 0 ? [afterEventId] : [],
      emitAfterId: afterEventId,
      excludeSelfActions: true,
      ...(passes ? { passes } : {}),
      imageBudget: {
        maxImagesAllowed,
        ...(describeImage ? { describeImage } : {}),
      },
    });
    return {
      pieces: res.segments.flatMap(s => s.content),
      lastFedEventId: res.lastFedEventId > 0 ? res.lastFedEventId : afterEventId,
      hasExternalContent: res.hasExternalEvents,
    };
  };

  const scheduleDebounce = (
    next: Extract<ChatPhase, { kind: 'debouncing' }>,
    nowMs: number,
  ): void => {
    if (isDisposed()) return;
    clearDebounceTimer();
    setPhase(next);
    const delayMs = computeDebounceDelayMs(next, nowMs, chatConfig.debounce);
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined;
      void fireTurn();
    }, delayMs);
  };

  const enterDebounce = (
    triggerSenderId: string | undefined,
    triggerLatestMs: number,
    nowMs = Date.now(),
  ): void => {
    scheduleDebounce({
      kind: 'debouncing',
      windowStartMs: nowMs,
      ...(triggerSenderId !== undefined ? { triggerSenderId } : {}),
      triggerLatestMs,
    }, nowMs);
  };

  const reconcileFromStore = (): void => {
    if (isDisposed() || pendingManualCompactions > 0) return;
    if (offline) {
      setPhase({ kind: 'idle' });
      return;
    }

    const { cursorMs } = currentWindow();
    const events = loadWindowEvents(cursorMs);
    const pending = findPendingTrigger(events, lastProcessedEventId, wakeupPolicy);
    const interrupted = sessionStore.loadActive()?.interrupted ?? false;

    if (!pending && !interrupted) {
      setPhase({ kind: 'idle' });
      return;
    }

    if (pending?.kind === 'direct_primary') {
      void fireTurn();
      return;
    }

    const nowMs = Date.now();
    enterDebounce(pending?.triggerSenderId, pending?.triggerLatestMs ?? nowMs, nowMs);
  };

  const renderSystemPrompt = (): Promise<string> =>
    renderPrimarySystemPrompt({
      currentChannel: channelName,
      modelName: agentSession.modelDisplayName,
      chatId,
      systemFiles: chatConfig.systemFiles,
      hasModeration: chatConfig.tools.banSpammer,
    });

  const runMaybeCompact = async (force = false, probeInputTokens?: number): Promise<boolean> =>
    await maybeCompactChat({
      chatId,
      compaction: chatConfig.compaction,
      eventStore,
      sessionStore,
      compactionStore,
      agentSession,
      buildParams: buildContextParams,
      getLiveContext: async () => ({
        systemPrompt: await renderSystemPrompt(),
        tools,
      }),
      ...(primaryMaxImagesAllowed !== undefined ? { primaryMaxImagesAllowed } : {}),
      ...(probeMaxImagesAllowed !== undefined ? { probeMaxImagesAllowed } : {}),
      ...(probeInputTokens !== undefined ? { probeInputTokens } : {}),
      ...(lookupImageDescription ? { lookupImageDescription } : {}),
      ...(describeImage ? { describeImage } : {}),
      ...(passes ? { passes } : {}),
      ...(force ? { force: true } : {}),
      log,
    });

  const runCompactionPhase = async (probeInputTokens?: number): Promise<void> => {
    if (isDisposed()) return;
    setPhase({ kind: 'compacting' });
    try {
      await runMaybeCompact(false, probeInputTokens);
    } catch (error) {
      log.withError(error).error('Compaction failed');
    }
  };

  const runPrimaryTurn = async (turn: {
    cursorMs: number;
    summary?: string;
    renderParams: ContextBuildParams;
    backgroundTasks: ActiveTaskInfo[];
    activeSubagents: ActiveSubagentInfo[];
    timeNow: string;
    nowMs: number;
    activationAction: AgentActivationAction;
    probeReason?: string;
    interruptReason?: 'new_messages' | 'restart';
  }): Promise<void> => {
    const typing = createTypingController(chatConfig.sendTypingAction, sendTypingAction, log);
    typing.start();

    try {
      const systemPrompt = await renderSystemPrompt();
      if (isDisposed()) return;

      const envelopeText = await renderPrimaryLateBindingPrompt({
        timeNow: turn.timeNow,
        nowMs: turn.nowMs,
        replySuggested: turn.activationAction === 'send_message',
        ...(turn.interruptReason ? { interruptReason: turn.interruptReason } : {}),
        activeBackgroundTasks: turn.backgroundTasks,
        activeSubagents: turn.activeSubagents,
        ...(turn.probeReason ? { probeReason: turn.probeReason } : {}),
      });
      if (isDisposed()) return;

      let fedExternalEventId = 0;
      const getLatestEvents = (): StoredChatEvent[] => loadWindowEvents(turn.cursorMs);

      let prefetchedDelta: {
        afterEventId: number;
        latestExternalEventId: number;
        delta: AgentTurnDelta;
      } | null = null;

      if (primaryMaxImagesAllowed !== undefined && agentSession.hasActiveSession()) {
        const activeImages = agentSession.getActiveImageCount();
        let shouldReset = activeImages > primaryMaxImagesAllowed;
        let deltaImages: number | undefined;

        if (!shouldReset && primaryMaxImagesAllowed > 0) {
          const initialEvents = getLatestEvents();
          const afterEventId = agentSession.getLastFedEventId();
          const delta = await computeDelta(initialEvents, afterEventId, turn.renderParams);
          if (isDisposed()) return;
          deltaImages = delta.pieces.filter(p => p.type === 'image').length;

          if (activeImages + deltaImages > primaryMaxImagesAllowed) {
            shouldReset = true;
          } else {
            prefetchedDelta = {
              afterEventId,
              latestExternalEventId: findLatestExternalEventId(initialEvents, wakeupPolicy),
              delta,
            };
          }
        }

        if (shouldReset) {
          log.withFields({
            chatId,
            activeImages,
            ...(deltaImages !== undefined ? { deltaImages } : {}),
            maxImagesAllowed: primaryMaxImagesAllowed,
          }).log('Resetting agent session to re-seed on image budget overflow');
          await agentSession.reset({
            cursorMs: turn.cursorMs,
            ...(turn.summary !== undefined ? { summary: turn.summary } : {}),
          });
          if (isDisposed()) return;
        }
      }

      const getDelta = async (): Promise<AgentTurnDelta> => {
        const afterEventId = agentSession.getLastFedEventId();
        if (prefetchedDelta?.afterEventId === afterEventId) {
          const hit = prefetchedDelta;
          prefetchedDelta = null;
          fedExternalEventId = Math.max(fedExternalEventId, hit.latestExternalEventId);
          return hit.delta;
        }
        prefetchedDelta = null;

        const latestEvents = getLatestEvents();
        const remainingImages = primaryMaxImagesAllowed !== undefined
          ? Math.max(0, primaryMaxImagesAllowed - agentSession.getActiveImageCount())
          : undefined;
        const delta = await computeDelta(latestEvents, afterEventId, turn.renderParams, remainingImages);
        fedExternalEventId = Math.max(
          fedExternalEventId,
          findLatestExternalEventId(latestEvents, wakeupPolicy),
        );
        return delta;
      };

      const getSeedContext = async (): Promise<AgentSeedContext> => {
        prefetchedDelta = null;
        const latestEvents = getLatestEvents();
        const built = await buildContextWithImageBudget(latestEvents, turn.renderParams, {
          frozenCheckpoints: [],
          ...(passes ? { passes } : {}),
          imageBudget: {
            maxImagesAllowed: primaryMaxImagesAllowed,
            strategy: 'headroom',
            ...(describeImage ? { describeImage } : {}),
          },
        });
        fedExternalEventId = Math.max(
          fedExternalEventId,
          findLatestExternalEventId(latestEvents, wakeupPolicy),
        );
        return {
          ...(turn.summary !== undefined ? { summary: turn.summary } : {}),
          segments: built.segments,
          lastFedEventId: built.lastFedEventId,
          cursorMs: turn.cursorMs,
        };
      };

      log.withFields({
        adapter: agentSession.adapterKind,
        model: agentSession.modelDisplayName,
      }).log('Triggering primary turn');

      await agentSession.runTurn({
        systemPrompt,
        tools,
        getDelta,
        envelopeText,
        cursorMs: turn.cursorMs,
        activationAction: turn.activationAction,
        getSeedContext,
        hooks: {
          onToolStart: () => { typing.start(); },
          onToolCompleted: stillWorking => {
            if (!stillWorking) typing.stop();
          },
          checkInterrupt: () => {
            if (isDisposed()) return true;
            const barrier = Math.max(fedExternalEventId, lastProcessedEventId);
            if (eventStore.loadLatestEventId() <= barrier) return false;
            const recentEvents = eventStore.loadEventsAfterId(barrier);
            const inWindow = turn.cursorMs > 0
              ? recentEvents.filter(e => e.event.receivedAtMs >= turn.cursorMs)
              : recentEvents;
            return findPendingTrigger(inWindow, barrier, wakeupPolicy) !== undefined;
          },
          onToolCall: record => {
            const utcOffsetMin = -new Date(record.requestedAtMs).getTimezoneOffset();
            const toolEvent: ChatEvent = {
              chatId,
              receivedAtMs: record.requestedAtMs,
              timestampSec: Math.floor(record.requestedAtMs / 1000),
              utcOffsetMin,
              payload: {
                type: 'tool_call',
                callId: record.callId,
                name: record.name,
                args: record.args,
                ...(record.result != null ? { result: record.result } : {}),
              },
            };
            eventStore.persistEvent(toolEvent);
          },
          onProcessedEventId: eventId => {
            lastProcessedEventId = Math.max(lastProcessedEventId, eventId);
          },
        },
      });
    } finally {
      typing.stop();
    }
  };

  const fireTurn = (): Promise<void> => {
    if (isDisposed()) return Promise.resolve();

    let startedAtExternalEventId = 0;
    let eventsLoaded = false;

    const task = (async () => {
      try {
        const { cursorMs, summary } = currentWindow();
        const events = loadWindowEvents(cursorMs);
        eventsLoaded = true;
        startedAtExternalEventId = findLatestExternalEventId(events, wakeupPolicy);
        const activeSession = sessionStore.loadActive();
        const interrupted = activeSession?.interrupted ?? false;
        const interruptReason = interrupted
          ? (pendingRestartRecovery ? 'restart' : 'new_messages')
          : undefined;

        if (events.length === 0 && !summary) {
          if (interrupted && activeSession)
            sessionStore.update(activeSession.id, { interrupted: false, activationAction: null });
          pendingRestartRecovery = false;
          reconcileFromStore();
          return;
        }

        const pendingTrigger = findPendingTrigger(events, lastProcessedEventId, wakeupPolicy);
        const hasPendingDirectPrimary = pendingTrigger?.kind === 'direct_primary';

        const renderParams = buildContextParams(cursorMs);
        const backgroundTasks = getActiveBackgroundTasks();
        const activeSubagents = getActiveSubagents?.() ?? [];
        const nowMs = Date.now();
        const timeNow = formatTimestamp(Math.floor(nowMs / 1000), -new Date(nowMs).getTimezoneOffset());

        let activationAction: AgentActivationAction;
        let probeReason: string | undefined;
        let probeInputTokens: number | undefined;

        if (interrupted) {
          activationAction = activeSession?.activationAction ?? 'any';
        } else if (hasPendingDirectPrimary) {
          pendingRestartRecovery = false;
          activationAction = 'any';
        } else {
          pendingRestartRecovery = false;
          setPhase({ kind: 'probing', startedAtExternalEventId });
          // Reset Probe checkpoints only when the window cursor advances;
          // bloated-session resets keep the same window so Probe retains its KV-cache prefix.
          const probeSinceMs = compactionStore.loadLatestWindowAdvance()?.createdAt ?? 0;
          const frozenCheckpoints = probeStore.loadCheckpoints(probeSinceMs);
          const outcome = await runProbe({
            chatId,
            channelName,
            chatConfig,
            events,
            frozenCheckpoints,
            summary,
            buildParams: renderParams,
            ...(describeImage ? { describeImage } : {}),
            ...(passes ? { passes } : {}),
            timeNow,
            nowMs,
            activeBackgroundTasks: backgroundTasks,
            activeSubagents,
            lastProcessedEventId,
            probeStore,
            isDisposed,
            log,
          });
          if (isDisposed()) return;
          lastProcessedEventId = Math.max(lastProcessedEventId, outcome.lastFedEventId);
          probeInputTokens = outcome.inputTokens;
          if (offline) {
            setPhase({ kind: 'idle' });
            return;
          }
          if (!outcome.activated) {
            await runCompactionPhase(probeInputTokens);
            reconcileFromStore();
            return;
          }
          activationAction = outcome.action;
          probeReason = outcome.reason;
        }

        setPhase({ kind: 'running_primary', startedAtExternalEventId });
        const hadActiveSessionBeforeTurn = agentSession.hasActiveSession();
        try {
          await runPrimaryTurn({
            cursorMs,
            summary,
            renderParams,
            backgroundTasks,
            activeSubagents,
            timeNow,
            nowMs,
            activationAction,
            probeReason,
            interruptReason,
          });
        } catch (error) {
          if (isDisposed() || !isContextOverflowError(error)) throw error;
          log.withError(error).warn('Primary turn hit context overflow; forcing emergency compaction and retrying once');
          setPhase({ kind: 'compacting' });
          const compacted = await runMaybeCompact(true);
          if (isDisposed()) return;
          if (!compacted && !(hadActiveSessionBeforeTurn && !agentSession.hasActiveSession()))
            throw error;
          const nextWindow = currentWindow();
          const nextRenderParams = buildContextParams(nextWindow.cursorMs);
          setPhase({ kind: 'running_primary', startedAtExternalEventId });
          await runPrimaryTurn({
            cursorMs: nextWindow.cursorMs,
            summary: nextWindow.summary,
            renderParams: nextRenderParams,
            backgroundTasks,
            activeSubagents,
            timeNow,
            nowMs,
            activationAction,
            probeReason,
            interruptReason,
          });
        }

        if (isDisposed()) return;
        pendingRestartRecovery = false;
        if (!(sessionStore.loadActive()?.interrupted ?? false))
          await runCompactionPhase(probeInputTokens);

        reconcileFromStore();
      } catch (error) {
        if (!isDisposed()) {
          log.withError(error).error('Primary turn failed');
          if (offline) {
            setPhase({ kind: 'idle' });
            return;
          }
          if (eventsLoaded && pendingManualCompactions === 0) {
            const { cursorMs } = currentWindow();
            const latestEvents = loadWindowEvents(cursorMs);
            const pendingAfterFailure = findPendingTrigger(
              latestEvents,
              Math.max(lastProcessedEventId, startedAtExternalEventId),
              wakeupPolicy,
            );
            if (pendingAfterFailure) {
              if (pendingAfterFailure.kind === 'direct_primary') {
                void fireTurn();
                return;
              }
              enterDebounce(pendingAfterFailure.triggerSenderId, pendingAfterFailure.triggerLatestMs);
              return;
            }
          }
          setPhase({ kind: 'failed', failedAtExternalEventId: startedAtExternalEventId });
        }
      }
    })();

    inFlightTurn = task;
    void task.finally(() => {
      if (inFlightTurn === task) inFlightTurn = null;
    });
    return task;
  };

  const detectOperatorCommand = (
    event: ChatEvent,
  ): { command: OperatorCommand; messageId: string } | null => {
    const p = event.payload;
    if (p.type !== 'message' || p.isSelfSent) return null;
    if (!isAuthorizedOperator(p.sender)) return null;
    if (!isExternalActor(p.sender.id, botUserId, blockedUserIds)) return null;
    const command = parseOperatorCommand(p.plainText, getBotUsername());
    return command ? { command, messageId: p.messageId } : null;
  };

  const runManualCompaction = (commandEventId: number, replyToMessageId: string): void => {
    pendingManualCompactions++;
    if (phase.kind === 'debouncing') setPhase({ kind: 'idle' });
    const prev = inFlightTurn;
    const task = (async () => {
      try {
        if (prev) await prev;
        if (isDisposed()) return;
        const { cursorMs } = currentWindow();
        const priorEvents = loadWindowEvents(cursorMs).filter(e => e.id < commandEventId);
        if (priorEvents.length === 0) {
          if (phase.kind !== 'idle') setPhase({ kind: 'idle' });
          await sendReplySafe('Nothing to compact.', replyToMessageId);
          return;
        }
        setPhase({ kind: 'compacting' });
        try {
          const compacted = await runMaybeCompact(true);
          if (isDisposed()) return;
          await sendReplySafe(compacted ? 'Compaction complete.' : 'Nothing to compact.', replyToMessageId);
        } catch (error) {
          if (!isDisposed()) {
            log.withError(error).error('Manual compaction failed');
            const detail = error instanceof Error ? error.message : String(error);
            await sendReplySafe(`Compaction failed: ${detail}`, replyToMessageId);
          }
        }
      } finally {
        pendingManualCompactions--;
        reconcileFromStore();
      }
    })();

    inFlightTurn = task;
    void task.finally(() => {
      if (inFlightTurn === task) inFlightTurn = null;
    });
  };

  const handleOperatorCommand = (
    eventId: number,
    command: OperatorCommand,
    messageId: string,
  ): void => {
    lastProcessedEventId = Math.max(lastProcessedEventId, eventId);
    chatSettingsStore.advanceLastProcessedEventId(lastProcessedEventId);
    if (command === 'offline') {
      setOffline(true);
      if (phase.kind === 'debouncing' || phase.kind === 'failed')
        setPhase({ kind: 'idle' });
      log.withFields({ messageId }).log('Operator set chat offline');
      void sendReplySafe('Offline mode enabled. I will stay silent until /online.', messageId);
      return;
    }
    if (command === 'online') {
      setOffline(false);
      log.withFields({ messageId }).log('Operator set chat online');
      void sendReplySafe('Back online.', messageId);
      return;
    }
    log.withFields({ messageId }).log('Operator triggered manual compaction');
    runManualCompaction(eventId, messageId);
  };

  const start = (): void => {
    if (started || phase.kind === 'disposed') return;
    started = true;
    pendingRestartRecovery = sessionStore.loadActive()?.interrupted ?? false;
    reconcileFromStore();
  };

  const onEvent = (eventId: number, event: ChatEvent): void => {
    if (!started || phase.kind === 'disposed') return;

    const operatorCommand = detectOperatorCommand(event);
    if (operatorCommand) {
      handleOperatorCommand(eventId, operatorCommand.command, operatorCommand.messageId);
      return;
    }

    if (offline) return;

    const tier = classifyEventWakeup(event, wakeupPolicy);
    if (tier === 'passive') return;

    if (phase.kind === 'running_primary') {
      agentSession.notifyNewEvents?.();
      return;
    }

    if (phase.kind === 'probing' || phase.kind === 'compacting' || pendingManualCompactions > 0)
      return;

    const barrier = phase.kind === 'failed' ? phase.failedAtExternalEventId : lastProcessedEventId;
    if (eventId <= barrier) return;

    if (tier === 'direct_primary') {
      void fireTurn();
      return;
    }

    const senderId = extractProbeSenderId(event);
    if (phase.kind === 'failed' || phase.kind === 'idle') {
      enterDebounce(senderId, event.receivedAtMs);
      return;
    }

    if (senderId === phase.triggerSenderId) {
      const nextLatestMs = Math.max(phase.triggerLatestMs, event.receivedAtMs);
      scheduleDebounce({ ...phase, triggerLatestMs: nextLatestMs }, Date.now());
    }
  };

  const onTyping = (userId: string, isBot?: boolean): void => {
    if (!started || phase.kind !== 'debouncing') return;
    if (userId === botUserId || blockedUserIds.has(userId) || isBot === true) return;
    if (phase.triggerSenderId !== undefined && userId !== phase.triggerSenderId) return;
    const nowMs = Date.now();
    scheduleDebounce({ ...phase, lastTypingMs: nowMs }, nowMs);
  };

  const dispose = async (): Promise<void> => {
    setPhase({ kind: 'disposed' });
    try {
      await agentSession.dispose();
    } finally {
      await inFlightTurn;
    }
  };

  return {
    chatId,
    start,
    onEvent,
    onTyping,
    dispose,
  };
};
