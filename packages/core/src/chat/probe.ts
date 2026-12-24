import { retryProviderCall } from '@cahciua/agent';
import type {
  ChatWindowRecord,
  DecisionAnswer,
  ProbeDecisionKind,
  RunningCodeCellSummary,
  SubagentSummary,
  TokenUsage,
} from '@cahciua/contracts';
import { callDecisions, callLlm, isDecisionEndpoint } from '@cahciua/llm';
import { renderProbeDecisionQuestions, renderProbeVolatileTail } from '@cahciua/prompts';

import {
  buildObserverPrompt,
  formatProbability,
  parseObserverJsonObject,
  requirePredicateProbability,
} from './observer-context';
import { messageMentionsBot } from './wakeup';
import type { ChatEnv } from '../env';

export interface RunProbeParams {
  readonly env: ChatEnv;
  readonly primaryModel: string;
  readonly systemPrompt: string;
  readonly window: ChatWindowRecord;
  readonly activeTasks: readonly RunningCodeCellSummary[];
  readonly activeSubagents: readonly SubagentSummary[];
  readonly signal?: AbortSignal;
}

export interface ProbeOutcome {
  readonly decision: ProbeDecisionKind;
  readonly reason?: string;
  readonly encourageSticker?: boolean;
  readonly encourageEcho?: boolean;
  readonly fedUpToEventId: number;
  readonly usage: TokenUsage;
}

const parseProbeResponse = (rawText: string): { decision: ProbeDecisionKind; reason?: string } => {
  const parsed = parseObserverJsonObject(rawText);
  if (parsed && typeof parsed.act === 'boolean') {
    const reason = typeof parsed.reason === 'string' && parsed.reason.trim().length > 0
      ? parsed.reason.trim()
      : undefined;
    return {
      decision: parsed.act ? 'act' : 'no_action',
      ...(reason ? { reason } : {}),
    };
  }

  const trimmed = rawText.trim();
  return {
    decision: 'invalid',
    reason: trimmed.length > 0 ? trimmed.slice(0, 200) : 'empty probe response',
  };
};

export interface ProbeDecisionThresholds {
  readonly directlyEngaged: number;
  readonly replyExpected: number;
  readonly directedToOther: number;
  readonly strongDirectEngaged: number;
  readonly strongDirectExpected: number;
  readonly staySilent: number;
  readonly stickerCue: number;
  readonly shouldEcho: number;
  readonly spamModeration: number;
}

// One threshold per TC0 predicate, calibrated against historical group-chat contexts and a
// 319-sample stratified sticker-moment benchmark with gpt-6-luna-decisions:
// - `replyExpected` uses a low threshold because group-chat base rates keep natural implicit
//   chime-in probabilities in the 0.08-0.25 band while silent turns cluster near 0.00-0.06.
// - `directedToOther` evaluates only the latest message, so a high-confidence unanswered
//   direct call (`directlyEngaged >= strongDirectEngaged && replyExpected >= strongDirectExpected`)
//   bypasses `directedToOther` — preventing false vetoes when a user quote-replies another human
//   for context while `@`-mentioning the bot, or when parallel chatter arrives right after a mention.
// - `staySilent` is a hard veto on conversational triggers unless an unhandled new
//   message explicitly `@`-mentions the bot (`directBotMention`), and never blocks
//   silent spam cleanup.
// - `stickerCue` never triggers `act` on its own; it sets advisory `encourageSticker` only on
//   already-active conversational turns.
// - `shouldEcho` is a standalone conversational trigger for active group echo/repeat chains
//   (calibrated on a 279-sample stratified benchmark with gpt-6-luna-decisions: 69 real text/
//   sticker echo chains vs. 210 hard and base-rate negatives, achieving 62% recall with 0/210
//   standalone false wakeups at 0.15). Still subject to `staySilent`, `directedToOther`, and
//   `!needsSpam` vetoes so duplicate spam floods never inject `encourageEcho`.
export const DEFAULT_PROBE_DECISION_THRESHOLDS: ProbeDecisionThresholds = {
  directlyEngaged: 0.50,
  replyExpected: 0.08,
  directedToOther: 0.85,
  strongDirectEngaged: 0.80,
  strongDirectExpected: 0.70,
  staySilent: 0.85,
  stickerCue: 0.55,
  shouldEcho: 0.15,
  spamModeration: 0.80,
};

/**
 * Deterministic policy combining pure binary TC0 probe predicate probabilities
 * into an `act | no_action` verdict, optional advisory `encourageSticker` /
 * `encourageEcho` flags, and a diagnostic reason for logs.
 */
export const evaluateProbeDecisions = (
  answers: ReadonlyMap<string, DecisionAnswer>,
  options: {
    readonly hasModeration: boolean;
    readonly directBotMention?: boolean;
    readonly thresholds?: ProbeDecisionThresholds;
  },
): {
  readonly decision: ProbeDecisionKind;
  readonly reason: string;
  readonly encourageSticker?: boolean;
  readonly encourageEcho?: boolean;
} => {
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
          reason: `Spam moderation needed (silent ban_spammer cleanup only; do not send a public reply unless an operational error occurs) [spam=${formatProbability(spam.probability)}, refused=${refusals.map(r => r.name).join(',')}]`,
        };
      }
    }
    const detail = refusals.map(r => (r.reason ? `${r.name}: ${r.reason}` : r.name)).join('; ');
    return {
      decision: 'no_action',
      reason: `Refused by decision model (${detail})`,
    };
  }

  const pEngaged = requirePredicateProbability(answers, 'directly_engaged', 'Probe');
  const pExpected = requirePredicateProbability(answers, 'chatbot_reply_expected', 'Probe');
  const pOther = requirePredicateProbability(answers, 'directed_to_other_person', 'Probe');
  const pSilent = requirePredicateProbability(answers, 'should_stay_silent', 'Probe');
  const pStickerCue = requirePredicateProbability(answers, 'sticker_cue', 'Probe');
  const pEcho = requirePredicateProbability(answers, 'should_echo', 'Probe');
  const pSpam = options.hasModeration
    ? requirePredicateProbability(answers, 'spam_moderation_needed', 'Probe')
    : undefined;

  const metricsParts = [
    `eng=${formatProbability(pEngaged)}`,
    `exp=${formatProbability(pExpected)}`,
    `other=${formatProbability(pOther)}`,
    `silent=${formatProbability(pSilent)}`,
    `scue=${formatProbability(pStickerCue)}`,
    `echo=${formatProbability(pEcho)}`,
    ...(options.directBotMention ? ['mention=true'] : []),
    ...(pSpam !== undefined ? [`spam=${formatProbability(pSpam)}`] : []),
  ];
  const stats = `[${metricsParts.join(', ')}]`;

  const needsSpam = pSpam !== undefined && pSpam >= t.spamModeration;
  const strongDirectEngagement = pEngaged >= t.strongDirectEngaged && pExpected >= t.strongDirectExpected;
  const blockedBySilent = pSilent >= t.staySilent && !options.directBotMention;
  const blockedByOther = pOther >= t.directedToOther && !strongDirectEngagement;

  const triggers: string[] = [];
  let encourageEcho = false;
  if (!blockedBySilent && !blockedByOther) {
    if (pEngaged >= t.directlyEngaged)
      triggers.push('directly engaged');
    if (pExpected >= t.replyExpected)
      triggers.push('reply or reaction expected');
    if (!needsSpam && pEcho >= t.shouldEcho) {
      triggers.push('group echo moment');
      encourageEcho = true;
    }
  }

  const conversationalAct = triggers.length > 0;
  const encourageSticker = conversationalAct && pStickerCue >= t.stickerCue;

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
      ...(encourageEcho ? { encourageEcho: true } : {}),
    };
  }
  if (conversationalAct) {
    return {
      decision: 'act',
      reason: `${triggers.join('; ')} ${stats}`,
      ...(encourageSticker ? { encourageSticker: true } : {}),
      ...(encourageEcho ? { encourageEcho: true } : {}),
    };
  }
  if (blockedBySilent) {
    return {
      decision: 'no_action',
      reason: `Stay-silent veto ${stats}`,
    };
  }
  if (blockedByOther) {
    return {
      decision: 'no_action',
      reason: `Directed to other person ${stats}`,
    };
  }
  return {
    decision: 'no_action',
    reason: `No action trigger ${stats}`,
  };
};

const hasUnhandledDirectBotMention = (
  env: ChatEnv,
  afterEventId: number,
  upToEventId: number,
): boolean => {
  if (upToEventId <= afterEventId) return false;
  const botUserId = env.services.platform.botUserId;
  const botUsername = env.services.platform.botUsername;
  const blocked = env.config.blockedUserIds;
  const events = env.stores.events.loadEventsFromId(afterEventId + 1);
  for (const stored of events) {
    if (stored.id > upToEventId) break;
    const p = stored.event.payload;
    if (p.type !== 'message' && p.type !== 'edit') continue;
    if (p.type === 'message' && p.isSelfSent) continue;
    const senderId = p.sender?.id;
    if (senderId !== undefined && (senderId === botUserId || blocked.has(senderId))) continue;
    if (messageMentionsBot(p, botUserId, botUsername)) return true;
  }
  return false;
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

  let parsed: { decision: ProbeDecisionKind; reason?: string; encourageSticker?: boolean; encourageEcho?: boolean };
  let usage: TokenUsage;

  if (isDecisions) {
    const questions = await renderProbeDecisionQuestions({
      model: primaryModel,
      probeModel: probeModel.model,
      ...(env.services.platform.botUsername ? { botUsername: env.services.platform.botUsername } : {}),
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
    const directBotMention = hasUnhandledDirectBotMention(env, window.lastProcessedEventId, fedUpToEventId);
    parsed = evaluateProbeDecisions(res.answers, {
      hasModeration: env.config.tools.banSpammer,
      directBotMention,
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
    ...(parsed.encourageEcho ? { encourageEcho: true } : {}),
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
    ...(parsed.encourageEcho ? { encourageEcho: true } : {}),
    fedUpToEventId,
    usage,
  };
};
