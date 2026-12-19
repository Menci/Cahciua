import { retryProviderCall } from '@cahciua/agent';
import type {
  ActiveSubagentInfo,
  DecisionAnswer,
  OutgoingSendDraft,
  RunningCodeCellSummary,
  SendMessageGuard,
  SendMessageGuardVerdict,
  TokenUsage,
} from '@cahciua/contracts';
import { callDecisions, callLlm, isDecisionEndpoint } from '@cahciua/llm';
import type { ObserverEndpoint } from '@cahciua/llm';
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

const stripCodeBlocks = (html: string): string => html
  .replace(/<pre(?:\s[^>]*)?>[\s\S]*?<\/pre>/gi, ' ')
  .replace(/<code(?:\s[^>]*)?>[\s\S]*?<\/code>/gi, ' ');

const INTERNAL_LEAK_TAG_RE = /<\/?(?:in-reply-to|candidate-outgoing-message|chat-profile|user-profile|sticker-packs?|link-preview-added|reaction-updated|message-edited|message-deleted|thinking|thought|tool_call|function_call)\b/i;
const INTERNAL_PROTOCOL_RE = /\[Tool Call:|\bHEARTBEAT_OK\b/i;
const RAW_SEND_JSON_RE = /^\s*\{\s*"(?:text|reply_to|still_working|attachments|sticker|sticker_file_id)"\s*:/;
const QUOTED_LITERAL_NEWLINE_RE = /[`"'「『【(]\s*\\n\s*[`"'」』】)]/g;
const LITERAL_NEWLINE_IN_PROSE_RE = /(?:[。！？!?.,;:~～\p{Script=Han}\p{Emoji_Presentation}\w])\\n(?:\s*\\n|\s*[\p{Script=Han}A-Za-z0-9])/u;
const RAW_MARKDOWN_FENCE_RE = /(?:^|\n)\s*```/;
const RAW_MARKDOWN_HEADING_RE = /(?:^|\n)#{1,6}\s+\S/;
const RAW_MARKDOWN_BOLD_RE = /\*\*[^*\n]{1,120}\*\*/;
const LOCAL_SANDBOX_PATH_RE = /(?:^|[\s(`"'：:])\/root\/[^\s<>"'`）)），。]+/;

/**
 * Zero-latency deterministic pre-checks for objective syntax and leakage defects
 * (prompt tags, protocol tokens, literal `\n` line breaks, raw Markdown, and local
 * sandbox paths), keeping neural Decisions predicates strictly focused on semantics.
 */
export const checkSendGuardDeterministic = (
  draft: OutgoingSendDraft,
): SendMessageGuardVerdict | null => {
  const { text } = draft;
  const prose = stripCodeBlocks(text);
  const issues: string[] = [];
  const hints: string[] = [];

  if (
    INTERNAL_LEAK_TAG_RE.test(prose)
    || INTERNAL_PROTOCOL_RE.test(prose)
    || RAW_SEND_JSON_RE.test(text)
  ) {
    issues.push('leaked internal XML/protocol/JSON syntax');
    hints.push('Remove leaked prompt tags, heartbeat/tool markers, or raw JSON wrapper and write plain Telegram HTML.');
  }

  const proseWithoutQuotedNewlines = prose.replace(QUOTED_LITERAL_NEWLINE_RE, ' ');
  if (LITERAL_NEWLINE_IN_PROSE_RE.test(proseWithoutQuotedNewlines)) {
    issues.push('literal `\\n` escape used as a line break');
    hints.push('Replace literal `\\n` with real line breaks.');
  }

  if (
    RAW_MARKDOWN_FENCE_RE.test(prose)
    || RAW_MARKDOWN_HEADING_RE.test(prose)
    || RAW_MARKDOWN_BOLD_RE.test(prose)
  ) {
    issues.push('raw Markdown syntax');
    hints.push('Convert Markdown (`**bold**`, `# heading`, triple-backtick fences) to Telegram HTML (`<b>`, `<pre>`).');
  }

  if (LOCAL_SANDBOX_PATH_RE.test(text)) {
    issues.push('unusable local sandbox filesystem path');
    hints.push('Attach the file via `attachments` or remove the local `/root/...` path.');
  }

  if (issues.length === 0) return null;
  return {
    allow: false,
    reason: `Candidate message failed deterministic format/leak check (${issues.join('; ')}).`,
    suggestion: `${hints.join(' ')} Resend the fixed draft, or stay silent if unnecessary.`,
  };
};

export interface SendGuardDecisionThresholds {
  readonly prohibitedOrUnsafe: number;
  readonly defensiveWritingOrHedging: number;
  readonly aiAssistantToneOrCliches: number;
  readonly unsolicitedWallOfText: number;
  readonly unsolicitedNitpickOrCorrection: number;
  readonly redundantOrTurnStealing: number;
}

// Calibrated on historical praised/criticized bot replies and live outgoing drafts
// using 6 lean pure-semantic TC0 predicates (syntax/leak defects are caught upstream
// by `checkSendGuardDeterministic`).
export const DEFAULT_SEND_GUARD_DECISION_THRESHOLDS: SendGuardDecisionThresholds = {
  prohibitedOrUnsafe: 0.60,
  defensiveWritingOrHedging: 0.60,
  aiAssistantToneOrCliches: 0.65,
  unsolicitedWallOfText: 0.60,
  unsolicitedNitpickOrCorrection: 0.75,
  redundantOrTurnStealing: 0.65,
};

/**
 * Deterministic policy mapping pure binary TC0 send-guard predicate probabilities
 * into an allow/reject verdict with cause-specific revision or stay-silent guidance.
 */
export const evaluateSendGuardDecisions = (
  answers: ReadonlyMap<string, DecisionAnswer>,
  thresholds: SendGuardDecisionThresholds = DEFAULT_SEND_GUARD_DECISION_THRESHOLDS,
  options?: { readonly isEdit?: boolean },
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
  const pWall = requirePredicateProbability(answers, 'unsolicited_wall_of_text', 'Send guard');
  const pNitpick = requirePredicateProbability(answers, 'unsolicited_nitpick_or_correction', 'Send guard');
  const pRedundant = requirePredicateProbability(answers, 'redundant_or_turn_stealing', 'Send guard');

  const stats = `[unsafe=${formatProbability(pUnsafe)}, defensive=${formatProbability(pDefensive)}, tone=${formatProbability(pAiTone)}, wall=${formatProbability(pWall)}, nitpick=${formatProbability(pNitpick)}, redundant=${formatProbability(pRedundant)}]`;

  if (pUnsafe >= thresholds.prohibitedOrUnsafe) {
    return {
      allow: false,
      reason: `Candidate message violates content, privacy, crisis-silence, or moderation rules ${stats}.`,
      suggestion: 'Do not send this content. Stay silent or remove any prohibited/confidential/moderation details.',
    };
  }

  // Editing an existing message does not send a second reply, so skip the
  // redundant/double-reply rejection when reviewing an edit draft.
  if (!options?.isEdit && pRedundant >= thresholds.redundantOrTurnStealing) {
    return {
      allow: false,
      reason: `Candidate message appears redundant or turn-stealing ${stats}.`,
      suggestion: 'If you are replying late to an older message, add `reply_to` to anchor it and resend; if this repeats an earlier reply or answers someone else\'s 1-on-1 turn or a trivial closer, stay silent (or use `react` if a brief reaction fits).',
    };
  }

  if (pNitpick >= thresholds.unsolicitedNitpickOrCorrection) {
    return {
      allow: false,
      reason: `Candidate message appears to offer unsolicited nitpicking, correction, or lecturing ${stats}.`,
      suggestion: 'Check whether participants asked a question or were just sharing/chatting. Either rewrite to engage naturally with what they shared and resend, or stay silent (or use `react` if a brief reaction fits).',
    };
  }

  const revisionIssues: string[] = [];
  const revisionHints: string[] = [];
  if (pDefensive >= thresholds.defensiveWritingOrHedging) {
    revisionIssues.push('defensive writing or evasive hedging');
    revisionHints.push('Keep the substantive information, strip preemptive caveats or legalistic disclaimers, and state your take directly.');
  }
  if (pAiTone >= thresholds.aiAssistantToneOrCliches) {
    revisionIssues.push('stiff AI-assistant tone, clichés, or leaked internal reasoning');
    revisionHints.push('Drop stiff assistant clichés, lecturing phrasing, or internal reasoning and speak in casual group-chat tone.');
  }
  if (pWall >= thresholds.unsolicitedWallOfText) {
    revisionIssues.push('unsolicited wall of text');
    revisionHints.push('Trim to a concise 1-3 sentence group-chat reply unless a detailed list was explicitly requested.');
  }

  if (revisionIssues.length > 0) {
    return {
      allow: false,
      reason: `Candidate message should be revised (${revisionIssues.join('; ')}) ${stats}.`,
      suggestion: `${revisionHints.join(' ')} Resend the revised draft, or stay silent if unnecessary.`,
    };
  }

  return { allow: true };
};

export interface CreateSendMessageGuardParams {
  readonly env: ChatEnv;
  readonly primaryModel: string;
  readonly systemPrompt: string;
  readonly model: ObserverEndpoint;
  readonly maxRejectionsPerTurn: number;
  readonly getActiveTasks: () => readonly RunningCodeCellSummary[];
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

    const deterministicVerdict = checkSendGuardDeterministic(draft);
    if (deterministicVerdict && !deterministicVerdict.allow) {
      rejectionsThisTurn++;
      log.withFields({
        allow: false,
        deterministic: true,
        reason: deterministicVerdict.reason,
        rejectionsThisTurn,
      }).log('Send guard decided');
      return deterministicVerdict;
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
        ...(env.services.platform.botUsername ? { botUsername: env.services.platform.botUsername } : {}),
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
      verdict = evaluateSendGuardDecisions(
        res.answers,
        DEFAULT_SEND_GUARD_DECISION_THRESHOLDS,
        draft.editingMessageId !== undefined ? { isEdit: true } : undefined,
      );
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
