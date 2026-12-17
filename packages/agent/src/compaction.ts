import {
  emptyTokenUsage,
  flattenPromptEnvelope,
  isProviderError,
} from '@cahciua/contracts';
import type {
  AgentDriver,
  AgentSessionRecord,
  PromptEnvelope,
  RetryPolicy,
  TokenUsage,
  ToolSchema,
} from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';

import { retryProviderCall } from './retry';
import type { SessionLedger } from './session-ledger';
import type { AgentCompactionConfig, AgentHistory, CompactionSelection } from './types';

export type CompactionTrigger =
  | { readonly mode: 'threshold'; readonly maxContextTokens: number; readonly observedInputTokens?: number }
  | { readonly mode: 'manual' }
  | { readonly mode: 'overflow' };

export type CompactionMode = CompactionTrigger['mode'];

const COLD_BATCH_TARGET_RATIO = 0.6;
const MIN_COLD_BATCH_TOKENS = 8_000;

const appendVolatileInstruction = (envelope: PromptEnvelope, instruction: string): PromptEnvelope => {
  const tail = envelope.volatileTail ?? [];
  return {
    stableGroups: envelope.stableGroups,
    volatileTail: tail.length > 0
      ? [...tail, { kind: 'text', text: `\n\n${instruction}` }]
      : [{ kind: 'text', text: instruction }],
  };
};

export interface CompactAgentWindowParams {
  readonly label: string;
  readonly trigger: CompactionTrigger;
  readonly driver: AgentDriver;
  readonly ledger: SessionLedger;
  readonly systemPrompt: string;
  readonly toolSchemas: readonly ToolSchema[];
  readonly config: AgentCompactionConfig;
  readonly retry?: RetryPolicy;
  readonly history: AgentHistory;
  readonly estimateContextTokens: (observedInputTokens?: number) => number;
  readonly signal?: AbortSignal;
  readonly logger: Logger;
}

type SingleBatchOutcome =
  | {
    readonly status: 'committed';
    readonly committedCursor: number;
    readonly usedFallback: boolean;
    readonly wasHalved: boolean;
    readonly overflowHalvings: number;
  }
  | { readonly status: 'aborted_or_stale' }
  | { readonly status: 'nothing' };

const executeSingleCompactionBatch = async (params: {
  readonly label: string;
  readonly triggerMode: CompactionMode;
  readonly selection: CompactionSelection;
  readonly existingRow: AgentSessionRecord | null;
  readonly startEpoch: number | undefined;
  readonly driver: AgentDriver;
  readonly ledger: SessionLedger;
  readonly systemPrompt: string;
  readonly toolSchemas: readonly ToolSchema[];
  readonly config: AgentCompactionConfig;
  readonly retry?: RetryPolicy;
  readonly history: AgentHistory;
  readonly signal?: AbortSignal;
  readonly log: Logger;
}): Promise<SingleBatchOutcome> => {
  const {
    label,
    triggerMode,
    selection,
    existingRow,
    startEpoch,
    driver,
    ledger,
    systemPrompt,
    toolSchemas,
    config,
    retry,
    history,
    signal,
    log,
  } = params;

  const startedAt = Date.now();
  let summary: string | null = null;
  let usage: TokenUsage = emptyTokenUsage();
  let commitCursor = selection.nextCursor;
  let usedFallback = false;
  let liveSendEntered = false;
  let committed = false;
  let overflowHalvings = 0;

  try {
    // Phase 1: Cache-friendly live compaction against the warm idle session.
    if (
      triggerMode !== 'overflow'
      && selection.allowLive
      && ledger.isRowCompatible(existingRow)
      && existingRow.turnState.status === 'idle'
    ) {
      try {
        const liveRes = await retryProviderCall(
          () => driver.compactLive({
            systemPrompt,
            prompt: selection.livePrompt,
            state: existingRow.backendState,
            loadChunks: () => ledger.store.loadChunks(existingRow.id),
            toolSchemas,
            onSendEntered: () => { liveSendEntered = true; },
            signal,
          }),
          {
            ...retry,
            signal,
            logger: log,
            label: `${label}:compact-live`,
            canRetry: () => !liveSendEntered,
          },
        );
        if (liveRes.ok) {
          summary = liveRes.summary;
          usage = liveRes.usage;
        } else {
          log.withFields({ reason: liveRes.reason }).warn('Live compaction unusable; falling back to cold compaction');
        }
      } catch (error) {
        if (signal?.aborted) throw error;
        if (!isProviderError(error, 'context_overflow') && !isProviderError(error, 'session_not_found'))
          throw error;
        log.withError(error).warn('Live compaction failed; falling back to cold compaction');
      }
    }

    // Phase 2: Cold compaction on a single bounded prefix batch. On context_overflow,
    // halve the prefix and commit the succeeded smaller prefix directly to SQLite.
    if (summary === null) {
      usedFallback = true;
      let slice = selection.buildColdBatch();
      if (!slice) return { status: 'nothing' };

      for (;;) {
        signal?.throwIfAborted();
        if (slice.skipSummary !== undefined) {
          summary = slice.skipSummary;
          usage = emptyTokenUsage();
          commitCursor = slice.nextCursor;
          break;
        }
        if (flattenPromptEnvelope(slice.prompt).length === 0) {
          summary = '';
          usage = emptyTokenUsage();
          commitCursor = slice.nextCursor;
          break;
        }

        const fullPrompt = appendVolatileInstruction(slice.prompt, config.fallbackInstruction);
        const budgeted = await ledger.budgetPrompt(fullPrompt, 'exact', signal);
        try {
          const res = await retryProviderCall(
            () => driver.compactCold({
              systemPrompt: config.fallbackSystemPrompt,
              prompt: budgeted.prompt,
              signal,
            }),
            { ...retry, signal, logger: log, label: `${label}:compact-cold` },
          );
          const text = res.text.trim();
          if (text.length === 0)
            throw new Error('Cold compaction returned an empty summary');
          summary = text;
          usage = res.usage;
          commitCursor = slice.nextCursor;
          break;
        } catch (error) {
          if (signal?.aborted) throw error;
          if (!isProviderError(error, 'context_overflow') || slice.eventCount <= 1)
            throw error;

          const nextMaxEvents = Math.floor(slice.eventCount / 2);
          if (nextMaxEvents < 1) throw error;
          const narrowed = selection.buildColdBatch(nextMaxEvents);
          if (!narrowed || narrowed.eventCount >= slice.eventCount)
            throw error;

          overflowHalvings += 1;
          log.withFields({
            prevEvents: slice.eventCount,
            nextEvents: narrowed.eventCount,
            halvings: overflowHalvings,
          }).warn('Cold compaction batch overflowed; halving prefix');
          slice = narrowed;
        }
      }
    }

    signal?.throwIfAborted();
    if (startEpoch !== undefined && history.getEpoch?.() !== startEpoch) {
      log.withFields({ startEpoch, currentEpoch: history.getEpoch?.() })
        .warn('Window epoch advanced during compaction; discarding stale summary');
      return { status: 'aborted_or_stale' };
    }

    const finalSummary = summary;
    const oldRemoteState = ledger.store.load()?.backendState ?? null;
    ledger.store.inTransaction(() => {
      ledger.store.clear();
      history.commitCompaction({
        nextCursor: commitCursor,
        summary: finalSummary,
        usage,
        modelName: driver.model,
      });
    });
    committed = true;
    await driver.terminateContinuation?.(oldRemoteState);

    log.withFields({
      mode: triggerMode,
      usedFallback,
      cursor: commitCursor,
      ...(selection.hasMoreColdBatches || overflowHalvings > 0 ? { hasMore: true } : {}),
      ...(overflowHalvings > 0 ? { halvings: overflowHalvings } : {}),
      summaryChars: finalSummary.length,
      ms: Date.now() - startedAt,
      in: usage.inputTokens,
      out: usage.outputTokens,
    }).log('Compaction completed');

    return {
      status: 'committed',
      committedCursor: commitCursor,
      usedFallback,
      wasHalved: overflowHalvings > 0,
      overflowHalvings,
    };
  } finally {
    // A remote live-compaction prompt mutates the remote transcript in-place on send;
    // never leave that mutated session warm if compaction fails, aborts, or is discarded.
    if (liveSendEntered && !committed) {
      const staleState = ledger.store.load()?.backendState ?? existingRow?.backendState ?? null;
      if (existingRow && ledger.store.load()?.id === existingRow.id)
        ledger.store.clear();
      await driver.terminateContinuation?.(staleState);
    }
  }
};

/**
 * Two-phase cache-friendly compaction engine shared identically by all agents.
 *
 * - Phase 1 hits the warm session's KV cache with schemas-only tools.
 * - Phase 2 runs bounded prefix-chunked cold summarization (`~60% * maxContextTokens`
 *   per batch) and commits EVERY completed batch atomically to SQLite so giant
 *   backlogs resume cleanly across restarts without holding intermediate summaries
 *   in memory.
 * - Threshold checks combine real server-reported `inputTokens` (anchored on warm
 *   sessions) with fast local estimation so compaction runs independently of Probe.
 */
export const compactAgentWindow = async (params: CompactAgentWindowParams): Promise<boolean> => {
  const {
    label,
    trigger,
    driver,
    ledger,
    systemPrompt,
    toolSchemas,
    config,
    retry,
    history,
    estimateContextTokens,
    signal,
    logger,
  } = params;
  const log = logger.withContext(`compact:${label}`);

  let batchTokenBudget = Math.max(
    MIN_COLD_BATCH_TOKENS,
    Math.floor(config.maxContextTokens * COLD_BATCH_TARGET_RATIO),
  );
  let compactedAny = false;
  let prevCommittedCursor = -1;

  for (;;) {
    signal?.throwIfAborted();
    const existingRow = ledger.store.load();

    if (trigger.mode === 'threshold' && !compactedAny) {
      const currentTokens = estimateContextTokens(trigger.observedInputTokens);
      if (currentTokens < trigger.maxContextTokens) break;
      log.withFields({
        estimatedTokens: currentTokens,
        maxContextTokens: trigger.maxContextTokens,
        warm: ledger.isRowCompatible(existingRow),
      }).log('Context threshold exceeded; compacting window');
    }

    const startEpoch = history.getEpoch?.();
    const selection = await history.selectCompaction({
      mode: trigger.mode,
      lastFedCursor: existingRow?.lastFedCursor ?? 0,
      coldBatchTokenBudget: batchTokenBudget,
      ...(driver.maxImagesAllowed !== undefined ? { maxImagesAllowed: driver.maxImagesAllowed } : {}),
    });
    if (!selection) break;

    const outcome = await executeSingleCompactionBatch({
      label,
      triggerMode: trigger.mode,
      selection,
      existingRow,
      startEpoch,
      driver,
      ledger,
      systemPrompt,
      toolSchemas,
      config,
      retry,
      history,
      signal,
      log,
    });

    if (outcome.status !== 'committed') break;
    compactedAny = true;

    if (outcome.committedCursor <= prevCommittedCursor) break;
    prevCommittedCursor = outcome.committedCursor;

    if (outcome.overflowHalvings > 0) {
      batchTokenBudget = Math.max(
        MIN_COLD_BATCH_TOKENS,
        Math.floor(batchTokenBudget / (2 ** outcome.overflowHalvings)),
      );
    }

    const morePending = outcome.usedFallback
      && (Boolean(selection.hasMoreColdBatches) || outcome.wasHalved);
    if (!morePending) break;
  }

  return compactedAny;
};

export interface RunWithOverflowRecoveryParams<TResult> {
  readonly label: string;
  readonly run: () => Promise<TResult>;
  /** Triggered once on `ProviderError('context_overflow')`; returns `true` when space was reclaimed. */
  readonly onOverflow: () => Promise<boolean>;
  readonly logger: Logger;
}

/** Single `context_overflow -> emergency compaction -> retry once` loop shared by Agents and Probe. */
export const runWithOverflowRecovery = async <TResult>(
  params: RunWithOverflowRecoveryParams<TResult>,
): Promise<TResult> => {
  try {
    return await params.run();
  } catch (error) {
    if (!isProviderError(error, 'context_overflow')) throw error;
    params.logger.withContext(`overflow:${params.label}`).warn('Context overflow encountered; attempting emergency compaction');
    const reclaimed = await params.onOverflow();
    if (!reclaimed) throw error;
    return await params.run();
  }
};
