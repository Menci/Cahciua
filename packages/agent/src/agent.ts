import { createHash } from 'node:crypto';

import { contentToToolResultParts } from '@cahciua/context';
import {
  addTokenUsage,
  countContentImages,
  countPromptImages,
  emptyTokenUsage,
  isProviderError,
  plainPrompt,
  ProviderError,
} from '@cahciua/contracts';
import type {
  AgentSessionRecord,
  PromptEnvelope,
  ToolCall,
  UpdateAgentSessionPatch,
} from '@cahciua/contracts';

import { compactAgentWindow, runWithOverflowRecovery } from './compaction';
import type { CompactionTrigger } from './compaction';
import { retryProviderCall } from './retry';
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
 * Owns the sole turn state machine, `SessionLedger`, `ToolExecutor`, atomic
 * SQLite crash recovery & completion commits, bounded retry, dirty-failure
 * quarantine, two-phase compaction, overflow recovery, and phase tracking.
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
      let seenEventVersion = eventVersion;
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
          noteZeroStepReseed(false);
          await resetSession();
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

      let currentFedCursor = row.lastFedCursor;
      let currentImages = row.activeImageCount;
      let currentSteps = row.stepCount;
      let attemptProgressed = false;

      if (driver.mode === 'host_step') {
        const session = driver.openSession({
          systemPrompt,
          state: row.backendState,
          initialChunks: isWarmStart ? sessionStore.loadChunks(row.id) : [],
        });

        let pendingUserPrompt: PromptEnvelope | undefined = initialPrompt;
        let hasUnansweredToolCalls = false;
        let restartedForReseed = false;

        const tryQueueSteer = async (): Promise<'none' | 'steered' | 'reseed'> => {
          if (eventVersion === seenEventVersion) return 'none';
          seenEventVersion = eventVersion;
          const steerDelta = await context.loadDelta(currentFedCursor, 'steer');
          if (!steerDelta.hasExternalContent) return 'none';
          const incomingImgs = countPromptImages(steerDelta.prompt);
          if (ledger.exceedsWatermark(currentImages, incomingImgs)) {
            ledger.logReseed('steer', currentImages, incomingImgs);
            noteZeroStepReseed(attemptProgressed);
            await resetSession();
            forceReseed = true;
            restartedForReseed = true;
            return 'reseed';
          }
          const budgeted = await ledger.budgetDeltaPrompt(steerDelta.prompt, signal);
          pendingUserPrompt = budgeted.prompt;
          nextCursor = Math.max(currentFedCursor, steerDelta.cursor);
          nextImages = currentImages + budgeted.images;
          return 'steered';
        };

        try {
          while (true) {
            if (signal?.aborted) return { status: 'aborted' };
            setPhase('thinking');

            const promptToSend = pendingUserPrompt;
            const stepRes = await retryProviderCall(
              () => session.step({
                ...(promptToSend ? { userPrompt: promptToSend } : {}),
                tools: toolExecutor.schemas,
                signal,
              }),
              { ...retry, signal, logger: log, label: role },
            );

            pendingUserPrompt = undefined;
            currentFedCursor = Math.max(currentFedCursor, nextCursor);
            currentImages = nextImages;
            currentSteps += 1;
            attemptProgressed = true;
            consecutiveZeroStepReseeds = 0;
            Object.assign(totalUsage, addTokenUsage(totalUsage, stepRes.usage));

            const pendingMap = new Map<string, ToolCall>(stepRes.toolCalls.map(c => [c.callId, c]));
            const newChunks = session.drainPendingChunks();
            sessionStore.inTransaction(() => {
              sessionStore.update(row.id, {
                backendState: session.getState(),
                lastFedCursor: currentFedCursor,
                lastInputTokens: stepRes.usage.inputTokens,
                activeImageCount: currentImages,
                stepCount: currentSteps,
                turnState: { status: 'running', pendingTools: stepRes.toolCalls },
              });
              if (newChunks.length > 0) sessionStore.appendChunks(row.id, newChunks);
            });
            hasUnansweredToolCalls = stepRes.toolCalls.length > 0;

            if (stepRes.text.trim().length > 0)
              history.appendAssistantText?.(stepRes.text);

            if (stepRes.toolCalls.length === 0) {
              const steer = await tryQueueSteer();
              if (steer === 'steered') continue;
              if (steer === 'reseed') break;

              const reminder = completionGuard?.check({
                remindersSent,
                toolCallsInTurn: turnToolCalls,
              }) ?? null;
              if (reminder) {
                remindersSent += 1;
                pendingUserPrompt = plainPrompt([{ kind: 'text', text: reminder }]);
                nextCursor = currentFedCursor;
                nextImages = currentImages;
                log.withFields({ remindersSent }).log('Completion guard triggered follow-up step');
                continue;
              }

              commitIdleAndCursor(row.id, {}, currentFedCursor);
              return { status: 'completed', usage: totalUsage, lastFedCursor: currentFedCursor, terminated: false };
            }

            const executed = await toolExecutor.executeBatch(stepRes.toolCalls, {
              signal,
              onToolStart: recordToolStart,
              onToolEnd: item => {
                sessionStore.inTransaction(() => {
                  recordToolEnd(item);
                  pendingMap.delete(item.callId);
                  sessionStore.update(row.id, {
                    activeImageCount: currentImages,
                    stepCount: currentSteps,
                    turnState: { status: 'running', pendingTools: [...pendingMap.values()] },
                  });
                });
              },
            });
            if (signal?.aborted) return { status: 'aborted' };

            const shouldTerminate = executed.some(r => r.turnControl === 'terminate');
            const shouldYield = !shouldTerminate && executed.every(r => r.turnControl === 'yield');

            const budgetedResults = await Promise.all(executed.map(async item => ({
              callId: item.callId,
              content: await ledger.budgetPartsZeroCap(item.content, signal),
            })));

            const toolImages = budgetedResults.reduce((sum, r) => sum + countContentImages(r.content), 0);
            if (ledger.exceedsWatermark(currentImages, toolImages)) {
              ledger.logReseed('tool_result', currentImages, toolImages);
              noteZeroStepReseed(attemptProgressed);
              if (shouldTerminate || shouldYield) {
                await clearAndAdvanceCursor(currentFedCursor);
                return {
                  status: 'completed',
                  usage: totalUsage,
                  lastFedCursor: currentFedCursor,
                  terminated: shouldTerminate,
                };
              }
              await resetSession();
              forceReseed = true;
              restartedForReseed = true;
              break;
            }

            session.recordToolResults(budgetedResults);
            hasUnansweredToolCalls = false;
            currentImages += toolImages;
            nextImages = currentImages;
            const resultChunks = session.drainPendingChunks();
            sessionStore.inTransaction(() => {
              sessionStore.update(row.id, {
                backendState: session.getState(),
                activeImageCount: currentImages,
                turnState: { status: 'running', pendingTools: [] },
              });
              if (resultChunks.length > 0) sessionStore.appendChunks(row.id, resultChunks);
            });

            if (shouldTerminate) {
              commitIdleAndCursor(row.id, {}, currentFedCursor);
              return { status: 'completed', usage: totalUsage, lastFedCursor: currentFedCursor, terminated: true };
            }

            const steer = await tryQueueSteer();
            if (steer === 'steered') continue;
            if (steer === 'reseed') break;

            if (shouldYield) {
              commitIdleAndCursor(row.id, {}, currentFedCursor);
              return { status: 'completed', usage: totalUsage, lastFedCursor: currentFedCursor, terminated: false };
            }
          }
        } catch (error) {
          if (signal?.aborted) return { status: 'aborted' };
          // Never leave unanswered `tool_use` chunks in an idle warm session; quarantine by resetting cleanly.
          if (currentSteps === 0 || hasUnansweredToolCalls)
            await resetSession();
          else
            sessionStore.update(row.id, { turnState: { status: 'idle' } });
          throw error;
        }

        if (!restartedForReseed) break;
        continue;
      }

      // Remote-turn driver (ACP): unified turn scope with send fence, structured steer draining, and quarantine.
      const session = await driver.acquireSession({
        systemPrompt,
        state: row.backendState,
        tools: toolExecutor.schemas,
      });
      if (signal?.aborted) return { status: 'aborted' };

      let remotePrompt = initialPrompt;
      let isReminderPrompt = false;
      let restartedForReseed = false;

      while (true) {
        if (signal?.aborted) return { status: 'aborted' };

        const turnAbort = new AbortController();
        const onExternalAbort = (): void => turnAbort.abort(signal?.reason);
        signal?.addEventListener('abort', onExternalAbort, { once: true });

        let sendEntered = false;
        let terminatedByTool = false;
        let reseedRequested = false;
        const pendingTools = new Map<string, ToolCall>();

        // Structured steer runner: always aborted and awaited before any turn teardown or commit.
        let steerActive = true;
        let steerQueued = false;
        let steerPromise: Promise<void> | null = null;

        const drainSteer = async (): Promise<void> => {
          do {
            steerQueued = false;
            if (!steerActive || turnAbort.signal.aborted) return;
            seenEventVersion = eventVersion;
            const delta = await context.loadDelta(currentFedCursor, 'steer');
            if (!steerActive || turnAbort.signal.aborted || !delta.hasExternalContent) continue;

            const incomingImgs = countPromptImages(delta.prompt);
            if (ledger.exceedsWatermark(currentImages, incomingImgs)) {
              ledger.logReseed('steer', currentImages, incomingImgs);
              reseedRequested = true;
              turnAbort.abort(new Error('Image watermark exceeded during steer; re-seeding'));
              return;
            }
            const budgeted = await ledger.budgetDeltaPrompt(delta.prompt, turnAbort.signal);
            if (!steerActive || turnAbort.signal.aborted) return;
            if (ledger.exceedsWatermark(currentImages, budgeted.images)) {
              ledger.logReseed('steer', currentImages, budgeted.images);
              reseedRequested = true;
              turnAbort.abort(new Error('Image watermark exceeded during steer; re-seeding'));
              return;
            }

            const steered = await session.steer(budgeted.prompt);
            if (steered && steerActive) {
              currentImages += budgeted.images;
              currentFedCursor = Math.max(currentFedCursor, delta.cursor);
              sessionStore.update(row.id, {
                lastFedCursor: currentFedCursor,
                activeImageCount: currentImages,
              });
              log.withFields({ cursor: currentFedCursor, images: currentImages }).log('Steered active remote turn');
            }
          } while (steerQueued && steerActive && !turnAbort.signal.aborted);
        };

        const triggerSteer = (): void => {
          if (!steerActive || turnAbort.signal.aborted) return;
          if (steerPromise) {
            steerQueued = true;
            return;
          }
          steerPromise = drainSteer()
            .catch(err => log.withError(err).debug('Remote mid-turn steer skipped'))
            .finally(() => {
              steerPromise = null;
            });
        };

        const stopAndDrainSteer = async (): Promise<void> => {
          steerActive = false;
          if (activeRemoteSteerTrigger === triggerSteer) activeRemoteSteerTrigger = null;
          if (steerPromise) await steerPromise.catch(() => undefined);
        };

        // Mark turn as running BEFORE wire send, but NEVER advance `lastFedCursor` or `activeImageCount`
        // until `onSendEntered` proves the prompt actually entered the remote transport.
        sessionStore.update(row.id, {
          turnState: { status: 'running', pendingTools: [] },
        });
        setPhase('thinking');

        const finalizeRemoteIdle = async (inputTokens?: number): Promise<AgentTurnOutcome> => {
          if (!session.isHealthy()) {
            await clearAndAdvanceCursor(currentFedCursor);
            return {
              status: 'completed',
              usage: totalUsage,
              lastFedCursor: currentFedCursor,
              terminated: terminatedByTool,
            };
          }
          commitIdleAndCursor(row.id, {
            backendState: session.getState(),
            lastFedCursor: currentFedCursor,
            ...(inputTokens !== undefined ? { lastInputTokens: inputTokens } : {}),
            activeImageCount: currentImages,
            stepCount: currentSteps + 1,
          }, currentFedCursor);
          return {
            status: 'completed',
            usage: totalUsage,
            lastFedCursor: currentFedCursor,
            terminated: terminatedByTool,
          };
        };

        try {
          const promptForCall = remotePrompt;
          const res = await retryProviderCall(
            () => session.runTurn(promptForCall, {
              signal: turnAbort.signal,
              onSendEntered: () => {
                sendEntered = true;
                if (!isReminderPrompt) {
                  currentFedCursor = Math.max(currentFedCursor, nextCursor);
                  currentImages = nextImages;
                }
                sessionStore.update(row.id, {
                  backendState: session.getState(),
                  lastFedCursor: currentFedCursor,
                  activeImageCount: currentImages,
                  turnState: { status: 'running', pendingTools: [] },
                });
                activeRemoteSteerTrigger = triggerSteer;
                if (eventVersion !== seenEventVersion) triggerSteer();
              },
              onToolCall: async ({ name, args, signal: callSignal }) => {
                const callId = `acp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
                currentSteps += 1;
                attemptProgressed = true;
                consecutiveZeroStepReseeds = 0;
                pendingTools.set(callId, { callId, name, args: JSON.stringify(args) });
                sessionStore.update(row.id, {
                  stepCount: currentSteps,
                  turnState: { status: 'running', pendingTools: [...pendingTools.values()] },
                });

                const effectiveSignal = callSignal ?? turnAbort.signal;
                const executed = await toolExecutor.execute(
                  { callId, name, args },
                  {
                    signal: effectiveSignal,
                    onToolStart: recordToolStart,
                    onToolEnd: item => {
                      sessionStore.inTransaction(() => {
                        recordToolEnd(item);
                        pendingTools.delete(callId);
                        sessionStore.update(row.id, {
                          activeImageCount: currentImages,
                          stepCount: currentSteps,
                          turnState: { status: 'running', pendingTools: [...pendingTools.values()] },
                        });
                      });
                    },
                  },
                );

                const budgeted = await ledger.budgetPartsZeroCap(executed.content, effectiveSignal);
                const imgs = countContentImages(budgeted);

                if (executed.turnControl === 'terminate') {
                  terminatedByTool = true;
                  turnAbort.abort(new Error('Terminated by tool'));
                } else if (ledger.exceedsWatermark(currentImages, imgs)) {
                  ledger.logReseed('tool_result', currentImages, imgs);
                  reseedRequested = true;
                  turnAbort.abort(new Error('Image watermark exceeded; re-seeding'));
                  return [{ kind: 'text', text: 'Image budget exceeded; session is re-seeding with full context.' }];
                } else if (imgs > 0) {
                  currentImages += imgs;
                  sessionStore.update(row.id, { activeImageCount: currentImages });
                }
                return budgeted;
              },
            }),
            {
              ...retry,
              signal: turnAbort.signal,
              logger: log,
              label: role,
              canRetry: () => !sendEntered && !terminatedByTool && !reseedRequested,
            },
          );

          await stopAndDrainSteer();
          attemptProgressed = true;
          consecutiveZeroStepReseeds = 0;
          Object.assign(totalUsage, addTokenUsage(totalUsage, res.usage));

          if (terminatedByTool) return await finalizeRemoteIdle(res.usage.inputTokens);
          if (reseedRequested) {
            noteZeroStepReseed(attemptProgressed);
            await resetSession();
            forceReseed = true;
            restartedForReseed = true;
            break;
          }
          if (signal?.aborted) {
            if (!session.isHealthy()) await resetSession();
            return { status: 'aborted' };
          }

          if (res.text.trim().length > 0)
            history.appendAssistantText?.(res.text);

          const reminder = completionGuard?.check({
            remindersSent,
            toolCallsInTurn: turnToolCalls,
          }) ?? null;
          if (reminder && session.isHealthy()) {
            remindersSent += 1;
            currentSteps += 1;
            sessionStore.update(row.id, {
              backendState: session.getState(),
              lastFedCursor: currentFedCursor,
              lastInputTokens: res.usage.inputTokens,
              activeImageCount: currentImages,
              stepCount: currentSteps,
            });
            remotePrompt = plainPrompt([{ kind: 'text', text: reminder }]);
            isReminderPrompt = true;
            log.withFields({ remindersSent }).log('Completion guard triggered remote follow-up step');
            continue;
          }

          return await finalizeRemoteIdle(res.usage.inputTokens);
        } catch (error) {
          await stopAndDrainSteer();
          if (terminatedByTool) return await finalizeRemoteIdle();
          if (reseedRequested) {
            noteZeroStepReseed(attemptProgressed);
            await resetSession();
            forceReseed = true;
            restartedForReseed = true;
            break;
          }
          if (signal?.aborted) {
            if (!session.isHealthy()) await resetSession();
            return { status: 'aborted' };
          }
          if (isProviderError(error, 'session_not_found') && !sessionNotFoundRetried) {
            log.withError(error).warn('Remote ACP session missing; re-seeding cleanly');
            sessionNotFoundRetried = true;
            noteZeroStepReseed(attemptProgressed);
            await resetSession();
            forceReseed = true;
            restartedForReseed = true;
            break;
          }

          // Quarantine whenever the prompt entered the wire, the remote session became unhealthy,
          // or the session was cold — never reuse an unfenced remote session or lose delta events.
          if (!sendEntered && currentSteps > 0 && session.isHealthy())
            sessionStore.update(row.id, { turnState: { status: 'idle' } });
          else
            await resetSession();
          throw error;
        } finally {
          await stopAndDrainSteer();
          signal?.removeEventListener('abort', onExternalAbort);
        }
      }

      if (!restartedForReseed) break;
    }

    return { status: 'aborted' };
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
