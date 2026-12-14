import type {
  AgentSession,
  AgentSessionRecord,
  CompactionMeta,
  ContextPass,
  ContextSegment,
  ImageDescriber,
} from '@cahciua/contracts';
import type {
  AgentSessionEntryRecord,
  AgentSessionStore,
  CompactionStore,
  EventStore,
  SubagentStore,
} from '@cahciua/db';
import { callLlm } from '@cahciua/llm';
import type { InputPart, LlmEndpoint } from '@cahciua/llm';
import type { Logger } from '@guiiai/logg';

import type { CompactionConfig } from '../config/config';
import {
  buildFlattenedParts,
  CHARS_PER_TOKEN,
  estimatePiecesTokens,
  estimateSegmentsTokens,
  projectContext,
} from '../context';
import type { ContextBuildParams } from '../context';
import { renderCompactionSystemPrompt, renderCompactionUserInstruction } from '../prompt';

const COMPACT_MAX_TOKENS = 200_000;
const SUBAGENT_ENTRY_MAX_CHARS = 4_000;
const MAX_RETRIES = 3;

const SUBAGENT_COMPACTION_SYSTEM_PROMPT = [
  'You compact the working transcript of an autonomous background subagent so it can resume seamlessly in a fresh context window.',
  'Produce a dense, factual progress summary preserving:',
  '1. Exact progress completed so far and key findings or results.',
  '2. Important file paths, command outputs, message IDs, URLs, and errors observed.',
  '3. Any messages already sent to `main` and pending instructions from `main`.',
  '4. Concrete next steps and remaining work.',
  'Do not invent facts or omit unresolved errors or unknown states.',
].join('\n');

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const truncateMiddle = (text: string, maxChars: number): string => {
  if (text.length <= maxChars) return text;
  const half = Math.floor(maxChars / 2);
  return `${text.slice(0, half)}\n... [truncated ${text.length - maxChars} chars] ...\n${text.slice(-half)}`;
};

const stringifyCompactContent = (value: unknown): string =>
  typeof value === 'string'
    ? value
    : (Array.isArray(value) ? value.map(stringifyCompactBlock).filter(Boolean).join('\n') : '');

const stringifyCompactBlock = (block: unknown): string => {
  if (typeof block === 'string') return block;
  if (!isRecord(block)) return '';
  if (block.type === 'text' || block.type === 'input_text' || block.type === 'output_text')
    return typeof block.text === 'string' ? block.text : '';
  if (block.type === 'image' || block.type === 'input_image' || block.type === 'image_url')
    return '[image]';
  if (block.type === 'tool_use')
    return `[tool_call ${String(block.name ?? '')}(${JSON.stringify(block.input ?? {})})]`;
  if (block.type === 'tool_result') {
    const content = stringifyCompactContent(block.content);
    return `[tool_result ${String(block.tool_use_id ?? '')}]: ${truncateMiddle(content, SUBAGENT_ENTRY_MAX_CHARS)}`;
  }
  if (block.type === 'thinking' || block.type === 'redacted_thinking')
    return '';
  return JSON.stringify(block);
};

const formatSessionEntryForCompaction = (row: AgentSessionEntryRecord): string => {
  const { entry } = row;
  if (entry.type === 'function_call')
    return `assistant: [tool_call ${String(entry.name ?? '')}(${String(entry.arguments ?? '')})]`;
  if (entry.type === 'function_call_output') {
    const output = stringifyCompactContent(entry.output);
    return `tool(${String(entry.call_id ?? '')}): ${truncateMiddle(output, SUBAGENT_ENTRY_MAX_CHARS)}`;
  }
  if (entry.type === 'reasoning')
    return '';

  const role = typeof entry.role === 'string' ? entry.role : row.modelName;
  const parts: string[] = [];
  const contentText = stringifyCompactContent(entry.content);
  if (contentText) parts.push(truncateMiddle(contentText, SUBAGENT_ENTRY_MAX_CHARS));
  if (Array.isArray(entry.tool_calls)) {
    for (const tc of entry.tool_calls) {
      if (isRecord(tc) && isRecord(tc.function))
        parts.push(`[tool_call ${String(tc.function.name ?? '')}(${String(tc.function.arguments ?? '')})]`);
    }
  }
  if (parts.length === 0) return '';
  const prefix = role === 'tool' && typeof entry.tool_call_id === 'string'
    ? `tool(${entry.tool_call_id})`
    : role;
  return `${prefix}: ${parts.join('\n')}`;
};

const runCompactionLlm = async (params: {
  endpoint: LlmEndpoint;
  system: string;
  userParts: InputPart[];
  label: string;
  dumpId: string;
  logFields: Record<string, unknown>;
  log: Logger;
}): Promise<{
  summary: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}> => {
  let summary = '';
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    const result = await callLlm({
      endpoint: params.endpoint,
      system: params.system,
      userParts: params.userParts,
      log: params.log,
      label: params.label,
      dumpId: params.dumpId,
    });
    summary = result.text;
    inputTokens += result.usage.inputTokens;
    outputTokens += result.usage.outputTokens;
    cacheReadTokens += result.usage.cacheReadTokens;
    cacheWriteTokens += result.usage.cacheWriteTokens;
    if (summary) break;
    params.log.withFields({ ...params.logFields, attempt, maxRetries: MAX_RETRIES })
      .warn('Compaction LLM returned empty content, retrying');
  }

  if (!summary) throw new Error('compaction produced empty summary');

  return { summary, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens };
};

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

    const [systemPrompt, userInstruction] = await Promise.all([
      renderCompactionSystemPrompt(),
      renderCompactionUserInstruction(),
    ]);
    const historyParts = buildFlattenedParts(budgetedWindow, COMPACT_MAX_TOKENS, existingSummary);
    if (!historyParts) throw new Error('compaction window is empty');

    const llmResult = await runCompactionLlm({
      endpoint: params.compaction.model,
      system: systemPrompt,
      userParts: [...historyParts, { kind: 'text', text: userInstruction }],
      label: `compact:${params.chatId}`,
      dumpId: `${params.chatId}.compact`,
      logFields: { chatId: params.chatId },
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

export const shouldCompactSubagentSession = (
  session: AgentSessionRecord | null,
  maxContextEstTokens: number,
): session is AgentSessionRecord =>
  session !== null && !session.needsSeed && session.lastInputTokens > maxContextEstTokens;

export const compactSubagent = async (params: {
  chatId: string;
  subagentId: string;
  task: string;
  context: string | null;
  expectedOutput: string | null;
  compaction: CompactionConfig;
  activeSession: Pick<AgentSessionRecord, 'id' | 'seedSummary' | 'lastInputTokens'>;
  sessionStore: AgentSessionStore;
  subagentStore: SubagentStore;
  agentSession: Pick<AgentSession, 'reset'>;
  log: Logger;
}): Promise<void> => {
  const { activeSession } = params;

  const latestDeliveredMessageId = params.subagentStore.loadLatestDeliveredMessageId(params.subagentId);
  const existingCompactedUpTo = params.subagentStore.load(params.subagentId)?.compactedUpToMessageId ?? 0;
  const compactedUpToMessageId = Math.max(existingCompactedUpTo, latestDeliveredMessageId);

  const rows = params.sessionStore.loadEntries(activeSession.id);
  const transcriptLines = rows
    .map(formatSessionEntryForCompaction)
    .filter(line => line.length > 0);

  const headerLines = [
    `Subagent ID: ${params.subagentId}`,
    `Task: ${params.task}`,
    ...(params.context ? [`Context:\n${params.context}`] : []),
    ...(params.expectedOutput ? [`Expected output:\n${params.expectedOutput}`] : []),
    ...(activeSession.seedSummary ? [`Previous progress summary:\n${activeSession.seedSummary}`] : []),
  ];

  const transcript = truncateMiddle(
    transcriptLines.join('\n\n'),
    COMPACT_MAX_TOKENS * CHARS_PER_TOKEN,
  );

  params.log.withFields({
    chatId: params.chatId,
    subagentId: params.subagentId,
    lastInputTokens: activeSession.lastInputTokens,
    triggerAt: params.compaction.maxContextEstTokens,
  }).log('Triggering subagent compaction');

  const llmResult = await runCompactionLlm({
    endpoint: params.compaction.model,
    system: SUBAGENT_COMPACTION_SYSTEM_PROMPT,
    userParts: [
      { kind: 'text', text: headerLines.join('\n\n') },
      ...(transcript ? [{ kind: 'text' as const, text: `Session transcript:\n${transcript}` }] : []),
      { kind: 'text', text: 'Summarize the progress and state above so this subagent can resume cleanly.' },
    ],
    label: `compact:${params.chatId}:${params.subagentId}`,
    dumpId: `${params.chatId}.${params.subagentId}.compact`,
    logFields: { chatId: params.chatId, subagentId: params.subagentId },
    log: params.log,
  });

  const nextSession = await params.agentSession.reset({
    cursorMs: 0,
    summary: llmResult.summary,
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
    summaryLength: llmResult.summary.length,
  }).log('Subagent compaction complete; started new agent session');
};
