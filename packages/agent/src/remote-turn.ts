import { randomUUID } from 'node:crypto';

import {
  countContentImages,
  formatToolNotification,
  isProviderError,
  plainPrompt,
} from '@cahciua/contracts';
import type { AcpTurnDriver, TokenUsage, ToolCall } from '@cahciua/contracts';

import { retryProviderCall } from './retry';
import type { TurnAttemptInput, TurnAttemptOutcome, TurnRuntime } from './turn-context';

export interface RemoteTurnAttemptInput extends TurnAttemptInput {
  readonly canRetrySessionNotFound: boolean;
}

/** Executes one remote-turn ACP session attempt with send fencing, structured steer draining, and health quarantine. */
export const runRemoteTurnAttempt = async (
  rt: TurnRuntime,
  driver: AcpTurnDriver,
  attempt: RemoteTurnAttemptInput,
): Promise<TurnAttemptOutcome> => {
  const { row, initialNextCursor, initialNextImages, canRetrySessionNotFound } = attempt;
  const { ledger, sessionStore, toolExecutor, log, signal } = rt;

  const session = await driver.acquireSession({
    systemPrompt: rt.systemPrompt,
    state: row.backendState,
    tools: toolExecutor.schemas,
  });
  if (signal?.aborted) return { status: 'aborted' };

  let seenEventVersion = attempt.seenEventVersion;
  let currentFedCursor = row.lastFedCursor;
  let currentImages = row.activeImageCount;
  let currentSteps = row.stepCount;
  let remotePrompt = attempt.initialPrompt;
  let isReminderPrompt = false;

  while (true) {
    if (signal?.aborted) return { status: 'aborted' };

    const turnAbort = new AbortController();
    const onExternalAbort = (): void => turnAbort.abort(signal?.reason);
    signal?.addEventListener('abort', onExternalAbort, { once: true });

    let sendEntered = false;
    let terminatedByTool = false;
    let reseedRequested = false;
    let stepRecorded = false;
    const pendingTools = new Map<string, ToolCall>();
    const turnToolCalls: ToolCall[] = [];
    const turnRequestedAt = Date.now();

    const recordTurnStep = (text: string, usage?: TokenUsage, reasoning?: string): void => {
      if (stepRecorded) return;
      stepRecorded = true;
      rt.recordModelStep({
        requestedAtMs: turnRequestedAt,
        completedAtMs: Date.now(),
        fedUpToCursor: currentFedCursor,
        text,
        ...(reasoning ? { reasoning } : {}),
        toolCalls: turnToolCalls,
        ...(usage ? { usage } : {}),
      });
    };

    // Structured steer runner: always stopped and awaited before any turn commit or teardown.
    let steerActive = true;
    let steerQueued = false;
    let steerPromise: Promise<void> | null = null;
    let unregisterSteer: (() => void) | null = null;
    let rejectedSteerFloorCursor: number | null = null;

    const committedCursor = (): number => (
      rejectedSteerFloorCursor !== null
        ? Math.min(currentFedCursor, rejectedSteerFloorCursor)
        : currentFedCursor
    );

    const drainSteer = async (): Promise<void> => {
      do {
        steerQueued = false;
        if (!steerActive || turnAbort.signal.aborted) return;

        const notifications = rt.drainToolNotifications();
        if (notifications.length > 0) {
          const notifPrompt = plainPrompt(
            notifications.map(n => ({ kind: 'text' as const, text: formatToolNotification(n) })),
          );
          await session.steer(notifPrompt, {
            onRejected: err => {
              log.withError(err).warn('Remote mid-turn tool notification steer rejected');
            },
          });
          if (!steerActive || turnAbort.signal.aborted) return;
        }

        if (rt.getEventVersion() === seenEventVersion) continue;
        seenEventVersion = rt.getEventVersion();
        const steer = await rt.prepareSteerDelta({
          currentFedCursor,
          currentImages,
          signal: turnAbort.signal,
        });
        if (!steerActive || turnAbort.signal.aborted) return;
        if (steer.kind === 'none') continue;
        if (steer.kind === 'reseed') {
          reseedRequested = true;
          turnAbort.abort(new Error('Image watermark exceeded during steer; re-seeding'));
          return;
        }

        const preSteerCursor = currentFedCursor;
        const steered = await session.steer(steer.prompt, {
          onRejected: () => {
            rejectedSteerFloorCursor = rejectedSteerFloorCursor === null
              ? preSteerCursor
              : Math.min(rejectedSteerFloorCursor, preSteerCursor);
          },
        });
        if (steered && steerActive) {
          currentImages += steer.addedImages;
          currentFedCursor = steer.cursor;
          sessionStore.update(row.id, {
            lastFedCursor: committedCursor(),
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
        .catch(err => {
          if (!turnAbort.signal.aborted)
            log.withError(err).warn('Remote mid-turn steer failed');
        })
        .finally(() => {
          steerPromise = null;
          if (steerQueued && steerActive && !turnAbort.signal.aborted)
            triggerSteer();
        });
    };

    const stopAndDrainSteer = async (): Promise<void> => {
      if (!steerActive && !steerPromise) return;
      steerActive = false;
      unregisterSteer?.();
      unregisterSteer = null;
      if (steerPromise) await steerPromise;
    };

    // Wait until `onSendEntered` transitions warm rows to `running` so pre-send aborts preserve healthy sessions.
    rt.setPhase('thinking');

    const finalizeRemoteIdle = async (inputTokens?: number): Promise<TurnAttemptOutcome> => {
      const finalCursor = committedCursor();
      if (!session.isHealthy()) {
        await rt.clearAndAdvanceCursor(finalCursor);
        return { status: 'completed', lastFedCursor: finalCursor, terminated: terminatedByTool };
      }
      rt.commitIdleAndCursor(row.id, {
        backendState: session.getState(),
        lastFedCursor: finalCursor,
        ...(inputTokens !== undefined ? { lastInputTokens: inputTokens } : {}),
        activeImageCount: currentImages,
        stepCount: currentSteps + 1,
      }, finalCursor);
      return { status: 'completed', lastFedCursor: finalCursor, terminated: terminatedByTool };
    };

    try {
      const promptForCall = remotePrompt;
      const res = await retryProviderCall(
        () => session.runTurn(promptForCall, {
          signal: turnAbort.signal,
          onSendEntered: () => {
            sendEntered = true;
            if (!isReminderPrompt) {
              currentFedCursor = Math.max(currentFedCursor, initialNextCursor);
              currentImages = initialNextImages;
            }
            sessionStore.update(row.id, {
              backendState: session.getState(),
              lastFedCursor: currentFedCursor,
              activeImageCount: currentImages,
              turnState: { status: 'running', pendingTools: [] },
            });
            unregisterSteer = rt.registerRemoteSteerTrigger(triggerSteer);
            if (rt.getEventVersion() !== seenEventVersion || rt.hasPendingToolNotifications())
              triggerSteer();
          },
          onToolCall: async ({ name, args, signal: callSignal }) => {
            const callId = `acp-${randomUUID()}`;
            currentSteps += 1;
            const callRecord: ToolCall = { callId, name, args: JSON.stringify(args) };
            pendingTools.set(callId, callRecord);
            turnToolCalls.push(callRecord);
            sessionStore.update(row.id, {
              stepCount: currentSteps,
              turnState: { status: 'running', pendingTools: [...pendingTools.values()] },
            });

            const effectiveSignal = callSignal ?? turnAbort.signal;
            const executed = await toolExecutor.execute(
              { callId, name, args },
              {
                signal: effectiveSignal,
                onToolStart: rt.recordToolStart,
                onToolEnd: item => {
                  rt.recordToolCompletion(row.id, pendingTools, item, {
                    activeImageCount: currentImages,
                    stepCount: currentSteps,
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
          ...rt.retry,
          signal: turnAbort.signal,
          logger: log,
          label: rt.role,
          canRetry: () => !sendEntered && !terminatedByTool && !reseedRequested,
        },
      );

      await stopAndDrainSteer();
      rt.addUsage(res.usage);
      recordTurnStep(res.text, res.usage, res.reasoning);

      if (terminatedByTool) return await finalizeRemoteIdle(res.usage.inputTokens);
      if (reseedRequested) return { status: 'reseed' };
      if (signal?.aborted) {
        if (!session.isHealthy()) await rt.resetSession();
        return { status: 'aborted' };
      }

      rt.appendAssistantText(res.text);

      const reminder = session.isHealthy() ? rt.consumeCompletionReminder() : null;
      if (reminder) {
        currentSteps += 1;
        sessionStore.update(row.id, {
          backendState: session.getState(),
          lastFedCursor: committedCursor(),
          lastInputTokens: res.usage.inputTokens,
          activeImageCount: currentImages,
          stepCount: currentSteps,
        });
        remotePrompt = plainPrompt([{ kind: 'text', text: reminder }]);
        isReminderPrompt = true;
        continue;
      }

      return await finalizeRemoteIdle(res.usage.inputTokens);
    } catch (error) {
      await stopAndDrainSteer();
      if (terminatedByTool) {
        recordTurnStep('');
        return await finalizeRemoteIdle();
      }
      if (reseedRequested) return { status: 'reseed' };
      if (signal?.aborted) {
        if (!session.isHealthy()) await rt.resetSession();
        return { status: 'aborted' };
      }
      if (isProviderError(error, 'session_not_found') && canRetrySessionNotFound) {
        log.withError(error).warn('Remote ACP session missing; re-seeding cleanly');
        return { status: 'reseed', sessionNotFound: true };
      }

      // Quarantine whenever the prompt entered the wire, the remote session became unhealthy,
      // or the session was cold — never reuse an unfenced remote session or lose delta events.
      if (!sendEntered && currentSteps > 0 && session.isHealthy())
        sessionStore.update(row.id, { turnState: { status: 'idle' } });
      else
        await rt.resetSession();
      throw error;
    } finally {
      await stopAndDrainSteer();
      signal?.removeEventListener('abort', onExternalAbort);
    }
  }
};
