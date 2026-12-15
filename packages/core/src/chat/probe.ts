import type { ActiveSubagentInfo, ContextPass, ImageDescriber, ProbeLogRecord, StoredChatEvent } from '@cahciua/contracts';
import type { ProbeStore } from '@cahciua/db';
import { callLlm } from '@cahciua/llm';
import type { Logger } from '@guiiai/logg';

import type { ActiveTaskInfo } from '../background-task';
import type { ResolvedChatConfig } from '../config/config';
import { buildContextWithImageBudget, flattenHistory, pieceToInputPart } from '../context';
import type { ContextBuildParams } from '../context';
import { renderProbeLateBindingPrompt, renderProbeSystemPrompt } from '../prompt';
import { createDecideTool, extractDecideResult, toToolSchema } from '../tools';

const PROBE_TOOL_SCHEMAS = [toToolSchema(createDecideTool())];

const PROBE_SAFETY_CEILING_FACTOR = 1.25;

export type ProbeOutcome =
  | { lastFedEventId: number; inputTokens: number; activated: false }
  | { lastFedEventId: number; inputTokens: number; activated: true; action: 'send_message' | 'any'; reason: string };

/**
 * Pairs `frozenCheckpoints` (from `probe_logs`), `imageBudget.strategy: 'batch'`,
 * `PROBE_SAFETY_CEILING_FACTOR` headroom, and a per-chat `promptCacheKey` so
 * prior Probe prefixes stay byte-immutable for KV prompt caching between
 * image-budget batch boundaries within the safety ceiling, while same-bucket
 * mutations fold in place.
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

  const system = await renderProbeSystemPrompt({
    currentChannel: params.channelName,
    modelName: params.chatConfig.probe.model.model,
    chatId: params.chatId,
    systemFiles: params.chatConfig.systemFiles,
    hasModeration: params.chatConfig.tools.banSpammer,
  });

  const lateBinding = await renderProbeLateBindingPrompt({
    timeNow: params.timeNow,
    ...(params.nowMs !== undefined ? { nowMs: params.nowMs } : {}),
    activeBackgroundTasks: params.activeBackgroundTasks,
    activeSubagents: params.activeSubagents,
  });

  // Allow headroom above `maxContextEstTokens` so crossing the compaction
  // threshold does not front-truncate messages (shifting the KV-cache prefix on
  // every new message) before post-probe compaction advances the window.
  const probeSafetyCeiling = Math.ceil(params.chatConfig.compaction.maxContextEstTokens * PROBE_SAFETY_CEILING_FACTOR);
  const flattened = await flattenHistory(segments, {
    ...(params.summary ? { summary: params.summary } : {}),
    maxTokens: probeSafetyCeiling,
    trailer: lateBinding,
  });
  if (!flattened.hasHistory) throw new Error('probe context is empty');

  const requestedAtMs = Date.now();
  const result = await callLlm({
    endpoint: params.chatConfig.probe.model,
    system,
    userParts: flattened.pieces.map(pieceToInputPart),
    tools: PROBE_TOOL_SCHEMAS,
    forceToolChoice: { name: 'decide' },
    log: params.log,
    label: `probe:${params.chatId}`,
    dumpId: `${params.chatId}.probe`,
    promptCacheKey: `cahciua:${params.chatId}:probe`,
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
    return { lastFedEventId, inputTokens: result.usage.inputTokens, activated: false };

  return {
    lastFedEventId,
    inputTokens: result.usage.inputTokens,
    activated: true,
    action: decision.should_act,
    reason: decision.reason,
  };
};
