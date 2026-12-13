import type { Logger } from '@guiiai/logg';
import { effect } from 'alien-signals';

import { composeProbeContext, injectLateBindingPrompt, latestExternalEventMs, wasToolLoopInterrupted } from './context';
import type { PrimarySession, PrimaryTurnDelta } from './primary';
import { renderLateBindingPrompt, renderSystemPrompt } from './prompt';
import { createDecideTool, extractDecideResult, toToolSchema } from './tools';
import type { CahciuaTool } from './tools';
import type { ProbeResponseV2, ResolvedChatConfig, TurnResponseV2 } from './types';
import type { ActiveTaskInfo } from '../background-task/types';
import { callLlm } from '../llm/call';
import type { PrimaryDeltaResult, PrimaryWatermark, RenderedContext } from '../rendering';

const localTimeNow = (): string => {
  const now = new Date();
  const offset = -now.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const pad = (value: number): string => String(Math.abs(value)).padStart(2, '0');
  const timezone = `${sign}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 19);
  return `${local}${timezone}`;
};

const createTypingController = (
  enabled: boolean,
  chatId: string,
  sendTypingAction: (chatId: string) => Promise<void>,
  log: Logger,
) => {
  let interval: ReturnType<typeof setInterval> | undefined;
  let active = false;

  const fire = (): void => {
    void sendTypingAction(chatId).catch(error =>
      log.withError(error).withFields({ chatId }).debug('Typing action failed'));
  };

  const start = (): void => {
    if (!enabled || active) return;
    active = true;
    fire();
    interval = setInterval(fire, 5_000);
  };

  const pause = (): void => {
    if (!active) return;
    active = false;
    if (interval) {
      clearInterval(interval);
      interval = undefined;
    }
  };

  const resume = (): void => {
    start();
  };

  const stop = (): void => {
    pause();
  };

  return { start, pause, resume, stop };
};

const fallbackPrimaryDelta = (rc: RenderedContext, after: PrimaryWatermark): PrimaryTurnDelta => {
  const newer = rc.filter(seg => !seg.isSelfSent && seg.receivedAtMs > after.lastFedEventMs);
  const maxMs = rc.reduce((acc, seg) => Math.max(acc, seg.receivedAtMs), after.lastFedEventMs);
  return {
    pieces: newer.flatMap(seg => seg.content),
    watermark: {
      lastFedEventId: after.lastFedEventId + newer.length,
      lastFedEventMs: maxMs,
    },
    hasExternalContent: newer.some(seg => !seg.isMyself),
  };
};

export const executeWakeup = async (params: {
  chatId: string;
  chatConfig: ResolvedChatConfig;
  contextAtStart: RenderedContext;
  currentContext: () => RenderedContext;
  cursorMs?: number;
  summary?: string;
  loadTurnResponses: (chatId: string, afterMs?: number) => Promise<TurnResponseV2[]>;
  persistTurnResponse: (chatId: string, response: TurnResponseV2) => Promise<void>;
  persistProbeResponse: (chatId: string, response: ProbeResponseV2) => Promise<void>;
  loadLastActivatedProbe: (chatId: string) => Promise<ProbeResponseV2 | null>;
  getChatTitle: (chatId: string) => string | undefined;
  getActiveBackgroundTasks: (chatId: string) => ActiveTaskInfo[];
  sendTypingAction: (chatId: string) => Promise<void>;
  createTools: () => CahciuaTool[];
  primarySession: PrimarySession;
  getPrimaryDelta?: (chatId: string, after: PrimaryWatermark) => PrimaryDeltaResult;
  getLastProcessedMs: () => number;
  setLastProcessedMs: (value: number) => void;
  log: Logger;
}): Promise<void> => {
  const turnResponses = await params.loadTurnResponses(params.chatId, params.cursorMs);
  if (params.contextAtStart.length === 0 && !params.summary) return;

  const interrupted = wasToolLoopInterrupted(turnResponses);
  const backgroundTasks = params.getActiveBackgroundTasks(params.chatId);
  const timeNow = localTimeNow();
  let activationAction: 'send_message' | 'any';
  let probeReason: string | undefined;

  if (!interrupted) {
    params.log.withFields({
      chatId: params.chatId,
      lastProcessedMs: params.getLastProcessedMs(),
    }).log('Running probe');
    const probeContext = composeProbeContext(
      params.contextAtStart,
      turnResponses,
      params.chatConfig.compaction.maxContextEstTokens,
      params.summary,
    );
    if (!probeContext) return;

    const system = await renderSystemPrompt({
      mode: 'probe',
      currentChannel: 'telegram',
      modelName: params.chatConfig.probe.model.model,
      chatId: params.chatId,
      chatTitle: params.getChatTitle(params.chatId),
      systemFiles: params.chatConfig.systemFiles,
    });
    const entries = [...probeContext.entries];
    injectLateBindingPrompt(entries, await renderLateBindingPrompt({
      mode: 'probe',
      timeNow,
      activeBackgroundTasks: backgroundTasks,
    }));

    const decideTool = createDecideTool();
    const probeSupport = params.chatConfig.probe.model.forceToolChoiceSupport ?? 'full';
    // Only constrain probe when the model supports forced tool choice without
    // giving up reasoning; otherwise rely on the prompt and treat a response
    // without a `decide` call as `no_action`.
    const forceProbeTool = probeSupport === 'full' || probeSupport === 'anyToolOnly';
    const requestedAtMs = Date.now();
    const result = await callLlm(
      {
        ...params.chatConfig.probe.model,
        ...(forceProbeTool ? { forceToolChoice: { name: 'decide' as const } } : {}),
      },
      entries,
      system,
      [decideTool].map(toToolSchema),
      {
        log: params.log,
        label: `probe:${params.chatId}`,
        dumpId: `${params.chatId}.probe`,
        maxImagesAllowed: params.chatConfig.probe.model.maxImagesAllowed,
      },
    );
    const decision = extractDecideResult(result.entries);
    const effectiveDecision = decision?.should_act ?? (forceProbeTool ? null : 'no_action');
    const chosenAction = decision && decision.should_act !== 'no_action' ? decision.should_act : null;
    const activated = chosenAction !== null;
    params.log.withFields({
      chatId: params.chatId,
      decision: effectiveDecision,
      shouldAct: activated,
      reason: decision?.reason,
    }).log('Probe result');
    await params.persistProbeResponse(params.chatId, {
      requestedAtMs,
      entries: result.entries,
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
      cacheReadTokens: result.usage.cacheReadTokens,
      cacheWriteTokens: result.usage.cacheWriteTokens,
      modelName: params.chatConfig.probe.model.model,
      isActivated: activated,
      createdAt: Date.now(),
    });
    params.setLastProcessedMs(requestedAtMs);
    if (!chosenAction || !decision) return;
    activationAction = chosenAction;
    probeReason = decision.reason;
  } else {
    // An interrupted loop skips probe, so recover the action mode chosen when
    // this chain originally woke up.
    const priorProbe = await params.loadLastActivatedProbe(params.chatId);
    const priorDecision = priorProbe ? extractDecideResult(priorProbe.entries) : null;
    activationAction = priorDecision?.should_act === 'any' ? 'any' : 'send_message';
  }
  const mustSendMessage = activationAction === 'send_message';

  const computeDelta = (rc: RenderedContext, watermark: PrimaryWatermark): PrimaryTurnDelta => {
    if (params.getPrimaryDelta) {
      const result = params.getPrimaryDelta(params.chatId, watermark);
      return {
        pieces: result.pieces,
        watermark: result.nextWatermark,
        hasExternalContent: result.hasExternalEvents,
      };
    }
    return fallbackPrimaryDelta(rc, watermark);
  };

  const typing = createTypingController(
    params.chatConfig.sendTypingAction,
    params.chatId,
    params.sendTypingAction,
    params.log,
  );
  typing.start();

  let disposeSteerEffect: (() => void) | undefined;
  let steerStopped = false;

  try {
    const systemPrompt = await renderSystemPrompt({
      mode: 'primary',
      currentChannel: 'telegram',
      modelName: params.primarySession.modelDisplayName,
      chatId: params.chatId,
      chatTitle: params.getChatTitle(params.chatId),
      systemFiles: params.chatConfig.systemFiles,
    });
    const envelopeText = await renderLateBindingPrompt({
      mode: 'primary',
      timeNow,
      mustSendMessage,
      isInterrupted: interrupted,
      activeBackgroundTasks: backgroundTasks,
      ...(probeReason ? { probeReason } : {}),
    });
    const tools = params.createTools();
    const initialDelta = computeDelta(params.contextAtStart, params.primarySession.getWatermark());
    const compactionCursorMs = params.cursorMs ?? 0;

    params.log.withFields({
      chatId: params.chatId,
      adapter: params.primarySession.adapterKind,
      model: params.primarySession.modelDisplayName,
      deltaPieces: initialDelta.pieces.length,
    }).log('Triggering primary turn');

    // For steering-capable adapters (ACP), observe live RC updates while the
    // turn is running and forward newly arrived external messages via steer().
    if (params.primarySession.supportsSteering && params.primarySession.steer) {
      const steerFn = params.primarySession.steer;
      let lastSeenRc = params.currentContext();
      let steeringInFlight = false;
      let steerQueued = false;

      const drainSteer = async (): Promise<void> => {
        if (steeringInFlight || steerStopped) return;
        steeringInFlight = true;
        try {
          while (!steerStopped) {
            steerQueued = false;
            const latestRc = params.currentContext();
            const delta = computeDelta(latestRc, params.primarySession.getWatermark());
            if (delta.hasExternalContent) {
              const accepted = await steerFn(delta);
              if (accepted) {
                params.setLastProcessedMs(
                  Math.max(params.getLastProcessedMs(), delta.watermark.lastFedEventMs),
                );
              }
            }
            if (!steerQueued) break;
          }
        } catch (error) {
          params.log.withError(error).withFields({ chatId: params.chatId }).warn('Failed to steer active primary turn');
        } finally {
          steeringInFlight = false;
        }
      };

      disposeSteerEffect = effect(() => {
        const latestRc = params.currentContext();
        if (latestRc === lastSeenRc || steerStopped) return;
        lastSeenRc = latestRc;
        if (steeringInFlight) {
          steerQueued = true;
          return;
        }
        void drainSteer();
      });
    }

    await params.primarySession.runTurn({
      systemPrompt,
      tools,
      delta: initialDelta,
      envelopeText,
      compactionCursorMs,
      getSeedContext: async () => ({
        summary: params.summary,
        rc: params.contextAtStart,
        turnResponses,
        watermark: initialDelta.watermark,
        compactionCursorMs,
      }),
      hooks: {
        onToolStart: () => { typing.resume(); },
        onSendMessageCompleted: stillWorking => {
          if (!stillWorking) typing.pause();
        },
        checkInterrupt: () =>
          params.currentContext() !== params.contextAtStart
          && latestExternalEventMs(params.currentContext(), params.getLastProcessedMs()) != null,
        persistTurnResponse: tr => params.persistTurnResponse(params.chatId, tr),
        onProcessedAt: timestampMs => {
          params.setLastProcessedMs(Math.max(params.getLastProcessedMs(), timestampMs));
        },
      },
    });
  } finally {
    steerStopped = true;
    disposeSteerEffect?.();
    typing.stop();
  }
};
