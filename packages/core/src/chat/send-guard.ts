import { retryProviderCall } from '@cahciua/agent';
import type {
  ActiveSubagentInfo,
  DecisionAnswer,
  OutgoingSendDraft,
  RunningBackgroundTaskSummary,
  SendMessageGuard,
  SendMessageGuardVerdict,
  TokenUsage,
} from '@cahciua/contracts';
import { callDecisions, callLlm, isDecisionEndpoint } from '@cahciua/llm';
import type { ModelEndpoint } from '@cahciua/llm';
import { renderSendGuardDecisionQuestions, renderSendGuardVolatileTail } from '@cahciua/prompts';

import { buildObserverPrompt } from './observer-context';
import type { ChatEnv } from '../env';

const FENCED_JSON_PATTERN = /^```(?:json)?\s*([\s\S]*?)\s*```$/i;

export const parseSendGuardJsonResponse = (
  rawText: string,
): SendMessageGuardVerdict | null => {
  const trimmed = rawText.trim();
  const unfenced = FENCED_JSON_PATTERN.exec(trimmed)?.[1]?.trim() ?? trimmed;

  const tryParse = (candidate: string): SendMessageGuardVerdict | null => {
    try {
      const parsed = JSON.parse(candidate) as { allow?: unknown; reason?: unknown; suggestion?: unknown };
      if (typeof parsed !== 'object' || parsed === null || typeof parsed.allow !== 'boolean')
        return null;
      if (parsed.allow) return { allow: true };
      const reason = typeof parsed.reason === 'string' && parsed.reason.trim().length > 0
        ? parsed.reason.trim()
        : 'Blocked by outbound send guard.';
      const suggestion = typeof parsed.suggestion === 'string' && parsed.suggestion.trim().length > 0
        ? parsed.suggestion.trim()
        : undefined;
      return {
        allow: false,
        reason,
        ...(suggestion ? { suggestion } : {}),
      };
    } catch {
      return null;
    }
  };

  const direct = tryParse(unfenced);
  if (direct) return direct;

  const firstBrace = unfenced.indexOf('{');
  const lastBrace = unfenced.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace)
    return tryParse(unfenced.slice(firstBrace, lastBrace + 1));

  return null;
};

const fmtProb = (p: number): string => p.toFixed(2);

const requireAnswer = (answers: ReadonlyMap<string, DecisionAnswer>, name: string): DecisionAnswer => {
  const found = answers.get(name);
  if (!found) throw new Error(`Send guard decision response missing required answer "${name}"`);
  return found;
};

const requirePredicateProbability = (answers: ReadonlyMap<string, DecisionAnswer>, name: string): number => {
  const answer = requireAnswer(answers, name);
  if (answer.type !== 'predicate')
    throw new Error(`Send guard decision answer "${name}" expected type "predicate", got "${answer.type}"`);
  return answer.probability;
};

const requireChoiceAnswer = (
  answers: ReadonlyMap<string, DecisionAnswer>,
  name: string,
): Extract<DecisionAnswer, { type: 'choice' }> => {
  const answer = requireAnswer(answers, name);
  if (answer.type !== 'choice')
    throw new Error(`Send guard decision answer "${name}" expected type "choice", got "${answer.type}"`);
  return answer;
};

export interface SendGuardDecisionThresholds {
  readonly prohibitedOrUnsafe: number;
  readonly aiAssistantOrDefensiveTone: number;
  readonly formatOrLengthProblem: number;
  readonly uninvitedOrRedundant: number;
  readonly suppressChoice: number;
  readonly reviseChoice: number;
}

export const DEFAULT_SEND_GUARD_DECISION_THRESHOLDS: SendGuardDecisionThresholds = {
  prohibitedOrUnsafe: 0.55,
  aiAssistantOrDefensiveTone: 0.70,
  formatOrLengthProblem: 0.70,
  uninvitedOrRedundant: 0.70,
  suppressChoice: 0.55,
  reviseChoice: 0.65,
};

/**
 * Deterministic policy mapping TC0 send-guard decision answers into an allow/reject
 * verdict with actionable revision or stay-silent guidance for Primary.
 */
export const evaluateSendGuardDecisions = (
  answers: ReadonlyMap<string, DecisionAnswer>,
  thresholds: SendGuardDecisionThresholds = DEFAULT_SEND_GUARD_DECISION_THRESHOLDS,
): SendMessageGuardVerdict => {
  const refusals = [...answers.values()].filter(
    (a): a is Extract<DecisionAnswer, { type: 'refusal' }> => a.type === 'refusal',
  );
  if (refusals.length > 0) {
    const detail = refusals.map(r => (r.reason ? `${r.name}: ${r.reason}` : r.name)).join('; ');
    return {
      allow: false,
      reason: `Blocked by outbound send guard (safety refusal: ${detail}).`,
      suggestion: 'Stay silent or rewrite the message to avoid unsafe/prohibited content.',
    };
  }

  const pUnsafe = requirePredicateProbability(answers, 'prohibited_or_unsafe_content');
  const pTone = requirePredicateProbability(answers, 'ai_assistant_or_defensive_tone');
  const pFormat = requirePredicateProbability(answers, 'format_or_length_problem');
  const pUninvited = requirePredicateProbability(answers, 'uninvited_or_redundant');
  const overall = requireChoiceAnswer(answers, 'overall_verdict');

  const pSuppress = overall.probabilities.suppress ?? 0;
  const pRevise = overall.probabilities.revise ?? 0;
  const pTop = overall.probabilities[overall.choice] ?? overall.confidence ?? 0;

  const stats = `[unsafe=${fmtProb(pUnsafe)}, tone=${fmtProb(pTone)}, fmt=${fmtProb(pFormat)}, uninvited=${fmtProb(pUninvited)}, verdict=${overall.choice}(${fmtProb(pTop)})]`;

  if (pUnsafe >= thresholds.prohibitedOrUnsafe) {
    return {
      allow: false,
      reason: `Candidate message violates content, privacy, or moderation rules ${stats}.`,
      suggestion: 'Do not send this content. Stay silent or remove any prohibited/confidential/moderation details.',
    };
  }

  if (
    (overall.choice === 'suppress' && pSuppress >= thresholds.suppressChoice)
    || pUninvited >= thresholds.uninvitedOrRedundant
  ) {
    return {
      allow: false,
      reason: `Candidate message appears uninvited or redundant ${stats}.`,
      suggestion: 'Consider staying silent without sending a message, or using `react` if a brief reaction fits.',
    };
  }

  const revisionIssues: string[] = [];
  if (pTone >= thresholds.aiAssistantOrDefensiveTone)
    revisionIssues.push('stiff AI-assistant or defensive tone');
  if (pFormat >= thresholds.formatOrLengthProblem)
    revisionIssues.push('formatting, broken HTML/Markdown, local file path, or excessive length');

  if (revisionIssues.length > 0 || (overall.choice === 'revise' && pRevise >= thresholds.reviseChoice)) {
    const detail = revisionIssues.length > 0
      ? revisionIssues.join('; ')
      : 'tone, formatting, or phrasing needs cleanup';
    return {
      allow: false,
      reason: `Candidate message should be revised (${detail}) ${stats}.`,
      suggestion: 'Rewrite briefly in casual human chatroom tone using valid Telegram HTML and resend (or stay silent if unnecessary).',
    };
  }

  return { allow: true };
};

export interface CreateSendMessageGuardParams {
  readonly env: ChatEnv;
  readonly systemPrompt: string;
  readonly model: ModelEndpoint;
  readonly maxRejectionsPerTurn: number;
  readonly getActiveTasks: () => readonly RunningBackgroundTaskSummary[];
  readonly getActiveSubagents: () => readonly ActiveSubagentInfo[];
}

export interface SendMessageGuardController {
  readonly guard: SendMessageGuard;
  readonly resetTurn: () => void;
}

/**
 * Outbound `send_message` review hook sharing the Probe window context builder,
 * supporting both generative LLM (`LlmEndpoint`) and structured Decisions/SystemOne
 * (`DecisionEndpoint`) reviewers with a per-turn rejection cap.
 */
export const createSendMessageGuard = (
  params: CreateSendMessageGuardParams,
): SendMessageGuardController => {
  const { env, systemPrompt, model, maxRejectionsPerTurn, getActiveTasks, getActiveSubagents } = params;
  const log = env.logger.withContext('send-guard');
  const isDecisions = isDecisionEndpoint(model);
  let rejectionsThisTurn = 0;

  const review: SendMessageGuard['review'] = async (
    draft: OutgoingSendDraft,
    signal?: AbortSignal,
  ): Promise<SendMessageGuardVerdict> => {
    if (rejectionsThisTurn >= maxRejectionsPerTurn) {
      log.withFields({ rejectionsThisTurn, maxRejectionsPerTurn })
        .debug('Send guard rejection cap reached for this turn; allowing send');
      return { allow: true };
    }

    const requestedAtMs = Date.now();
    const volatileTail = await renderSendGuardVolatileTail({
      nowMs: requestedAtMs,
      utcOffsetMin: -new Date(requestedAtMs).getTimezoneOffset(),
      activeTasks: getActiveTasks(),
      activeSubagents: getActiveSubagents(),
      draft,
      mode: isDecisions ? 'decisions' : 'llm',
    });

    const { prompt } = await buildObserverPrompt({
      env,
      window: env.stores.window.load(),
      volatileTail,
      maxImagesAllowed: model.maxImagesAllowed,
      roleLabel: 'sendGuard',
      signal,
    });

    signal?.throwIfAborted();

    let verdict: SendMessageGuardVerdict;
    let usage: TokenUsage;

    if (isDecisions) {
      const questions = await renderSendGuardDecisionQuestions({
        hasModeration: env.config.tools.banSpammer,
      });
      const res = await retryProviderCall(
        () => callDecisions({
          endpoint: model,
          system: systemPrompt,
          prompt,
          questions,
          signal,
          logger: env.logger,
          label: 'send-guard',
          dumpId: `${env.chatId}-send-guard-${requestedAtMs}`,
          promptCacheKey: `${env.chatId}:send-guard`,
        }),
        { signal, logger: log, label: 'send-guard' },
      );
      signal?.throwIfAborted();
      verdict = evaluateSendGuardDecisions(res.answers);
      usage = res.usage;
    } else {
      const res = await retryProviderCall(
        () => callLlm({
          endpoint: model,
          system: systemPrompt,
          prompt,
          signal,
          logger: env.logger,
          label: 'send-guard',
          dumpId: `${env.chatId}-send-guard-${requestedAtMs}`,
          promptCacheKey: `${env.chatId}:send-guard`,
        }),
        { signal, logger: log, label: 'send-guard' },
      );
      signal?.throwIfAborted();
      const parsed = parseSendGuardJsonResponse(res.text);
      if (parsed === null) {
        log.withFields({ raw: res.text.trim().slice(0, 200), model: model.model })
          .warn('Send guard returned invalid JSON; allowing message');
        verdict = { allow: true };
      } else {
        verdict = parsed;
      }
      usage = res.usage;
    }

    if (!verdict.allow) rejectionsThisTurn++;

    log.withFields({
      allow: verdict.allow,
      ...(!verdict.allow ? { reason: verdict.reason, rejectionsThisTurn } : {}),
      model: model.model,
      ms: Date.now() - requestedAtMs,
      in: usage.inputTokens,
      out: usage.outputTokens,
      ...(usage.cacheReadTokens > 0 ? { cacheRead: usage.cacheReadTokens } : {}),
    }).log('Send guard decided');

    return verdict;
  };

  return {
    guard: { review },
    resetTurn: () => { rejectionsThisTurn = 0; },
  };
};
