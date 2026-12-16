import {
  addTokenUsage,
  emptyTokenUsage,
  flattenPromptEnvelope,
  isProviderError,
} from '@cahciua/contracts';
import type {
  PromptEnvelope,
  TokenUsage,
  ToolSchema,
} from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';

import { retryProviderCall } from './retry';
import type { RetryPolicy } from './retry';
import type { SessionLedger } from './session-ledger';
import type { AgentCompactionConfig, AgentDriver, AgentHistory } from './types';

export type CompactionTrigger =
  | { readonly mode: 'threshold'; readonly maxContextTokens: number; readonly observedInputTokens?: number }
  | { readonly mode: 'manual' }
  | { readonly mode: 'overflow' };

export type CompactionMode = CompactionTrigger['mode'];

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
  readonly signal?: AbortSignal;
  readonly logger: Logger;
}

/**
 * Two-phase cache-friendly compaction engine shared identically by all agents.
 * Phase 1 hits the warm session's KV cache with schemas-only tools; Phase 2
 * runs cold summarization with binary-halving overflow fallback. Threshold
 * checks rely strictly on real provider-reported `inputTokens`. Commits session
 * clear and cursor advance atomically in one SQLite transaction after re-checking
 * abort and window epoch.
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
    signal,
    logger,
  } = params;
  const log = logger.withContext(`compact:${label}`);
  const existingRow = ledger.store.load();

  if (trigger.mode === 'threshold') {
    const observed = trigger.observedInputTokens ?? existingRow?.lastInputTokens ?? 0;
    if (observed < trigger.maxContextTokens) return false;
    log.withFields({ observed, maxContextTokens: trigger.maxContextTokens }).log('Context threshold exceeded; compacting window');
  }

  const startEpoch = history.getEpoch?.();
  const selection = await history.selectCompaction({
    mode: trigger.mode,
    lastFedCursor: existingRow?.lastFedCursor ?? 0,
  });

  if (!selection) return false;

  const startedAt = Date.now();
  let summary: string | null = null;
  let usage: TokenUsage = emptyTokenUsage();
  let usedFallback = false;
  let liveSendEntered = false;
  let committed = false;

  try {
    // Phase 1: Cache-friendly live compaction against the warm idle session.
    if (
      trigger.mode !== 'overflow'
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

    // Phase 2: Cold fallback compaction with binary-halving chunk support on overflow.
    if (summary === null) {
      usedFallback = true;
      const coldUsage = emptyTokenUsage();
      const compactRange = async (
        range: { start: number; end: number } | undefined,
        summaryOverride?: string,
        prebuilt?: { readonly prompt: PromptEnvelope; readonly itemCount: number },
      ): Promise<string> => {
        signal?.throwIfAborted();
        const built = prebuilt ?? selection.buildFallbackSlice({
          ...(range ? { range } : {}),
          ...(summaryOverride !== undefined ? { summaryOverride } : {}),
        });
        const fullPrompt = appendVolatileInstruction(built.prompt, config.fallbackInstruction);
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
          Object.assign(coldUsage, addTokenUsage(coldUsage, res.usage));
          const text = res.text.trim();
          if (text.length === 0)
            throw new Error('Cold compaction returned an empty summary');
          return text;
        } catch (error) {
          if (signal?.aborted) throw error;
          if (!isProviderError(error, 'context_overflow') || built.itemCount <= 1)
            throw error;

          const start = range?.start ?? 0;
          const end = range?.end ?? built.itemCount;
          if (end - start <= 1) throw error;
          const mid = start + Math.floor((end - start) / 2);
          log.withFields({ start, mid, end }).warn('Cold compaction overflowed; binary-halving range');
          const firstHalfSummary = await compactRange({ start, end: mid }, summaryOverride);
          return await compactRange({ start: mid, end }, firstHalfSummary);
        }
      };

      const probe = selection.buildFallbackSlice();
      summary = flattenPromptEnvelope(probe.prompt).length === 0
        ? ''
        : await compactRange(undefined, undefined, probe);
      usage = coldUsage;
    }

    signal?.throwIfAborted();
    if (startEpoch !== undefined && history.getEpoch?.() !== startEpoch) {
      log.withFields({ startEpoch, currentEpoch: history.getEpoch?.() })
        .warn('Window epoch advanced during compaction; discarding stale summary');
      return false;
    }

    const finalSummary = summary;
    const oldRemoteState = ledger.store.load()?.backendState ?? null;
    ledger.store.inTransaction(() => {
      ledger.store.clear();
      history.commitCompaction({
        nextCursor: selection.nextCursor,
        summary: finalSummary,
        usage,
        modelName: driver.model,
      });
    });
    committed = true;
    await driver.terminateContinuation?.(oldRemoteState);

    log.withFields({
      mode: trigger.mode,
      usedFallback,
      cursor: selection.nextCursor,
      summaryChars: summary.length,
      ms: Date.now() - startedAt,
      in: usage.inputTokens,
      out: usage.outputTokens,
    }).log('Compaction completed');
    return true;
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
