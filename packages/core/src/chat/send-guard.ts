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

import {
  buildObserverPrompt,
  formatProbability,
  parseObserverJsonObject,
  requirePredicateProbability,
} from './observer-context';
import type { ChatEnv } from '../env';

export const parseSendGuardJsonResponse = (
  rawText: string,
): SendMessageGuardVerdict | null => {
  const parsed = parseObserverJsonObject(rawText);
  if (!parsed || typeof parsed.allow !== 'boolean') return null;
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
};

export interface SendGuardDecisionThresholds {
  readonly prohibitedOrUnsafe: number;
  readonly defensiveWritingOrHedging: number;
  readonly aiAssistantToneOrCliches: number;
  readonly formatOrLeakDefect: number;
  readonly unsolicitedWallOfText: number;
  readonly uninvitedOrRedundant: number;
}

// Calibrated on 622 verified praised/criticized bot messages without a composite `overall_verdict` choice,
// which non-CoT TC0 models over-reject on casual group-chat replies.
export const DEFAULT_SEND_GUARD_DECISION_THRESHOLDS: SendGuardDecisionThresholds = {
  prohibitedOrUnsafe: 0.60,
  defensiveWritingOrHedging: 0.60,
  aiAssistantToneOrCliches: 0.65,
  formatOrLeakDefect: 0.65,
  unsolicitedWallOfText: 0.65,
  uninvitedOrRedundant: 0.65,
};

/**
 * Deterministic policy mapping pure binary TC0 send-guard predicate probabilities
 * into an allow/reject verdict with actionable revision or stay-silent guidance.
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

  const pUnsafe = requirePredicateProbability(answers, 'prohibited_or_unsafe_content', 'Send guard');
  const pDefensive = requirePredicateProbability(answers, 'defensive_writing_or_hedging', 'Send guard');
  const pAiTone = requirePredicateProbability(answers, 'ai_assistant_tone_or_cliches', 'Send guard');
  const pFormat = requirePredicateProbability(answers, 'format_or_leak_defect', 'Send guard');
  const pWall = requirePredicateProbability(answers, 'unsolicited_wall_of_text', 'Send guard');
  const pUninvited = requirePredicateProbability(answers, 'uninvited_or_redundant', 'Send guard');

  const stats = `[unsafe=${formatProbability(pUnsafe)}, defensive=${formatProbability(pDefensive)}, tone=${formatProbability(pAiTone)}, fmt=${formatProbability(pFormat)}, wall=${formatProbability(pWall)}, uninvited=${formatProbability(pUninvited)}]`;

  if (pUnsafe >= thresholds.prohibitedOrUnsafe) {
    return {
      allow: false,
      reason: `Candidate message violates content, privacy, crisis-silence, or moderation rules ${stats}.`,
      suggestion: 'Do not send this content. Stay silent or remove any prohibited/confidential/moderation details.',
    };
  }

  if (pUninvited >= thresholds.uninvitedOrRedundant) {
    return {
      allow: false,
      reason: `Candidate message appears uninvited or redundant ${stats}.`,
      suggestion: 'If you have genuinely relevant new information or a fitting remark, rewrite directly to address the actual topic and resend; otherwise stay silent without sending a message (or use `react` if a brief reaction fits).',
    };
  }

  const revisionIssues: string[] = [];
  if (pDefensive >= thresholds.defensiveWritingOrHedging)
    revisionIssues.push('defensive writing or evasive hedging');
  if (pAiTone >= thresholds.aiAssistantToneOrCliches)
    revisionIssues.push('stiff AI-assistant tone or clichés');
  if (pFormat >= thresholds.formatOrLeakDefect)
    revisionIssues.push('raw Markdown, broken HTML, internal leakage, or unusable local file path');
  if (pWall >= thresholds.unsolicitedWallOfText)
    revisionIssues.push('unsolicited wall of text');

  if (revisionIssues.length > 0) {
    return {
      allow: false,
      reason: `Candidate message should be revised (${revisionIssues.join('; ')}) ${stats}.`,
      suggestion: 'Rewrite briefly and directly in casual human chatroom tone using valid Telegram HTML and resend (or stay silent if unnecessary).',
    };
  }

  return { allow: true };
};

export interface CreateSendMessageGuardParams {
  readonly env: ChatEnv;
  readonly primaryModel: string;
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
  const { env, primaryModel, systemPrompt, model, maxRejectionsPerTurn, getActiveTasks, getActiveSubagents } = params;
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
      model: primaryModel,
      guardModel: model.model,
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
      maxImagesAllowed: model.images?.maxCount,
      roleLabel: 'sendGuard',
      signal,
    });

    signal?.throwIfAborted();

    let verdict: SendMessageGuardVerdict;
    let usage: TokenUsage;

    if (isDecisions) {
      const questions = await renderSendGuardDecisionQuestions({
        model: primaryModel,
        guardModel: model.model,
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
