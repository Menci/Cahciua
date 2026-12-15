import { retryProviderCall } from '@cahciua/agent';
import { applyPromptMediaBudget } from '@cahciua/context';
import { countPromptImages } from '@cahciua/contracts';
import type {
  ActiveSubagentInfo,
  ChatWindowRecord,
  ProbeDecisionKind,
  RunningBackgroundTaskSummary,
  TokenUsage,
} from '@cahciua/contracts';
import { callLlm } from '@cahciua/llm';
import { renderProbeVolatileTail } from '@cahciua/prompts';

import { reduceChatWindow, renderChatWindowPrompt } from './window-prompt';
import type { ChatEnv } from '../env';

export interface RunProbeParams {
  readonly env: ChatEnv;
  readonly systemPrompt: string;
  readonly window: ChatWindowRecord;
  readonly activeTasks: readonly RunningBackgroundTaskSummary[];
  readonly activeSubagents: readonly ActiveSubagentInfo[];
  readonly signal?: AbortSignal;
}

export interface ProbeOutcome {
  readonly decision: ProbeDecisionKind;
  readonly reason?: string;
  readonly fedUpToEventId: number;
  readonly usage: TokenUsage;
}

const FENCED_JSON_PATTERN = /^```(?:json)?\s*([\s\S]*?)\s*```$/i;

const parseProbeResponse = (rawText: string): { decision: ProbeDecisionKind; reason?: string } => {
  const trimmed = rawText.trim();
  const unfenced = FENCED_JSON_PATTERN.exec(trimmed)?.[1]?.trim() ?? trimmed;

  const tryParse = (candidate: string): { decision: ProbeDecisionKind; reason?: string } | null => {
    try {
      const parsed = JSON.parse(candidate) as { act?: unknown; reason?: unknown };
      if (typeof parsed !== 'object' || parsed === null || typeof parsed.act !== 'boolean')
        return null;
      const reason = typeof parsed.reason === 'string' && parsed.reason.trim().length > 0
        ? parsed.reason.trim()
        : undefined;
      return {
        decision: parsed.act ? 'act' : 'no_action',
        ...(reason ? { reason } : {}),
      };
    } catch {
      return null;
    }
  };

  const direct = tryParse(unfenced);
  if (direct) return direct;

  // Recover a JSON object wrapped in brief leading/trailing prose.
  const firstBrace = unfenced.indexOf('{');
  const lastBrace = unfenced.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    const sliced = tryParse(unfenced.slice(firstBrace, lastBrace + 1));
    if (sliced) return sliced;
  }

  return {
    decision: 'invalid',
    reason: trimmed.length > 0 ? trimmed.slice(0, 200) : 'empty probe response',
  };
};

/**
 * Stateless Probe evaluation returning a binary JSON decision (`act | no_action`).
 * Uses strided `'batch'` image budgeting and integer `windowEpochId` checkpoints
 * to preserve KV-cache prefixes across consecutive checks.
 */
export const runProbe = async (params: RunProbeParams): Promise<ProbeOutcome> => {
  const { env, systemPrompt, window, activeTasks, activeSubagents, signal } = params;
  const log = env.logger.withContext('probe');
  const requestedAtMs = Date.now();
  const checkpoints = env.stores.probe.loadCheckpoints(window.windowEpochId);

  const timeline = reduceChatWindow({
    env,
    cursorEventId: window.cursorEventId,
    frozenCheckpoints: checkpoints,
  });

  const volatileTail = await renderProbeVolatileTail({
    nowMs: requestedAtMs,
    utcOffsetMin: -new Date(requestedAtMs).getTimezoneOffset(),
    activeTasks,
    activeSubagents,
  });

  const stickerPacks = env.stores.window.ensureStickerPacksSnapshot(
    () => env.services.stickerPacks.buildWindowSnapshot(env.chatId),
  );

  let prompt = renderChatWindowPrompt(env, timeline, {
    ...(window.summary ? { summary: window.summary } : {}),
    stickerPacks,
    volatileTail,
  });

  const probeModel = env.config.probe.model;
  if (probeModel.maxImagesAllowed !== undefined && countPromptImages(prompt) > 0) {
    if (!env.describeImage)
      throw new Error(`Chat ${env.chatId}: describeImage is required when probe.model sets maxImagesAllowed`);
    prompt = await applyPromptMediaBudget(prompt, {
      maxImagesAllowed: probeModel.maxImagesAllowed,
      strategy: 'batch',
      describeImage: env.describeImage,
      signal,
    });
  }

  signal?.throwIfAborted();
  const res = await retryProviderCall(
    () => callLlm({
      endpoint: probeModel,
      system: systemPrompt,
      prompt,
      signal,
      logger: env.logger,
      label: 'probe',
      dumpId: `${env.chatId}-probe-${requestedAtMs}`,
      promptCacheKey: `${env.chatId}:probe`,
    }),
    { signal, logger: log, label: 'probe' },
  );
  signal?.throwIfAborted();

  const parsed = parseProbeResponse(res.text);
  const fedUpToEventId = timeline.lastCursor;

  if (fedUpToEventId > 0) {
    env.stores.probe.persistLog({
      windowEpochId: window.windowEpochId,
      requestedAtMs,
      fedUpToEventId,
      decision: parsed.decision,
      ...(parsed.reason ? { reason: parsed.reason } : {}),
      modelName: probeModel.model,
      inputTokens: res.usage.inputTokens,
      outputTokens: res.usage.outputTokens,
      cacheReadTokens: res.usage.cacheReadTokens,
      cacheWriteTokens: res.usage.cacheWriteTokens,
      createdAt: Date.now(),
    });
  }

  log.withFields({
    decision: parsed.decision,
    ...(parsed.reason ? { reason: parsed.reason } : {}),
    fedUpTo: fedUpToEventId,
    model: probeModel.model,
    ms: Date.now() - requestedAtMs,
    in: res.usage.inputTokens,
    out: res.usage.outputTokens,
    ...(res.usage.cacheReadTokens > 0 ? { cacheRead: res.usage.cacheReadTokens } : {}),
  }).log('Probe decided');

  return {
    decision: parsed.decision,
    ...(parsed.reason ? { reason: parsed.reason } : {}),
    fedUpToEventId,
    usage: res.usage,
  };
};
