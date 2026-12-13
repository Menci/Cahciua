import type { ContextPass, ProbeLogRecord, StoredChatEvent } from '@cahciua/contracts';
import type { ProbeStore } from '@cahciua/db';
import { callLlm } from '@cahciua/llm';
import type { ConversationEntry, InputMessage } from '@cahciua/llm';
import type { Logger } from '@guiiai/logg';

import type { ActiveTaskInfo } from '../background-task/types';
import type { ResolvedChatConfig } from '../config/config';
import { buildContext, buildFlattenedEntries } from '../context';
import type { ContextBuildParams } from '../context';
import { renderProbeLateBindingPrompt, renderProbeSystemPrompt } from '../prompt';
import { createDecideTool, extractDecideResult, toToolSchema } from '../tools';

const PROBE_TOOL_SCHEMAS = [toToolSchema(createDecideTool())];

export type ProbeOutcome =
  | { lastFedEventId: number; activated: false }
  | { lastFedEventId: number; activated: true; action: 'send_message' | 'any'; reason: string };

/**
 * Uses `frozenCheckpoints` from `probe_logs` so prior Probe history stays
 * byte-immutable for Anthropic 1h prompt caching while same-batch edits/deletes
 * fold in place.
 */
export const runProbe = async (params: {
  chatId: string;
  channelName: string;
  chatTitle?: string;
  chatConfig: ResolvedChatConfig;
  events: readonly StoredChatEvent[];
  frozenCheckpoints: readonly number[];
  summary?: string;
  buildParams: ContextBuildParams;
  passes?: readonly ContextPass[];
  timeNow: string;
  activeBackgroundTasks: ActiveTaskInfo[];
  lastProcessedEventId: number;
  probeStore: ProbeStore;
  isDisposed?: () => boolean;
  log: Logger;
}): Promise<ProbeOutcome> => {
  params.log.withFields({
    chatId: params.chatId,
    lastProcessedEventId: params.lastProcessedEventId,
  }).log('Running probe');

  const { segments, lastFedEventId } = buildContext(params.events, params.buildParams, {
    frozenCheckpoints: params.frozenCheckpoints,
    ...(params.passes ? { passes: params.passes } : {}),
  });

  const historyMsg = buildFlattenedEntries(segments, params.chatConfig.compaction.maxContextEstTokens, params.summary);
  if (!historyMsg) throw new Error('probe context is empty');

  const system = await renderProbeSystemPrompt({
    currentChannel: params.channelName,
    modelName: params.chatConfig.probe.model.model,
    chatId: params.chatId,
    chatTitle: params.chatTitle,
    systemFiles: params.chatConfig.systemFiles,
  });

  const lateBinding = await renderProbeLateBindingPrompt({
    timeNow: params.timeNow,
    activeBackgroundTasks: params.activeBackgroundTasks,
  });
  const entries: ConversationEntry[] = [
    historyMsg,
    { kind: 'message', role: 'user', parts: [{ kind: 'text', text: lateBinding }] } satisfies InputMessage,
  ];

  const requestedAtMs = Date.now();
  const result = await callLlm(
    {
      ...params.chatConfig.probe.model,
      forceToolChoice: { name: 'decide' as const },
    },
    entries,
    system,
    PROBE_TOOL_SCHEMAS,
    {
      log: params.log,
      label: `probe:${params.chatId}`,
      dumpId: `${params.chatId}.probe`,
      maxImagesAllowed: params.chatConfig.probe.model.maxImagesAllowed,
    },
  );

  const decision = extractDecideResult(result.entries);
  const loggedDecision: ProbeLogRecord['decision'] = decision?.should_act
    ?? (result.forceApplied !== false ? 'invalid' : 'no_action');
  const activated = decision !== null && decision.should_act !== 'no_action';

  params.log.withFields({
    chatId: params.chatId,
    decision: loggedDecision,
    shouldAct: activated,
    reason: decision?.reason,
  }).log('Probe result');

  if (!params.isDisposed?.()) {
    params.probeStore.persistLog({
      requestedAtMs,
      fedUpToEventId: lastFedEventId,
      decision: loggedDecision,
      ...(decision?.reason ? { reason: decision.reason } : {}),
      modelName: params.chatConfig.probe.model.model,
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
      cacheReadTokens: result.usage.cacheReadTokens,
      cacheWriteTokens: result.usage.cacheWriteTokens,
      createdAt: Date.now(),
    });
  }

  if (!decision || decision.should_act === 'no_action')
    return { lastFedEventId, activated: false };

  return { lastFedEventId, activated: true, action: decision.should_act, reason: decision.reason };
};
