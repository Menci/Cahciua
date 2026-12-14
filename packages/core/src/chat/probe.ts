import type { ActiveSubagentInfo, ContextPass, ImageDescriber, ProbeLogRecord, StoredChatEvent } from '@cahciua/contracts';
import type { ProbeStore } from '@cahciua/db';
import { callLlm } from '@cahciua/llm';
import type { Logger } from '@guiiai/logg';

import type { ActiveTaskInfo } from '../background-task';
import type { ResolvedChatConfig } from '../config/config';
import { buildContextWithImageBudget, buildFlattenedParts } from '../context';
import type { ContextBuildParams } from '../context';
import { renderProbeLateBindingPrompt, renderProbeSystemPrompt } from '../prompt';
import { createDecideTool, extractDecideResult, toToolSchema } from '../tools';

const PROBE_TOOL_SCHEMAS = [toToolSchema(createDecideTool())];

export type ProbeOutcome =
  | { lastFedEventId: number; activated: false }
  | { lastFedEventId: number; activated: true; action: 'send_message' | 'any'; reason: string };

/**
 * Pairs `frozenCheckpoints` (from `probe_logs`) with `imageBudget.strategy: 'batch'`
 * so prior Probe prefixes stay byte-immutable for KV prompt caching between
 * image-budget batch boundaries while edits/deletes within the same checkpoint
 * bucket fold in place.
 */
export const runProbe = async (params: {
  chatId: string;
  channelName: string;
  chatConfig: ResolvedChatConfig;
  events: readonly StoredChatEvent[];
  frozenCheckpoints: readonly number[];
  summary?: string;
  buildParams: ContextBuildParams;
  describeImage?: ImageDescriber;
  passes?: readonly ContextPass[];
  timeNow: string;
  nowMs?: number;
  activeBackgroundTasks: ActiveTaskInfo[];
  activeSubagents: ActiveSubagentInfo[];
  lastProcessedEventId: number;
  probeStore: ProbeStore;
  isDisposed?: () => boolean;
  log: Logger;
}): Promise<ProbeOutcome> => {
  params.log.withFields({
    chatId: params.chatId,
    lastProcessedEventId: params.lastProcessedEventId,
  }).log('Running probe');

  const { segments, lastFedEventId } = await buildContextWithImageBudget(params.events, params.buildParams, {
    frozenCheckpoints: params.frozenCheckpoints,
    ...(params.passes ? { passes: params.passes } : {}),
    imageBudget: {
      maxImagesAllowed: params.chatConfig.probe.model.maxImagesAllowed,
      ...(params.describeImage ? { describeImage: params.describeImage } : {}),
      strategy: 'batch',
    },
  });

  const historyParts = buildFlattenedParts(segments, params.chatConfig.compaction.maxContextEstTokens, params.summary);
  if (!historyParts) throw new Error('probe context is empty');

  const system = await renderProbeSystemPrompt({
    currentChannel: params.channelName,
    modelName: params.chatConfig.probe.model.model,
    chatId: params.chatId,
    systemFiles: params.chatConfig.systemFiles,
  });

  const lateBinding = await renderProbeLateBindingPrompt({
    timeNow: params.timeNow,
    ...(params.nowMs !== undefined ? { nowMs: params.nowMs } : {}),
    activeBackgroundTasks: params.activeBackgroundTasks,
    activeSubagents: params.activeSubagents,
  });

  const requestedAtMs = Date.now();
  const result = await callLlm({
    endpoint: params.chatConfig.probe.model,
    system,
    userParts: [...historyParts, { kind: 'text', text: lateBinding }],
    tools: PROBE_TOOL_SCHEMAS,
    forceToolChoice: { name: 'decide' },
    log: params.log,
    label: `probe:${params.chatId}`,
    dumpId: `${params.chatId}.probe`,
  });

  const decision = extractDecideResult(result.toolCalls);
  const loggedDecision: ProbeLogRecord['decision'] = decision?.should_act
    ?? (result.forceApplied ? 'invalid' : 'no_action');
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
