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

const requireChoiceAnswer = (
  answers: ReadonlyMap<string, DecisionAnswer>,
  name: string,
): Extract<DecisionAnswer, { type: 'choice' }> => {
  const answer = requireAnswer(answers, name);
  if (answer.type !== 'choice')
    throw new Error(`Probe decision answer "${name}" expected type "choice", got "${answer.type}"`);
  return answer;
};

const requireScoreAnswer = (
  answers: ReadonlyMap<string, DecisionAnswer>,
  name: string,
): Extract<DecisionAnswer, { type: 'score' }> => {
  const answer = requireAnswer(answers, name);
  if (answer.type !== 'score')
    throw new Error(`Probe decision answer "${name}" expected type "score", got "${answer.type}"`);
  return answer;
};

export interface ProbeDecisionThresholds {
  readonly spamModeration: number;
  readonly staySilentHardVeto: number;
  readonly staySilentAboutCeiling: number;
  readonly staySilentChimeInCeiling: number;
  readonly directlyAddressed: number;
  readonly directlyAddressedChatbotProb: number;
  readonly aboutThisChatbot: number;
  readonly otherHumanVeto: number;
  readonly pendingTask: number;
  readonly expectedChatbot: number;
  readonly chimeInHighProb: number;
}

export const DEFAULT_PROBE_DECISION_THRESHOLDS: ProbeDecisionThresholds = {
  spamModeration: 0.70,
  staySilentHardVeto: 0.70,
  staySilentAboutCeiling: 0.50,
  staySilentChimeInCeiling: 0.45,
  directlyAddressed: 0.55,
  directlyAddressedChatbotProb: 0.35,
  aboutThisChatbot: 0.70,
  otherHumanVeto: 0.55,
  pendingTask: 0.60,
  expectedChatbot: 0.55,
  chimeInHighProb: 0.55,
};

/**
 * Deterministic policy combining TC0-decidable probe question probabilities into
 * a binary `act | no_action` verdict plus an informative diagnostic reason.
 */
export const evaluateProbeDecisions = (
  answers: ReadonlyMap<string, DecisionAnswer>,
  options: {
    readonly hasModeration: boolean;
    readonly thresholds?: ProbeDecisionThresholds;
  },
): { readonly decision: ProbeDecisionKind; readonly reason: string } => {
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
  const pAbout = requirePredicateProbability(answers, 'about_this_chatbot');
  const responder = requireChoiceAnswer(answers, 'expected_responder');
  const pTask = requirePredicateProbability(answers, 'pending_or_requested_task');
  const pSilent = requirePredicateProbability(answers, 'should_stay_silent');
  const chimeIn = requireScoreAnswer(answers, 'chiming_in_value');
  const pSpam = options.hasModeration
    ? requirePredicateProbability(answers, 'spam_moderation_needed')
    : undefined;

  const pRespChatbot = responder.probabilities.chatbot ?? 0;
  const pRespOtherHuman = responder.probabilities.other_human ?? 0;
  const pRespTop = responder.probabilities[responder.choice] ?? responder.confidence ?? 0;
  const highLevel = chimeIn.probabilities.find(l => l.label === 'high');
  const pHigh = highLevel?.probability ?? 0;
  const topChimeLevel = chimeIn.probabilities.reduce(
    (best, cur) => (cur.probability > best.probability ? cur : best),
    chimeIn.probabilities[0] ?? { value: 0, label: 'none', probability: 0 },
  );

  const metricsParts = [
    `addr=${fmtProb(pAddr)}`,
    `about=${fmtProb(pAbout)}`,
    `resp=${responder.choice}(${fmtProb(pRespTop)})`,
    `task=${fmtProb(pTask)}`,
    `silent=${fmtProb(pSilent)}`,
    `value=${topChimeLevel.label}(${fmtProb(topChimeLevel.probability)})`,
    ...(pSpam !== undefined ? [`spam=${fmtProb(pSpam)}`] : []),
  ];
  const stats = `[${metricsParts.join(', ')}]`;

  const needsSpam = pSpam !== undefined && pSpam >= t.spamModeration;
  const hardSilent = pSilent >= t.staySilentHardVeto;
  const directedElsewhere = responder.choice === 'other_human' && pRespOtherHuman >= t.otherHumanVeto;

  const triggers: string[] = [];
  if (!hardSilent) {
    if (pTask >= t.pendingTask)
      triggers.push('pending task or follow-up');
    if (
      pAddr >= t.directlyAddressed
      && !directedElsewhere
      && (responder.choice !== 'nobody' || pRespChatbot >= t.directlyAddressedChatbotProb)
    ) {
      triggers.push('directly addressed');
    }
    if (responder.choice === 'chatbot' && pRespChatbot >= t.expectedChatbot)
      triggers.push('expected responder is chatbot');
    if (
      triggers.length === 0
      && pAbout >= t.aboutThisChatbot
      && pSilent < t.staySilentAboutCeiling
      && !directedElsewhere
    ) {
      triggers.push('conversation about this chatbot');
    }
    if (
      triggers.length === 0
      && pSilent < t.staySilentChimeInCeiling
      && responder.choice === 'anyone'
      && pHigh >= t.chimeInHighProb
    ) {
      triggers.push('high chime-in value');
    }
  }

  const conversationalAct = triggers.length > 0;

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
    };
  }
  if (conversationalAct) {
    return {
      decision: 'act',
      reason: `${triggers.join('; ')} ${stats}`,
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
    reason: `No action trigger (expected responder=${responder.choice}) ${stats}`,
  };
};

/**
 * Stateless Probe evaluation dispatching between generative LLM binary JSON
 * (`LlmEndpoint`) and structured Decisions/SystemOne multi-question evaluation
 * (`DecisionEndpoint`) over the shared observer window prompt.
 */
export const runProbe = async (params: RunProbeParams): Promise<ProbeOutcome> => {
  const { env, systemPrompt, window, activeTasks, activeSubagents, signal } = params;
  const log = env.logger.withContext('probe');
  const requestedAtMs = Date.now();
  const probeModel = env.config.probe.model;
  const isDecisions = isDecisionEndpoint(probeModel);

  const volatileTail = await renderProbeVolatileTail({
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
    maxImagesAllowed: probeModel.maxImagesAllowed,
    roleLabel: 'probe',
    signal,
  });

  signal?.throwIfAborted();

  let parsed: { decision: ProbeDecisionKind; reason?: string };
  let usage: TokenUsage;

  if (isDecisions) {
    const questions = await renderProbeDecisionQuestions({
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
    fedUpToEventId,
    usage,
  };
};
