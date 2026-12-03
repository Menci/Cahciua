import type { Logger } from '@guiiai/logg';

import { composeContext, composeProbeContext, injectLateBindingPrompt, latestExternalEventMs, loopEndedWithoutSendMessage, wasToolLoopInterrupted } from './context';
import { renderLateBindingPrompt, renderSystemPrompt } from './prompt';
import type { createRunner } from './runner';
import { createDecideTool, extractDecideResult, toToolSchema } from './tools';
import type { CahciuaTool } from './tools';
import type { ProbeResponseV2, ResolvedChatConfig, TurnResponseV2 } from './types';
import type { ActiveTaskInfo } from '../background-task/types';
import { callLlm } from '../llm/call';
import type { RenderedContext } from '../rendering/types';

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
  runner: Pick<ReturnType<typeof createRunner>, 'runStepLoop'>;
  getLastProcessedMs: () => number;
  setLastProcessedMs: (value: number) => void;
  log: Logger;
}): Promise<void> => {
  const turnResponses = await params.loadTurnResponses(params.chatId, params.cursorMs);
  const primaryContext = composeContext(
    params.contextAtStart,
    turnResponses,
    params.chatConfig.compaction.maxContextEstTokens,
    params.chatConfig.primary.model.model,
    params.summary,
  );
  if (!primaryContext) return;

  params.log.withFields({
    chatId: params.chatId,
    entries: primaryContext.entries.length,
    estimatedTokens: primaryContext.estimatedTokens,
  }).log('Triggering LLM call');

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

  let typingInterval: ReturnType<typeof setInterval> | undefined;
  const sendTyping = (): void => {
    void params.sendTypingAction(params.chatId).catch(error =>
      params.log.withError(error).withFields({ chatId: params.chatId }).debug('Typing action failed'));
  };
  if (params.chatConfig.sendTypingAction) {
    sendTyping();
    typingInterval = setInterval(() => {
      sendTyping();
    }, 5000);
  }

  try {
    const system = await renderSystemPrompt({
      mode: 'primary',
      currentChannel: 'telegram',
      modelName: params.chatConfig.primary.model.model,
      chatId: params.chatId,
      chatTitle: params.getChatTitle(params.chatId),
      systemFiles: params.chatConfig.systemFiles,
    });
    injectLateBindingPrompt(primaryContext.entries, await renderLateBindingPrompt({
      mode: 'primary',
      timeNow,
      mustSendMessage,
      isInterrupted: interrupted,
      activeBackgroundTasks: backgroundTasks,
      ...(probeReason ? { probeReason } : {}),
    }));
    const tools = params.createTools();

    const persistStep = async (
      entries: TurnResponseV2['entries'],
      usage: Pick<TurnResponseV2, 'cacheReadTokens' | 'cacheWriteTokens' | 'inputTokens' | 'outputTokens'>,
      requestedAtMs: number,
    ): Promise<void> => {
      await params.persistTurnResponse(params.chatId, {
        requestedAtMs,
        entries,
        ...usage,
        modelName: params.chatConfig.primary.model.model,
      });
      params.setLastProcessedMs(requestedAtMs);
    };

    await params.runner.runStepLoop({
      chatId: params.chatId,
      entries: primaryContext.entries,
      system,
      tools,
      maxSteps: Infinity,
      maxImagesAllowed: params.chatConfig.primary.model.maxImagesAllowed,
      forceToolChoice: 'any',
      onStepComplete: persistStep,
      checkInterrupt: () =>
        params.currentContext() !== params.contextAtStart
        && latestExternalEventMs(params.currentContext(), params.getLastProcessedMs()) != null,
      log: params.log,
    });

    const latestTurnResponses = await params.loadTurnResponses(params.chatId, params.cursorMs);
    // A model that cannot force a tool has no way to be made to speak, so the
    // last-resort call would only burn a request and fail. Ending the turn is the
    // honest outcome.
    const canForce = (params.chatConfig.primary.model.forceToolChoiceSupport ?? 'full') !== 'none';
    if (mustSendMessage && canForce && loopEndedWithoutSendMessage(latestTurnResponses)) {
      params.log.withFields({ chatId: params.chatId }).log('Loop ended without send_message — running forced fallback');
      await params.runner.runStepLoop({
        chatId: params.chatId,
        entries: primaryContext.entries,
        system,
        tools,
        maxSteps: 1,
        maxImagesAllowed: params.chatConfig.primary.model.maxImagesAllowed,
        forceToolChoice: { name: 'send_message' },
        // The last-resort call is the one place a `reasoningDisabledOnly` model
        // trades reasoning for a guaranteed message.
        needsForcedOutput: true,
        onStepComplete: persistStep,
        checkInterrupt: () => false,
        log: params.log,
      });
    }
  } finally {
    if (typingInterval) clearInterval(typingInterval);
  }
};
