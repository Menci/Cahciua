import { retryProviderCall } from '@cahciua/agent';
import type {
  ActiveSubagentInfo,
  ChatWindowRecord,
  DecisionAnswer,
  ProbeDecisionKind,
  RunningBackgroundTaskSummary,
  TokenUsage,
} from '@cahciua/contracts';
import { callDecisions, callLlm, isDecisionEndpoint } from '@cahciua/llm';
import { renderProbeDecisionQuestions, renderProbeVolatileTail } from '@cahciua/prompts';

import { buildObserverPrompt } from './observer-context';
import type { ChatEnv } from '../env';

export interface RunProbeParams {
  readonly env: ChatEnv;
  readonly primaryModel: string;
  readonly systemPrompt: string;
  readonly window: ChatWindowRecord;
  readonly activeTasks: readonly RunningBackgroundTaskSummary[];
  readonly activeSubagents: readonly ActiveSubagentInfo[];
  readonly signal?: AbortSignal;
}

export interface ProbeOutcome {
  readonly decision: ProbeDecisionKind;
  readonly reason?: string;
  readonly encourageSticker?: boolean;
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

const fmtProb = (p: number): string => p.toFixed(2);

const requireAnswer = (answers: ReadonlyMap<string, DecisionAnswer>, name: string): DecisionAnswer => {
  const found = answers.get(name);
  if (!found) throw new Error(`Probe decision response missing required answer "${name}"`);
  return found;
};

const requirePredicateProbability = (answers: ReadonlyMap<string, DecisionAnswer>, name: string): number => {
  const answer = requireAnswer(answers, name);
  if (answer.type !== 'predicate')
    throw new Error(`Probe decision answer "${name}" expected type "predicate", got "${answer.type}"`);
  return answer.probability;
};

export interface ProbeDecisionThresholds {
  readonly spamModeration: number;
  readonly staySilentHardVeto: number;
  readonly staySilentAboutCeiling: number;
  readonly directlyAddressed: number;
  readonly directlyAddressedOtherCeiling: number;
  readonly addressedAndAboutAddr: number;
  readonly addressedAndAboutAbout: number;
  readonly continuingBotThread: number;
  readonly aboutThisChatbot: number;
  readonly aboutThisChatbotOtherCeiling: number;
  readonly pendingTask: number;
  readonly chatbotReplyExpected: number;
  readonly chatbotReplyExpectedStrong: number;
  readonly chatbotReplyExpectedOtherCeiling: number;
  readonly chatbotReplyExpectedSilentCeiling: number;
  readonly stickerConcreteCue: number;
  readonly stickerConcreteCueMoodFloor: number;
  readonly stickerMoodStrong: number;
}

// Calibrated via 5-fold CV on 369 historical group-chat contexts and a 319-sample stratified
// sticker-moment benchmark with gpt-6-luna-decisions.
// - `chatbotReplyExpected` uses a low threshold because calibrated group-chat base rates keep
//   implicit chime-in/reaction probabilities in the 0.03-0.15 band while silent turns cluster at 0.00-0.02;
//   gating only weak expectations (< `chatbotReplyExpectedStrong`) against high `directed_to_other_person`
//   suppresses 1-on-1 human banter without blocking multi-recipient messages that address both another user and the bot.
// - `stickerConcreteCue` + `stickerMoodStrong` never trigger `act` on their own; on already-active
//   conversational turns they emit a high-precision `encourageSticker` cue (0% tier-0 FPR on benchmark).
export const DEFAULT_PROBE_DECISION_THRESHOLDS: ProbeDecisionThresholds = {
  spamModeration: 0.80,
  staySilentHardVeto: 0.85,
  staySilentAboutCeiling: 0.50,
  directlyAddressed: 0.45,
  directlyAddressedOtherCeiling: 0.75,
  addressedAndAboutAddr: 0.30,
  addressedAndAboutAbout: 0.50,
  continuingBotThread: 0.50,
  aboutThisChatbot: 0.75,
  aboutThisChatbotOtherCeiling: 0.60,
  pendingTask: 0.50,
  chatbotReplyExpected: 0.03,
  chatbotReplyExpectedStrong: 0.25,
  chatbotReplyExpectedOtherCeiling: 0.80,
  chatbotReplyExpectedSilentCeiling: 0.75,
  stickerConcreteCue: 0.70,
  stickerConcreteCueMoodFloor: 0.75,
  stickerMoodStrong: 0.94,
};

/**
 * Deterministic policy combining pure binary TC0 probe predicate probabilities
 * into an `act | no_action` verdict, an optional advisory `encourageSticker`
 * flag, and a diagnostic reason for logs.
 */
export const evaluateProbeDecisions = (
  answers: ReadonlyMap<string, DecisionAnswer>,
  options: {
    readonly hasModeration: boolean;
    readonly thresholds?: ProbeDecisionThresholds;
  },
): { readonly decision: ProbeDecisionKind; readonly reason: string; readonly encourageSticker?: boolean } => {
  const t = options.thresholds ?? DEFAULT_PROBE_DECISION_THRESHOLDS;
  const refusals = [...answers.values()].filter(
    (a): a is Extract<DecisionAnswer, { type: 'refusal' }> => a.type === 'refusal',
  );
  if (refusals.length > 0) {
    if (options.hasModeration) {
      const spam = answers.get('spam_moderation_needed');
      if (spam?.type === 'predicate' && spam.probability >= t.spamModeration) {
        return {
          decision: 'act',
          reason: `Spam moderation needed (silent ban_spammer cleanup only; do not send a public reply unless an operational error occurs) [spam=${fmtProb(spam.probability)}, refused=${refusals.map(r => r.name).join(',')}]`,
        };
      }
    }
    const detail = refusals.map(r => (r.reason ? `${r.name}: ${r.reason}` : r.name)).join('; ');
    return {
      decision: 'no_action',
      reason: `Refused by decision model (${detail})`,
    };
  }

  const pAddr = requirePredicateProbability(answers, 'directly_addressed');
  const pCont = requirePredicateProbability(answers, 'continuing_bot_thread');
  const pAbout = requirePredicateProbability(answers, 'about_this_chatbot');
  const pExp = requirePredicateProbability(answers, 'chatbot_reply_expected');
  const pOther = requirePredicateProbability(answers, 'directed_to_other_person');
  const pTask = requirePredicateProbability(answers, 'pending_or_requested_task');
  const pSilent = requirePredicateProbability(answers, 'should_stay_silent');
  const pStickerMood = requirePredicateProbability(answers, 'sticker_moment_broad');
  const pStickerCue = requirePredicateProbability(answers, 'sticker_concrete_cue');
  const pSpam = options.hasModeration
    ? requirePredicateProbability(answers, 'spam_moderation_needed')
    : undefined;

  const metricsParts = [
    `addr=${fmtProb(pAddr)}`,
    `cont=${fmtProb(pCont)}`,
    `about=${fmtProb(pAbout)}`,
    `exp=${fmtProb(pExp)}`,
    `other=${fmtProb(pOther)}`,
    `task=${fmtProb(pTask)}`,
    `silent=${fmtProb(pSilent)}`,
    `mood=${fmtProb(pStickerMood)}`,
    `scue=${fmtProb(pStickerCue)}`,
    ...(pSpam !== undefined ? [`spam=${fmtProb(pSpam)}`] : []),
  ];
  const stats = `[${metricsParts.join(', ')}]`;

  const needsSpam = pSpam !== undefined && pSpam >= t.spamModeration;
  const hardSilent = pSilent >= t.staySilentHardVeto;

  const triggers: string[] = [];
  if (!hardSilent) {
    if (pTask >= t.pendingTask)
      triggers.push('pending task or follow-up');
    if (pAddr >= t.directlyAddressed && pOther < t.directlyAddressedOtherCeiling) {
      triggers.push('directly addressed');
    } else if (
      pAddr >= t.addressedAndAboutAddr
      && pAbout >= t.addressedAndAboutAbout
      && pOther < t.directlyAddressedOtherCeiling
      && pSilent < t.staySilentAboutCeiling
    ) {
      triggers.push('addressed via chatbot reference');
    }
    if (pCont >= t.continuingBotThread)
      triggers.push('continuing recent bot thread');
    if (
      pExp >= t.chatbotReplyExpectedStrong
      || (
        pExp >= t.chatbotReplyExpected
        && pOther < t.chatbotReplyExpectedOtherCeiling
        && pSilent < t.chatbotReplyExpectedSilentCeiling
      )
    ) {
      triggers.push('reply or reaction expected');
    }
    if (
      triggers.length === 0
      && pAbout >= t.aboutThisChatbot
      && pOther < t.aboutThisChatbotOtherCeiling
      && pSilent < t.staySilentAboutCeiling
    ) {
      triggers.push('conversation about this chatbot');
    }
  }

  const conversationalAct = triggers.length > 0;
  const encourageSticker = conversationalAct && (
    (pStickerCue >= t.stickerConcreteCue && pStickerMood >= t.stickerConcreteCueMoodFloor)
    || pStickerMood >= t.stickerMoodStrong
  );

  if (needsSpam && !conversationalAct) {
    return {
      decision: 'act',
      reason: `Spam moderation needed (silent ban_spammer cleanup only; do not send a public reply unless an operational error occurs) ${stats}`,
    };
  }
  if (needsSpam && conversationalAct) {
    return {
      decision: 'act',
      reason: `Spam moderation needed + ${triggers.join('; ')} ${stats}`,
      ...(encourageSticker ? { encourageSticker: true } : {}),
    };
  }
  if (conversationalAct) {
    return {
      decision: 'act',
      reason: `${triggers.join('; ')} ${stats}`,
      ...(encourageSticker ? { encourageSticker: true } : {}),
    };
  }
  if (hardSilent) {
    return {
      decision: 'no_action',
      reason: `Stay-silent veto ${stats}`,
    };
  }
  return {
    decision: 'no_action',
    reason: `No action trigger ${stats}`,
  };
};

/**
 * Stateless Probe evaluation dispatching between generative LLM binary JSON
 * (`LlmEndpoint`) and structured Decisions/SystemOne multi-question evaluation
 * (`DecisionEndpoint`) over the shared observer window prompt.
 */
export const runProbe = async (params: RunProbeParams): Promise<ProbeOutcome> => {
  const { env, primaryModel, systemPrompt, window, activeTasks, activeSubagents, signal } = params;
  const log = env.logger.withContext('probe');
  const requestedAtMs = Date.now();
  const probeModel = env.config.probe.model;
  const isDecisions = isDecisionEndpoint(probeModel);

  const volatileTail = await renderProbeVolatileTail({
    model: primaryModel,
    probeModel: probeModel.model,
    nowMs: requestedAtMs,
    utcOffsetMin: -new Date(requestedAtMs).getTimezoneOffset(),
    activeTasks,
    activeSubagents,
    mode: isDecisions ? 'decisions' : 'llm',
  });

  const { prompt, lastCursor: fedUpToEventId } = await buildObserverPrompt({
    env,
    window,
    volatileTail,
    maxImagesAllowed: probeModel.images?.maxCount,
    roleLabel: 'probe',
    signal,
  });

  signal?.throwIfAborted();

  let parsed: { decision: ProbeDecisionKind; reason?: string; encourageSticker?: boolean };
  let usage: TokenUsage;

  if (isDecisions) {
    const questions = await renderProbeDecisionQuestions({
      model: primaryModel,
      probeModel: probeModel.model,
      hasModeration: env.config.tools.banSpammer,
    });
    const res = await retryProviderCall(
      () => callDecisions({
        endpoint: probeModel,
        system: systemPrompt,
        prompt,
        questions,
        signal,
        logger: env.logger,
        label: 'probe',
        dumpId: `${env.chatId}-probe-${requestedAtMs}`,
        promptCacheKey: `${env.chatId}:probe`,
      }),
      { signal, logger: log, label: 'probe' },
    );
    signal?.throwIfAborted();
    parsed = evaluateProbeDecisions(res.answers, {
      hasModeration: env.config.tools.banSpammer,
    });
    usage = res.usage;
  } else {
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
    parsed = parseProbeResponse(res.text);
    usage = res.usage;
  }

  if (fedUpToEventId > 0) {
    env.stores.probe.persistLog({
      windowEpochId: window.windowEpochId,
      requestedAtMs,
      fedUpToEventId,
      decision: parsed.decision,
      ...(parsed.reason ? { reason: parsed.reason } : {}),
      modelName: probeModel.model,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
      createdAt: Date.now(),
    });
  }

  log.withFields({
    decision: parsed.decision,
    ...(parsed.encourageSticker ? { encourageSticker: true } : {}),
    ...(parsed.reason ? { reason: parsed.reason } : {}),
    fedUpTo: fedUpToEventId,
    model: probeModel.model,
    ms: Date.now() - requestedAtMs,
    in: usage.inputTokens,
    out: usage.outputTokens,
    ...(usage.cacheReadTokens > 0 ? { cacheRead: usage.cacheReadTokens } : {}),
  }).log('Probe decided');

  return {
    decision: parsed.decision,
    ...(parsed.reason ? { reason: parsed.reason } : {}),
    ...(parsed.encourageSticker ? { encourageSticker: true } : {}),
    fedUpToEventId,
    usage,
  };
};
