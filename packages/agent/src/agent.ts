import { createHash } from 'node:crypto';

import { contentToToolResultParts } from '@cahciua/context';
import {
  addTokenUsage,
  countPromptImages,
  emptyTokenUsage,
  ProviderError,
} from '@cahciua/contracts';
import type {
  AgentSessionRecord,
  PromptEnvelope,
  TokenUsage,
  UpdateAgentSessionPatch,
} from '@cahciua/contracts';

import { compactAgentWindow, runWithOverflowRecovery } from './compaction';
import type { CompactionTrigger } from './compaction';
import { runHostStepAttempt } from './host-step-turn';
import { runRemoteTurnAttempt } from './remote-turn';
import { createSessionLedger } from './session-ledger';
import { createToolExecutor, DEFAULT_MAX_TOOL_TEXT_BYTES } from './tool-executor';
import type { ExecutedToolCall } from './tool-types';
import type {
  Agent,
  AgentActivity,
  AgentConfig,
  AgentDeps,
  AgentPhase,
  AgentStats,
  AgentTurnOutcome,
  ContextSource,
  RunAgentTurnOptions,
} from './types';

const MAX_CONSECUTIVE_ZERO_STEP_RESEEDS = 3;

const hashSystemPrompt = (systemPrompt: string): string =>
  createHash('sha256').update(systemPrompt).digest('hex');

/**
 * Unified role-agnostic agent runtime shared identically by Primary and
 * Subagents across both LLM (`host_step`) and ACP (`remote_turn`) drivers.
 * Owns the turn lifecycle, `SessionLedger`, `ToolExecutor`, atomic SQLite
 * crash recovery & completion commits, two-phase compaction, overflow
 * recovery, and phase tracking.
 */
export const createAgent = (config: AgentConfig, deps: AgentDeps): Agent => {
  const { role, systemPrompt, tools, compaction, retry, completionGuard } = config;
  const { driver, sessionStore, toolOutputStore, history, backgroundTasks, describeImage, logger } = deps;
  const maxToolTextBytes = config.maxToolTextBytes ?? DEFAULT_MAX_TOOL_TEXT_BYTES;
  const systemHash = hashSystemPrompt(systemPrompt);
  const log = logger.withContext(`agent:${role}`);

  const ledger = createSessionLedger({
    role,
    backendKind: driver.kind,
    model: driver.model,
    systemHash,
    maxImagesAllowed: driver.maxImagesAllowed,
    isContinuationValid: driver.isContinuationValid,
    sessionStore,
    describeImage,
    logger: log,
  });

  const toolExecutor = createToolExecutor({
    tools,
    toolOutputStore,
    maxToolTextBytes,
    ...(backgroundTasks ? { backgroundTasks } : {}),
    logger,
  });

  let running = false;
  let phase: AgentPhase = 'idle';
  let startedAt: number | undefined;
  let lastTool: string | undefined;
  let toolCallCount = 0;
  const activeTools = new Map<string, string>();
  let activePhaseListener: ((next: AgentPhase) => void) | null = null;

  // Monotonic event doorbell so new events arriving during async context/VLM work are never lost.
  let eventVersion = 0;
  let activeRemoteSteerTrigger: (() => void) | null = null;

  const setPhase = (next: AgentPhase): void => {
    if (phase === next) return;
    phase = next;
    activePhaseListener?.(next);
  };

  const registerRemoteSteerTrigger = (trigger: () => void): (() => void) => {
    activeRemoteSteerTrigger = trigger;
    return () => {
      if (activeRemoteSteerTrigger === trigger) activeRemoteSteerTrigger = null;
    };
  };

  const resetSession = async (): Promise<void> => {
    const persistedState = sessionStore.load()?.backendState ?? null;
    sessionStore.clear();
    await driver.terminateContinuation?.(persistedState);
  };

  const clearAndAdvanceCursor = async (fedCursor: number): Promise<void> => {
    const persistedState = sessionStore.load()?.backendState ?? null;
    sessionStore.inTransaction(() => {
      sessionStore.clear();
      if (fedCursor > 0) history.advanceCursor(fedCursor);
    });
    await driver.terminateContinuation?.(persistedState);
  };

  const commitIdleAndCursor = (
    rowId: number,
    patch: UpdateAgentSessionPatch,
    fedCursor: number,
  ): void => {
    sessionStore.inTransaction(() => {
      sessionStore.update(rowId, { ...patch, turnState: { status: 'idle' } });
      if (fedCursor > 0) history.advanceCursor(fedCursor);
    });
  };

  const compact = async (trigger: CompactionTrigger, signal?: AbortSignal): Promise<boolean> => {
    const prevPhase = phase;
    if (running) setPhase('compacting');
    try {
      return await compactAgentWindow({
        label: role,
        trigger,
        driver,
        ledger,
        systemPrompt,
        toolSchemas: toolExecutor.schemas,
        config: compaction,
        retry,
        history,
        resetSession,
        signal,
        logger,
      });
    } finally {
      if (running) setPhase(prevPhase === 'compacting' ? 'idle' : prevPhase);
    }
  };

  const getStats = (): AgentStats => {
    const row = sessionStore.load();
    return {
      warm: ledger.isRowCompatible(row),
      lastFedCursor: row?.lastFedCursor ?? 0,
      lastInputTokens: row?.lastInputTokens ?? 0,
      activeImageCount: row?.activeImageCount ?? 0,
      stepCount: row?.stepCount ?? 0,
    };
  };

  const getActivity = (): AgentActivity => {
    const snapshot = [...activeTools.values()];
    return {
      running,
      phase,
      ...(startedAt !== undefined ? { startedAt } : {}),
      activeTools: snapshot,
      ...(snapshot[0] !== undefined ? { currentTool: snapshot[0] } : {}),
      ...(lastTool !== undefined ? { lastTool } : {}),
      toolCallCount,
    };
  };

  const executeUnifiedTurn = async (
    context: ContextSource,
    signal?: AbortSignal,
  ): Promise<AgentTurnOutcome> => {
    const totalUsage = emptyTokenUsage();
    let forceReseed = false;
    let sessionNotFoundRetried = false;
    let consecutiveZeroStepReseeds = 0;
    let remindersSent = 0;
    let turnToolCalls = 0;

    const addUsage = (usage: TokenUsage): void => {
      Object.assign(totalUsage, addTokenUsage(totalUsage, usage));
    };

    const recordToolStart = (callId: string, name: string): void => {
      activeTools.set(callId, name);
      toolCallCount += 1;
      turnToolCalls += 1;
      setPhase('running_tools');
    };

    const recordToolEnd = (executed: ExecutedToolCall): void => {
      lastTool = executed.name;
      activeTools.delete(executed.callId);
      if (executed.recordEvent) {
        history.appendToolCall({
          callId: executed.callId,
          name: executed.name,
          args: executed.args,
          requestedAtMs: executed.requestedAtMs,
          result: contentToToolResultParts(executed.content),
        });
      }
      if (activeTools.size > 0) setPhase('running_tools');
      else if (executed.turnControl !== 'continue') setPhase('yielding');
      else setPhase('thinking');
    };

    const consumeCompletionReminder = (): string | null => {
      const reminder = completionGuard?.check({
        remindersSent,
        toolCallsInTurn: turnToolCalls,
      }) ?? null;
      if (!reminder) return null;
      remindersSent += 1;
      log.withFields({ remindersSent, mode: driver.mode }).log('Completion guard triggered follow-up step');
      return reminder;
    };

    const noteZeroStepReseed = (progressed: boolean): void => {
      if (progressed) {
        consecutiveZeroStepReseeds = 0;
        return;
      }
      consecutiveZeroStepReseeds += 1;
      if (consecutiveZeroStepReseeds > MAX_CONSECUTIVE_ZERO_STEP_RESEEDS) {
        throw new ProviderError(
          'fatal',
          `Agent ${role} exceeded ${MAX_CONSECUTIVE_ZERO_STEP_RESEEDS} consecutive zero-progress reseeds`,
        );
      }
    };

    while (true) {
      if (signal?.aborted) return { status: 'aborted' };

      const existing = sessionStore.load();
      const seenEventVersion = eventVersion;
      let row: AgentSessionRecord;
      let initialPrompt: PromptEnvelope;
      let nextCursor: number;
      let nextImages: number;
      let isWarmStart: boolean;

      if (!forceReseed && ledger.isRowCompatible(existing)) {
        const delta = await context.loadDelta(existing.lastFedCursor, 'turn_start');
        const deltaImages = countPromptImages(delta.prompt);

        if (ledger.exceedsWatermark(existing.activeImageCount, deltaImages)) {
          ledger.logReseed('turn_start', existing.activeImageCount, deltaImages);
          await resetSession();
          noteZeroStepReseed(false);
          forceReseed = true;
          continue;
        }

        const budgetedDelta = await ledger.budgetDeltaPrompt(delta.prompt, signal);
        row = existing;
        initialPrompt = budgetedDelta.prompt;
        nextCursor = Math.max(row.lastFedCursor, delta.cursor);
        nextImages = row.activeImageCount + budgetedDelta.images;
        isWarmStart = true;
      } else {
        forceReseed = false;
        if (existing) await resetSession();
        const full = await context.loadFullWindow(existing ? 'reseed' : 'turn_start');
        const budgeted = await ledger.budgetSeedPrompt(full.prompt, signal);
        row = sessionStore.replace({
          backendKind: ledger.backendKind,
          modelName: ledger.model,
          systemHash: ledger.systemHash,
          turnState: { status: 'running', pendingTools: [] },
        });
        initialPrompt = budgeted.prompt;
        nextCursor = full.cursor;
        nextImages = budgeted.images;
        isWarmStart = false;
      }

      if (signal?.aborted) return { status: 'aborted' };

      const sharedAttempt = {
        role,
        systemPrompt,
        retry,
        ledger,
        sessionStore,
        toolExecutor,
        history,
        context,
        log,
        signal,
        row,
        initialPrompt,
        initialNextCursor: nextCursor,
        initialNextImages: nextImages,
        seenEventVersion,
        getEventVersion: () => eventVersion,
        setPhase,
        recordToolStart,
        recordToolEnd,
        addUsage,
        onProgress: () => { consecutiveZeroStepReseeds = 0; },
        consumeCompletionReminder,
        resetSession,
        clearAndAdvanceCursor,
        commitIdleAndCursor,
      };

      const attempt = driver.mode === 'host_step'
        ? await runHostStepAttempt({ ...sharedAttempt, driver, isWarmStart })
        : await runRemoteTurnAttempt({
          ...sharedAttempt,
          driver,
          canRetrySessionNotFound: !sessionNotFoundRetried,
          registerRemoteSteerTrigger,
        });

      if (attempt.status === 'reseed') {
        if ('sessionNotFound' in attempt && attempt.sessionNotFound)
          sessionNotFoundRetried = true;
        await resetSession();
        noteZeroStepReseed(attempt.progressed);
        forceReseed = true;
        continue;
      }
      if (attempt.status === 'aborted') return { status: 'aborted' };
      return {
        status: 'completed',
        usage: totalUsage,
        lastFedCursor: attempt.lastFedCursor,
        terminated: attempt.terminated,
      };
    }
  };

  return {
    role,
    backendKind: driver.kind,
    model: driver.model,
    hasWarmSession: () => ledger.isRowCompatible(sessionStore.load()),
    hasUnfinishedTurn: () => sessionStore.load()?.turnState.status === 'running',
    getStats,
    getActivity,

    async runTurn(options: RunAgentTurnOptions): Promise<AgentTurnOutcome> {
      const turnStartedAt = Date.now();
      const stepsBefore = sessionStore.load()?.stepCount ?? 0;
      running = true;
      startedAt = turnStartedAt;
      activeTools.clear();
      activePhaseListener = options.onPhaseChange ?? null;

      log.withFields({
        ...(options.triggerLabel ? { trigger: options.triggerLabel } : {}),
        backend: driver.kind,
        model: driver.model,
      }).log('Turn started');

      try {
        // Atomic crash recovery: persist interrupted tools and clear the crashed session row in one transaction.
        const existing = sessionStore.load();
        if (existing?.turnState.status === 'running') {
          const oldState = existing.backendState;
          const pending = existing.turnState.pendingTools;
          if (pending.length > 0) {
            log.withFields({ tools: pending.map(t => t.name) })
              .warn('Recovered interrupted tools from prior run');
          }
          const now = Date.now();
          sessionStore.inTransaction(() => {
            for (const tool of pending) {
              history.appendToolCall({
                callId: tool.callId,
                name: tool.name,
                args: tool.args,
                requestedAtMs: now,
              });
            }
            sessionStore.clear();
          });
          await driver.terminateContinuation?.(oldState);
        }

        // Pre-turn threshold compaction (O(1) no-op for cold or under-budget sessions; uses real inputTokens only).
        await compact({ mode: 'threshold', maxContextTokens: compaction.maxContextTokens }, options.signal);
        if (options.signal?.aborted) {
          log.withFields({ status: 'aborted', ms: Date.now() - turnStartedAt }).log('Turn completed');
          return { status: 'aborted' };
        }

        const outcome = await runWithOverflowRecovery({
          label: role,
          logger,
          run: () => executeUnifiedTurn(options.context, options.signal),
          onOverflow: () => compact({ mode: 'overflow' }, options.signal),
        });

        const ms = Date.now() - turnStartedAt;
        if (outcome.status === 'completed') {
          const stats = getStats();
          log.withFields({
            status: 'completed',
            ms,
            steps: Math.max(0, stats.stepCount - stepsBefore),
            in: outcome.usage.inputTokens,
            out: outcome.usage.outputTokens,
            ...(outcome.usage.cacheReadTokens > 0 ? { cacheRead: outcome.usage.cacheReadTokens } : {}),
            ...(outcome.usage.cacheWriteTokens > 0 ? { cacheWrite: outcome.usage.cacheWriteTokens } : {}),
            images: stats.activeImageCount,
            cursor: outcome.lastFedCursor,
          }).log('Turn completed');

          if (compaction.eager && !outcome.terminated && !options.signal?.aborted)
            await compact({ mode: 'threshold', maxContextTokens: compaction.maxContextTokens }, options.signal);
        } else {
          log.withFields({ status: 'aborted', ms }).log('Turn completed');
        }

        return outcome;
      } catch (error) {
        if (options.signal?.aborted) {
          log.withFields({ status: 'aborted', ms: Date.now() - turnStartedAt }).log('Turn completed');
          return { status: 'aborted' };
        }
        throw error;
      } finally {
        running = false;
        activeTools.clear();
        activeRemoteSteerTrigger = null;
        setPhase('idle');
        activePhaseListener = null;
      }
    },

    compact,

    notifyNewEvents(): void {
      eventVersion += 1;
      activeRemoteSteerTrigger?.();
    },

    reset: resetSession,

    async dispose(options?: { readonly closeRemote?: boolean }): Promise<void> {
      if (options?.closeRemote) await resetSession();
      await driver.dispose({ closeRemote: false });
    },
  };
};
