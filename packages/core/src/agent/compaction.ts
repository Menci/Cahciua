import type {
  AgentLiveContext,
  AgentSession,
  AgentSessionRecord,
  CompactionMeta,
  ContextPass,
  ContextSegment,
  ImageDescriber,
} from '@cahciua/contracts';
import type {
  AgentSessionStore,
  CompactionStore,
  EventStore,
  SubagentStore,
} from '@cahciua/db';
import type { Logger } from '@guiiai/logg';

import { extractPersistedSessionSegments } from './session-transcript';
import type { CompactionConfig } from '../config/config';
import {
  estimateContextTokens,
  estimatePiecesTokens,
  projectContext,
  renderMailboxSegments,
} from '../context';
import type { ContextBuildParams, DescriptionLookup } from '../context';
import {
  renderCompactionSystemPrompt,
  renderCompactionUserInstruction,
} from '../prompt';

const COMPACT_MAX_TOKENS = 200_000;

const composeLiveCompactionPrompt = (
  directive: string,
  rules: string,
  instruction: string,
): string => [
  '[Context Compaction Mode]',
  directive,
  '',
  rules,
  '',
  instruction,
].join('\n');

const PRIMARY_LIVE_COMPACTION_DIRECTIVE =
  'Suspend normal group-chat roleplay and tool usage. Do NOT call any tools (including `send_message`). Output ONLY the plain-text structured summary directly as your text response.';

const SUBAGENT_COMPACTION_SYSTEM_PROMPT = [
  'You compact the working transcript of an autonomous background subagent so it can resume seamlessly in a fresh context window.',
  'Produce a dense, factual plain-text progress summary preserving:',
  '1. Exact progress completed so far and key findings or results.',
  '2. Important file paths, command outputs, message IDs, URLs, and errors observed.',
  '3. Any messages already sent to `main` and pending instructions from `main`.',
  '4. Concrete next steps and remaining work.',
  'Do not invent facts or omit unresolved errors or unknown states.',
].join('\n');

const SUBAGENT_LIVE_COMPACTION_PROMPT = composeLiveCompactionPrompt(
  'Suspend normal task execution and tool usage. Do NOT call any tools (including `message_main` or `finalize_subagent`). Output ONLY the plain-text progress summary directly as your text response.',
  SUBAGENT_COMPACTION_SYSTEM_PROMPT,
  'Summarize your progress and state so far so you can resume cleanly in a fresh context window.',
);

const SUBAGENT_FALLBACK_COMPACTION_PROMPT =
  'Summarize the progress and state above so this subagent can resume cleanly.';

/**
 * Walk backward through timeline segments until `budgetTokens` is exceeded.
 * Returns a cursor strictly after the overflowing segment so eviction excludes
 * it, or the oldest timestamp when total tokens fit within `budgetTokens`.
 */
const findWorkingWindowCursor = (
  segments: readonly ContextSegment[],
  budgetTokens: number,
): number => {
  if (segments.length === 0) return 0;
  const sorted = [...segments].sort((a, b) => b.receivedAtMs - a.receivedAtMs);
  let accum = 0;
  for (const seg of sorted) {
    accum += estimatePiecesTokens(seg.content);
    if (accum > budgetTokens) return seg.receivedAtMs + 1;
  }
  return sorted.at(-1)!.receivedAtMs;
};

/**
 * Returns whether a seeded session has extra bloat eligible for a non-forced
 * reset to a fresh flattened seed: local-entry sessions (LLM) must have extra
 * turns or tool outputs beyond a bare seed so an oversized seed cannot loop
 * infinitely; remote sessions without local entry rows (ACP) return `true`.
 */
const hasSessionBloat = (
  activeSession: AgentSessionRecord,
  sessionStore: AgentSessionStore,
): boolean => {
  if (activeSession.needsSeed) return false;
  const entries = sessionStore.loadEntries(activeSession.id);
  // ACP sessions store turns remotely (no local entry rows); allow resetting
  // once real token usage crosses the threshold.
  if (entries.length === 0) return true;
  let inputCount = 0;
  for (const row of entries) {
    if (row.modelName === 'tool') return true;
    if (row.modelName === 'input') {
      inputCount++;
      if (inputCount > 1) return true;
    }
  }
  return false;
};

const minDefined = (a?: number, b?: number): number | undefined => {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.min(a, b);
};

export const maybeCompactChat = async <TTool = unknown>(params: {
  chatId: string;
  compaction: CompactionConfig;
  eventStore: EventStore;
  sessionStore: AgentSessionStore;
  compactionStore: CompactionStore;
  agentSession: Pick<AgentSession<TTool>, 'compact' | 'reset'>;
  buildParams: (cursorMs?: number) => ContextBuildParams;
  getLiveContext?: () => Promise<AgentLiveContext<TTool>> | AgentLiveContext<TTool>;
  primaryMaxImagesAllowed?: number;
  probeMaxImagesAllowed?: number;
  probeInputTokens?: number;
  lookupImageDescription?: DescriptionLookup;
  describeImage?: ImageDescriber;
  passes?: readonly ContextPass[];
  force?: boolean;
  log: Logger;
}): Promise<boolean> => {
  const activeSession = params.sessionStore.loadActive();
  const latestCompaction = activeSession ? null : params.compactionStore.loadLatest();
  const oldCursorMs = activeSession ? activeSession.cursorMs : (latestCompaction?.newCursorMs ?? 0);
  const existingSummary = activeSession
    ? (activeSession.seedSummary ?? undefined)
    : latestCompaction?.summary;

  const events = params.eventStore.loadEvents(oldCursorMs > 0 ? oldCursorMs : undefined);
  if (events.length === 0 && !params.force) return false;

  const buildParams = params.buildParams(oldCursorMs > 0 ? oldCursorMs : undefined);
  const projected = projectContext(events, buildParams, {
    frozenCheckpoints: [],
    ...(params.passes ? { passes: params.passes } : {}),
  });
  // Approximate post-downgrade window tokens using cached `'batch'` image
  // descriptions (zero LLM calls) under the tighter of primary/probe caps.
  const estimationMaxImagesAllowed = minDefined(params.primaryMaxImagesAllowed, params.probeMaxImagesAllowed);
  const estimationSegments = estimationMaxImagesAllowed !== undefined
    ? projected.renderWithCachedImageBudget({
        maxImagesAllowed: estimationMaxImagesAllowed,
        strategy: 'batch',
        ...(params.lookupImageDescription ? { lookupImageDescription: params.lookupImageDescription } : {}),
      })
    : projected.segments;

  const estimatedTokens = estimateContextTokens(estimationSegments, existingSummary);
  // Each compaction starts a new agent_sessions row whose lastInputTokens begins at 0.
  const sessionInputTokens = activeSession?.lastInputTokens ?? 0;
  const realInputTokens = Math.max(sessionInputTokens, params.probeInputTokens ?? 0);
  const effectiveTokens = Math.max(estimatedTokens, realInputTokens);

  if (!params.force && effectiveTokens <= params.compaction.maxContextEstTokens)
    return false;

  let newCursorMs = findWorkingWindowCursor(estimationSegments, params.compaction.workingWindowEstTokens);
  const inEvictedWindow = (ts: number): boolean => ts >= oldCursorMs && ts < newCursorMs;
  let hasEvictedSegments = newCursorMs > oldCursorMs
    && estimationSegments.some(seg => inEvictedWindow(seg.receivedAtMs));

  if (params.force && !hasEvictedSegments && events.length > 0 && estimationSegments.length > 0) {
    newCursorMs = Math.max(...estimationSegments.map(seg => seg.receivedAtMs)) + 1;
    hasEvictedSegments = newCursorMs > oldCursorMs
      && estimationSegments.some(seg => inEvictedWindow(seg.receivedAtMs));
  }

  let meta: Omit<CompactionMeta, 'createdAt' | 'fromSessionId' | 'toSessionId'>;
  let usedFallback = false;
  if (hasEvictedSegments) {
    params.log.withFields({
      chatId: params.chatId,
      oldCursorMs,
      newCursorMs,
      estimatedTokens,
      realInputTokens,
      triggerAt: params.compaction.maxContextEstTokens,
    }).log('Triggering compaction');

    const [fallbackSystem, fallbackPrompt] = await Promise.all([
      renderCompactionSystemPrompt(),
      renderCompactionUserInstruction(),
    ]);
    const livePrompt = composeLiveCompactionPrompt(
      PRIMARY_LIVE_COMPACTION_DIRECTIVE,
      fallbackSystem,
      fallbackPrompt,
    );

    const compactionResult = await params.agentSession.compact({
      prompt: livePrompt,
      fallbackSystem,
      fallbackPrompt,
      ...(params.getLiveContext ? { getLiveContext: params.getLiveContext } : {}),
      getFallbackContext: async () => {
        const budgetedWindow = params.primaryMaxImagesAllowed !== undefined
          ? await projected.renderSliceWithImageBudget(inEvictedWindow, {
            maxImagesAllowed: params.primaryMaxImagesAllowed,
            ...(params.describeImage ? { describeImage: params.describeImage } : {}),
          })
          : projected.segments.filter(seg => inEvictedWindow(seg.receivedAtMs));
        const segments = budgetedWindow.filter(seg => seg.content.length > 0);
        if (segments.length === 0 && !existingSummary) throw new Error('compaction window is empty');
        return {
          segments,
          ...(existingSummary ? { summary: existingSummary } : {}),
          maxTokens: COMPACT_MAX_TOKENS,
        };
      },
    });
    usedFallback = compactionResult.usedFallback;
    meta = {
      oldCursorMs,
      newCursorMs,
      summary: compactionResult.summary,
      ...compactionResult.usage,
    };
  } else if (
    activeSession
    && !activeSession.needsSeed
    && (
      params.force
      || (sessionInputTokens > params.compaction.maxContextEstTokens && hasSessionBloat(activeSession, params.sessionStore))
    )
  ) {
    // Live session exceeded the context budget (accumulated tool outputs or
    // multi-turn chatter) or hit forced overflow recovery while the flattened
    // chat tail fits inside the working budget: re-seed cleanly without losing recent chat context.
    params.log.withFields({
      chatId: params.chatId,
      cursorMs: oldCursorMs,
      estimatedTokens,
      realInputTokens,
      triggerAt: params.compaction.maxContextEstTokens,
      ...(params.force ? { forced: true } : {}),
    }).log('Resetting bloated agent session to flattened seed');
    meta = {
      oldCursorMs,
      newCursorMs: oldCursorMs,
      summary: existingSummary ?? '',
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
  } else {
    return false;
  }

  const nextSession = await params.agentSession.reset({
    cursorMs: meta.newCursorMs,
    ...(meta.summary ? { summary: meta.summary } : {}),
  });
  const record: CompactionMeta = {
    ...meta,
    ...(activeSession ? { fromSessionId: activeSession.id } : {}),
    toSessionId: nextSession.id,
    createdAt: Date.now(),
  };
  params.compactionStore.persist(record);

  params.log.withFields({
    chatId: params.chatId,
    fromSessionId: activeSession?.id ?? null,
    toSessionId: nextSession.id,
    newCursorMs: record.newCursorMs,
    summaryLength: record.summary.length,
    usedFallback,
  }).log('Compaction complete; started new agent session');

  return true;
};

export const shouldCompactSubagentSession = (
  session: AgentSessionRecord | null,
  maxContextEstTokens: number,
): session is AgentSessionRecord =>
  session !== null && !session.needsSeed && session.lastInputTokens > maxContextEstTokens;

export const compactSubagent = async <TTool = unknown>(params: {
  chatId: string;
  subagentId: string;
  task: string;
  context: string | null;
  expectedOutput: string | null;
  maxContextEstTokens: number;
  activeSession: AgentSessionRecord;
  sessionStore: AgentSessionStore;
  subagentStore: SubagentStore;
  agentSession: Pick<AgentSession<TTool>, 'compact' | 'reset'>;
  getLiveContext: () => Promise<AgentLiveContext<TTool>> | AgentLiveContext<TTool>;
  log: Logger;
}): Promise<void> => {
  const { activeSession } = params;

  const latestDeliveredMessageId = params.subagentStore.loadLatestDeliveredMessageId(params.subagentId);
  const existingCompactedUpTo = params.subagentStore.load(params.subagentId)?.compactedUpToMessageId ?? 0;
  const compactedUpToMessageId = Math.max(existingCompactedUpTo, latestDeliveredMessageId);

  const headerLines = [
    `Subagent ID: ${params.subagentId}`,
    `Task: ${params.task}`,
    ...(params.context ? [`Context:\n${params.context}`] : []),
    ...(params.expectedOutput ? [`Expected output:\n${params.expectedOutput}`] : []),
  ];

  params.log.withFields({
    chatId: params.chatId,
    subagentId: params.subagentId,
    lastInputTokens: activeSession.lastInputTokens,
    triggerAt: params.maxContextEstTokens,
  }).log('Triggering subagent compaction');

  const compactionResult = await params.agentSession.compact({
    prompt: SUBAGENT_LIVE_COMPACTION_PROMPT,
    fallbackSystem: SUBAGENT_COMPACTION_SYSTEM_PROMPT,
    fallbackPrompt: SUBAGENT_FALLBACK_COMPACTION_PROMPT,
    getLiveContext: params.getLiveContext,
    getFallbackContext: async () => {
      const summary = activeSession.seedSummary;
      let historySegments = extractPersistedSessionSegments(activeSession, params.sessionStore);
      if (!historySegments) {
        const utcOffsetMin = -new Date().getTimezoneOffset();
        const deliveredMessages = params.subagentStore
          .loadMessages(params.subagentId, existingCompactedUpTo)
          .filter(m => m.id <= compactedUpToMessageId);
        historySegments = renderMailboxSegments(deliveredMessages, utcOffsetMin);
      }
      return {
        segments: historySegments,
        ...(summary ? { summary } : {}),
        header: headerLines.join('\n\n'),
        maxTokens: COMPACT_MAX_TOKENS,
      };
    },
  });

  const nextSession = await params.agentSession.reset({
    cursorMs: 0,
    summary: compactionResult.summary,
  });
  if (compactedUpToMessageId > 0) {
    params.subagentStore.update(params.subagentId, { compactedUpToMessageId });
  }

  params.log.withFields({
    chatId: params.chatId,
    subagentId: params.subagentId,
    fromSessionId: activeSession.id,
    toSessionId: nextSession.id,
    compactedUpToMessageId,
    summaryLength: compactionResult.summary.length,
    usedFallback: compactionResult.usedFallback,
  }).log('Subagent compaction complete; started new agent session');
};
