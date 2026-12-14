import type {
  AgentSession,
  CompactionMeta,
  ContextPass,
  ContextSegment,
  ImageDescriber,
} from '@cahciua/contracts';
import type { AgentSessionStore, CompactionStore, EventStore } from '@cahciua/db';
import { callLlm } from '@cahciua/llm';
import type { LlmEndpoint } from '@cahciua/llm';
import type { Logger } from '@guiiai/logg';

import type { CompactionConfig } from '../config/config';
import {
  buildFlattenedParts,
  estimatePiecesTokens,
  estimateSegmentsTokens,
  projectContext,
} from '../context';
import type { ContextBuildParams } from '../context';
import { renderCompactionSystemPrompt, renderCompactionUserInstruction } from '../prompt';

const COMPACT_MAX_TOKENS = 200_000;
const MAX_RETRIES = 3;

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

const runCompactionLlm = async (params: {
  chatId: string;
  endpoint: LlmEndpoint;
  segmentsWindow: ContextSegment[];
  existingSummary?: string;
  log: Logger;
}): Promise<{
  summary: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}> => {
  const [systemPrompt, userInstruction] = await Promise.all([
    renderCompactionSystemPrompt(),
    renderCompactionUserInstruction(),
  ]);

  const historyParts = buildFlattenedParts(params.segmentsWindow, COMPACT_MAX_TOKENS, params.existingSummary);
  if (!historyParts) throw new Error('compaction window is empty');

  let summary = '';
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    const result = await callLlm({
      endpoint: params.endpoint,
      system: systemPrompt,
      userParts: [...historyParts, { kind: 'text', text: userInstruction }],
      log: params.log,
      label: `compact:${params.chatId}`,
      dumpId: `${params.chatId}.compact`,
    });
    summary = result.text;
    inputTokens += result.usage.inputTokens;
    outputTokens += result.usage.outputTokens;
    cacheReadTokens += result.usage.cacheReadTokens;
    cacheWriteTokens += result.usage.cacheWriteTokens;
    if (summary) break;
    params.log.withFields({ chatId: params.chatId, attempt, maxRetries: MAX_RETRIES })
      .warn('Compaction LLM returned empty content, retrying');
  }

  if (!summary) throw new Error('compaction produced empty summary');

  return { summary, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens };
};

export const maybeCompactChat = async (params: {
  chatId: string;
  compaction: CompactionConfig;
  eventStore: EventStore;
  sessionStore: AgentSessionStore;
  compactionStore: CompactionStore;
  agentSession: Pick<AgentSession, 'reset'>;
  buildParams: (cursorMs?: number) => ContextBuildParams;
  describeImage?: ImageDescriber;
  passes?: readonly ContextPass[];
  log: Logger;
}): Promise<boolean> => {
  const activeSession = params.sessionStore.loadActive();
  const latestCompaction = activeSession ? null : params.compactionStore.loadLatest();
  const oldCursorMs = activeSession ? activeSession.cursorMs : (latestCompaction?.newCursorMs ?? 0);
  const existingSummary = activeSession
    ? (activeSession.seedSummary ?? undefined)
    : latestCompaction?.summary;

  const events = params.eventStore.loadEvents(oldCursorMs > 0 ? oldCursorMs : undefined);
  if (events.length === 0) return false;

  const buildParams = params.buildParams(oldCursorMs > 0 ? oldCursorMs : undefined);
  const projected = projectContext(events, buildParams, {
    frozenCheckpoints: [],
    ...(params.passes ? { passes: params.passes } : {}),
  });
  const { segments } = projected;

  const estimatedTokens = estimateSegmentsTokens(segments);
  // Each compaction starts a new agent_sessions row whose lastInputTokens begins at 0.
  const realInputTokens = activeSession?.lastInputTokens ?? 0;
  const effectiveTokens = Math.max(estimatedTokens, realInputTokens);

  if (effectiveTokens <= params.compaction.maxContextEstTokens)
    return false;

  const newCursorMs = findWorkingWindowCursor(segments, params.compaction.workingWindowEstTokens);
  const inEvictedWindow = (ts: number): boolean => ts >= oldCursorMs && ts < newCursorMs;
  const segmentsWindow = newCursorMs > oldCursorMs
    ? segments.filter(seg => inEvictedWindow(seg.receivedAtMs))
    : [];

  let meta: Omit<CompactionMeta, 'createdAt' | 'fromSessionId' | 'toSessionId'>;
  if (segmentsWindow.length > 0) {
    params.log.withFields({
      chatId: params.chatId,
      oldCursorMs,
      newCursorMs,
      estimatedTokens,
      realInputTokens,
      triggerAt: params.compaction.maxContextEstTokens,
    }).log('Triggering compaction');

    const budgetedWindow = params.compaction.model.maxImagesAllowed !== undefined
      ? await projected.renderSliceWithImageBudget(inEvictedWindow, {
        maxImagesAllowed: params.compaction.model.maxImagesAllowed,
        ...(params.describeImage ? { describeImage: params.describeImage } : {}),
      })
      : segmentsWindow;

    const llmResult = await runCompactionLlm({
      chatId: params.chatId,
      endpoint: params.compaction.model,
      segmentsWindow: budgetedWindow,
      existingSummary,
      log: params.log,
    });
    meta = { oldCursorMs, newCursorMs, ...llmResult };
  } else if (realInputTokens > params.compaction.maxContextEstTokens && activeSession && !activeSession.needsSeed) {
    // Live session bloated from untruncated tool outputs while the flattened
    // chat tail still fits inside the working budget: re-seed cleanly without
    // losing recent chat context or spinning forever.
    params.log.withFields({
      chatId: params.chatId,
      cursorMs: oldCursorMs,
      estimatedTokens,
      realInputTokens,
      triggerAt: params.compaction.maxContextEstTokens,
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
  }).log('Compaction complete; started new agent session');

  return true;
};
