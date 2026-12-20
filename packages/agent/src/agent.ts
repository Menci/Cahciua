import { createHash } from 'node:crypto';

import { estimateTextTokens } from '@cahciua/context';
import {
  addTokenUsage,
  countPromptImages,
  emptyTokenUsage,
  ProviderError,
} from '@cahciua/contracts';
import type {
  AgentSessionRecord,
  HostToolNotification,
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
import type { TurnRuntime } from './turn-context';
import type {
  Agent,
  AgentActivity,
  AgentConfig,
  AgentDeps,
  AgentPhase,
  AgentStats,
  AgentTurnEvent,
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
  const { role, systemPrompt, tools, compaction, retry } = config;
  const { driver, sessionStore, toolOutputStore, history, describeImage, logger } = deps;
  const maxToolTextBytes = config.maxToolTextBytes ?? DEFAULT_MAX_TOOL_TEXT_BYTES;
  const systemHash = hashSystemPrompt(systemPrompt);
  const log = logger.withContext(`agent:${role}`);

  const ledger = createSessionLedger({
    role,
    backendKind: driver.kind,
    model: driver.model,
    systemHash,
    maxImagesAllowed: driver.maxImagesAllowed,
    sessionStore,
    describeImage,
    logger: log,
  });

  const toolExecutor = createToolExecutor({
    tools,
    toolOutputStore,
    maxToolTextBytes,
    logger,
  });

  const staticOverheadTokens = estimateTextTokens(systemPrompt)
    + estimateTextTokens(JSON.stringify(toolExecutor.schemas));

  const estimateContextTokens = (observedInputTokens?: number): number => {
    const row = sessionStore.load();
    const warm = ledger.isRowCompatible(row);
    if (!history.estimateWindowTokens)
      return observedInputTokens ?? (warm ? row!.lastInputTokens : 0);
    const estimated = history.estimateWindowTokens({
      staticOverheadTokens,
      ...(driver.maxImagesAllowed !== undefined ? { maxImagesAllowed: driver.maxImagesAllowed } : {}),
      ...(warm && row
        ? {
            warmSession: {
              lastFedCursor: row.lastFedCursor,
              lastInputTokens: row.lastInputTokens,
              activeImageCount: row.activeImageCount,
            },
          }
        : {}),
    });
    return Math.max(observedInputTokens ?? 0, estimated);
  };

  let running = false;
  let phase: AgentPhase = 'idle';
  let startedAt: number | undefined;
  let lastTool: string | undefined;
  let toolCallCount = 0;
  const activeTools = new Map<string, string>();
  let activeEventListener: ((event: AgentTurnEvent) => void) | null = null;

  // Monotonic event doorbell so new events arriving during async context/VLM work are never lost.
  let eventVersion = 0;
  let activeRemoteSteerTrigger: (() => void) | null = null;
  const pendingToolNotifications: HostToolNotification[] = [];

  const setPhase = (next: AgentPhase): void => {
    phase = next;
  };

  const emitEvent = (event: AgentTurnEvent): void => {
    activeEventListener?.(event);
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

  const flushInterruptedToolsAndReset = async (logMessage: string): Promise<void> => {
    const existing = sessionStore.load();
    if (!existing) return;
    const oldState = existing.backendState;
    const pending = existing.turnState.status === 'running' ? existing.turnState.pendingTools : [];
    if (pending.length > 0)
      log.withFields({ tools: pending.map(t => t.name) }).warn(logMessage);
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
        estimateContextTokens,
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
    const currentTool = activeTools.values().next().value;
    return {
      running,
      phase,
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(currentTool !== undefined ? { currentTool } : {}),
      ...(lastTool !== undefined ? { lastTool } : {}),
      toolCallCount,
    };
  };

  const executeUnifiedTurn = async (
    context: ContextSource,
    completeStep: (willContinue: boolean) => void,
    signal?: AbortSignal,
  ): Promise<AgentTurnOutcome> => {
    const totalUsage = emptyTokenUsage();
    let forceReseed = false;
    let sessionNotFoundRetried = false;
    let consecutiveZeroStepReseeds = 0;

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

    const recordToolEnd = (executed: ExecutedToolCall): void => {
      lastTool = executed.name;
      activeTools.delete(executed.callId);
      if (executed.recordEvent) {
        history.appendToolCall({
          callId: executed.callId,
          name: executed.name,
          args: executed.args,
          requestedAtMs: executed.requestedAtMs,
          result: executed.content,
        });
      }
      if (activeTools.size > 0) setPhase('running_tools');
      else if (executed.turnControl !== 'continue') setPhase('yielding');
      else setPhase('thinking');
    };

    const rt: TurnRuntime = {
      role,
      systemPrompt,
      retry,
      ledger,
      sessionStore,
      toolExecutor,
      history,
      log,
      signal,
      getEventVersion: () => eventVersion,
      hasPendingToolNotifications: () => pendingToolNotifications.length > 0,
      drainToolNotifications: () => pendingToolNotifications.splice(0, pendingToolNotifications.length),
      requeueToolNotifications: notifications => {
        if (notifications.length > 0) pendingToolNotifications.unshift(...notifications);
      },
      registerRemoteSteerTrigger,
      setPhase,
      completeStep,
      recordToolStart: (callId, name) => {
        activeTools.set(callId, name);
        toolCallCount += 1;
        setPhase('running_tools');
        emitEvent({ type: 'tool_started', callId, name });
      },
      recordToolCompletion: (rowId, pendingTools, executed, counts) => {
        sessionStore.inTransaction(() => {
          recordToolEnd(executed);
          pendingTools.delete(executed.callId);
          sessionStore.update(rowId, {
            activeImageCount: counts.activeImageCount,
            stepCount: counts.stepCount,
            turnState: { status: 'running', pendingTools: [...pendingTools.values()] },
          });
        });
        emitEvent({
          type: 'tool_ended',
          callId: executed.callId,
          name: executed.name,
          turnControl: executed.turnControl,
        });
      },
      recordModelStep: step => {
        sessionStore.recordStep({
          backendKind: driver.kind,
          modelName: driver.model,
          requestedAtMs: step.requestedAtMs,
          durationMs: Math.max(0, step.completedAtMs - step.requestedAtMs),
          fedUpToCursor: step.fedUpToCursor,
          text: step.text,
          ...(step.reasoning ? { reasoning: step.reasoning } : {}),
          toolCalls: step.toolCalls,
          inputTokens: step.usage?.inputTokens ?? 0,
          outputTokens: step.usage?.outputTokens ?? 0,
          cacheReadTokens: step.usage?.cacheReadTokens ?? 0,
          cacheWriteTokens: step.usage?.cacheWriteTokens ?? 0,
          createdAt: step.completedAtMs,
        });
      },
      appendAssistantText: text => {
        if (text.trim().length > 0)
          history.appendAssistantText?.(text);
      },
      prepareSteerDelta: async ({ currentFedCursor, currentImages, signal: steerSignal }) => {
        const delta = await context.loadDelta(currentFedCursor, 'steer');
        if (!delta.hasExternalContent) return { kind: 'none' };
        const incomingImgs = countPromptImages(delta.prompt);
        if (ledger.exceedsWatermark(currentImages, incomingImgs)) {
          ledger.logReseed('steer', currentImages, incomingImgs);
          return { kind: 'reseed' };
        }
        const budgeted = await ledger.budgetDeltaPrompt(delta.prompt, steerSignal);
        return {
          kind: 'steered',
          prompt: budgeted.prompt,
          cursor: Math.max(currentFedCursor, delta.cursor),
          addedImages: budgeted.images,
        };
      },
      addUsage: (usage: TokenUsage) => {
        Object.assign(totalUsage, addTokenUsage(totalUsage, usage));
      },
      resetSession,
      clearAndAdvanceCursor,
      commitIdleAndCursor,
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
        const full = await context.loadFullWindow();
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

      const stepsBeforeAttempt = row.stepCount;
      const attemptInput = {
        row,
        initialPrompt,
        initialNextCursor: nextCursor,
        initialNextImages: nextImages,
        seenEventVersion,
      };
      const attempt = driver.mode === 'host_step'
        ? await runHostStepAttempt(rt, driver, { ...attemptInput, isWarmStart })
        : await runRemoteTurnAttempt(rt, driver, {
          ...attemptInput,
          canRetrySessionNotFound: !sessionNotFoundRetried,
        });

      if (attempt.status === 'reseed') {
        const progressed = (sessionStore.load()?.stepCount ?? 0) > stepsBeforeAttempt;
        if (attempt.sessionNotFound) sessionNotFoundRetried = true;
        await flushInterruptedToolsAndReset('Recorded interrupted tools before mid-turn reseed');
        activeTools.clear();
        noteZeroStepReseed(progressed);
        forceReseed = true;
        continue;
      }
      if (attempt.status === 'aborted') return { status: 'aborted' };
      return {
        status: 'completed',
        usage: totalUsage,
        lastFedCursor: attempt.lastFedCursor,
        finalText: attempt.finalText,
      };
    }
  };

  return {
    role,
    backendKind: driver.kind,
    model: driver.model,
    hasUnfinishedTurn: () => sessionStore.load()?.turnState.status === 'running',
    needsCompaction: () => estimateContextTokens() >= compaction.maxContextTokens,
    getStats,
    getActivity,

    async runTurn(options: RunAgentTurnOptions): Promise<AgentTurnOutcome> {
      const turnStartedAt = Date.now();
      const stepsBefore = sessionStore.load()?.stepCount ?? 0;
      running = true;
      startedAt = turnStartedAt;
      activeTools.clear();
      pendingToolNotifications.length = 0;
      activeEventListener = options.onEvent ?? null;

      let turnStepNumber = 0;
      const completeStep = (willContinue: boolean): void => {
        if (willContinue && options.signal?.aborted) return;
        turnStepNumber += 1;
        emitEvent({ type: 'step_completed', stepNumber: turnStepNumber, willContinue });
      };

      let turnEndedEmitted = false;
      const emitTurnEnded = (): void => {
        if (turnEndedEmitted) return;
        turnEndedEmitted = true;
        emitEvent({ type: 'turn_ended' });
      };

      log.withFields({
        ...(options.triggerLabel ? { trigger: options.triggerLabel } : {}),
        backend: driver.kind,
        model: driver.model,
      }).log('Turn started');

      try {
        // Atomic crash recovery: persist interrupted tools and clear the crashed session row in one transaction.
        if (sessionStore.load()?.turnState.status === 'running')
          await flushInterruptedToolsAndReset('Recovered interrupted tools from prior run');

        // Pre-turn threshold compaction (O(1) no-op for cold or under-budget sessions; uses real inputTokens only).
        await compact({ mode: 'threshold', maxContextTokens: compaction.maxContextTokens }, options.signal);
        if (options.signal?.aborted) {
          log.withFields({ status: 'aborted', ms: Date.now() - turnStartedAt }).log('Turn completed');
          return { status: 'aborted' };
        }

        const outcome = await runWithOverflowRecovery({
          label: role,
          logger,
          run: () => executeUnifiedTurn(options.context, completeStep, options.signal),
          onOverflow: () => compact({ mode: 'overflow' }, options.signal),
        });
        // Notify observers before post-turn eager compaction so UI indicators (e.g. typing) stop immediately.
        emitTurnEnded();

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

          if (compaction.eager && !options.signal?.aborted)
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
        emitTurnEnded();
        running = false;
        activeTools.clear();
        pendingToolNotifications.length = 0;
        activeRemoteSteerTrigger = null;
        setPhase('idle');
        activeEventListener = null;
      }
    },

    compact,

    notifyNewEvents(): void {
      eventVersion += 1;
      activeRemoteSteerTrigger?.();
    },

    injectToolNotification(notification: HostToolNotification): boolean {
      if (!running) return false;
      if (notification.text.trim().length === 0) return true;
      pendingToolNotifications.push(notification);
      activeRemoteSteerTrigger?.();
      return true;
    },

    reset: resetSession,

    async dispose(options?: { readonly closeRemote?: boolean }): Promise<void> {
      if (options?.closeRemote) await resetSession();
      await driver.dispose();
    },
  };
};
