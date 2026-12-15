import {
  countContentImages,
  countPromptImages,
  isProviderError,
  plainPrompt,
} from '@cahciua/contracts';
import type {
  AcpTurnDriver,
  AgentSessionRecord,
  AgentSessionRole,
  AgentSessionStore,
  PromptEnvelope,
  TokenUsage,
  ToolCall,
  UpdateAgentSessionPatch,
} from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';

import { retryProviderCall } from './retry';
import type { RetryPolicy } from './retry';
import type { SessionLedger } from './session-ledger';
import type { ToolExecutor } from './tool-executor';
import type { ExecutedToolCall } from './tool-types';
import type { AgentHistory, AgentPhase, ContextSource } from './types';

export interface RemoteTurnAttemptParams {
  readonly role: AgentSessionRole;
  readonly driver: AcpTurnDriver;
  readonly systemPrompt: string;
  readonly retry?: RetryPolicy;
  readonly ledger: SessionLedger;
  readonly sessionStore: AgentSessionStore;
  readonly toolExecutor: ToolExecutor;
  readonly history: AgentHistory;
  readonly context: ContextSource;
  readonly log: Logger;
  readonly signal?: AbortSignal;
  readonly row: AgentSessionRecord;
  readonly initialPrompt: PromptEnvelope;
  readonly initialNextCursor: number;
  readonly initialNextImages: number;
  readonly seenEventVersion: number;
  readonly canRetrySessionNotFound: boolean;
  readonly getEventVersion: () => number;
  readonly registerRemoteSteerTrigger: (trigger: () => void) => () => void;
  readonly setPhase: (next: AgentPhase) => void;
  readonly recordToolStart: (callId: string, name: string) => void;
  readonly recordToolEnd: (executed: ExecutedToolCall) => void;
  readonly addUsage: (usage: TokenUsage) => void;
  readonly onProgress: () => void;
  readonly consumeCompletionReminder: () => string | null;
  readonly resetSession: () => Promise<void>;
  readonly clearAndAdvanceCursor: (fedCursor: number) => Promise<void>;
  readonly commitIdleAndCursor: (rowId: number, patch: UpdateAgentSessionPatch, fedCursor: number) => void;
}

export type RemoteTurnAttemptOutcome =
  | { readonly status: 'completed'; readonly lastFedCursor: number; readonly terminated: boolean }
  | { readonly status: 'aborted' }
  | { readonly status: 'reseed'; readonly progressed: boolean; readonly sessionNotFound?: true };

/** Executes one remote-turn ACP session attempt with send fencing, structured steer draining, and health quarantine. */
export const runRemoteTurnAttempt = async (params: RemoteTurnAttemptParams): Promise<RemoteTurnAttemptOutcome> => {
  const {
    role,
    driver,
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
    initialNextCursor,
    initialNextImages,
    canRetrySessionNotFound,
    getEventVersion,
    registerRemoteSteerTrigger,
    setPhase,
    recordToolStart,
    recordToolEnd,
    addUsage,
    onProgress,
    consumeCompletionReminder,
    resetSession,
    clearAndAdvanceCursor,
    commitIdleAndCursor,
  } = params;

  const session = await driver.acquireSession({
    systemPrompt,
    state: row.backendState,
    tools: toolExecutor.schemas,
  });
  if (signal?.aborted) return { status: 'aborted' };

  let seenEventVersion = params.seenEventVersion;
  let currentFedCursor = row.lastFedCursor;
  let currentImages = row.activeImageCount;
  let currentSteps = row.stepCount;
  let attemptProgressed = false;
  let remotePrompt = initialPrompt;
  let isReminderPrompt = false;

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
    let unregisterSteer: (() => void) | null = null;

    const drainSteer = async (): Promise<void> => {
      do {
        steerQueued = false;
        if (!steerActive || turnAbort.signal.aborted) return;
        seenEventVersion = getEventVersion();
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
      unregisterSteer?.();
      unregisterSteer = null;
      if (steerPromise) await steerPromise.catch(() => undefined);
    };

    // Mark turn as running BEFORE wire send, but NEVER advance `lastFedCursor` or `activeImageCount`
    // until `onSendEntered` proves the prompt actually entered the remote transport.
    sessionStore.update(row.id, {
      turnState: { status: 'running', pendingTools: [] },
    });
    setPhase('thinking');

    const finalizeRemoteIdle = async (inputTokens?: number): Promise<RemoteTurnAttemptOutcome> => {
      if (!session.isHealthy()) {
        await clearAndAdvanceCursor(currentFedCursor);
        return { status: 'completed', lastFedCursor: currentFedCursor, terminated: terminatedByTool };
      }
      commitIdleAndCursor(row.id, {
        backendState: session.getState(),
        lastFedCursor: currentFedCursor,
        ...(inputTokens !== undefined ? { lastInputTokens: inputTokens } : {}),
        activeImageCount: currentImages,
        stepCount: currentSteps + 1,
      }, currentFedCursor);
      return { status: 'completed', lastFedCursor: currentFedCursor, terminated: terminatedByTool };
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
            unregisterSteer = registerRemoteSteerTrigger(triggerSteer);
            if (getEventVersion() !== seenEventVersion) triggerSteer();
          },
          onToolCall: async ({ name, args, signal: callSignal }) => {
            const callId = `acp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
            currentSteps += 1;
            attemptProgressed = true;
            onProgress();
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
      onProgress();
      addUsage(res.usage);

      if (terminatedByTool) return await finalizeRemoteIdle(res.usage.inputTokens);
      if (reseedRequested) return { status: 'reseed', progressed: attemptProgressed };
      if (signal?.aborted) {
        if (!session.isHealthy()) await resetSession();
        return { status: 'aborted' };
      }

      if (res.text.trim().length > 0)
        history.appendAssistantText?.(res.text);

      const reminder = session.isHealthy() ? consumeCompletionReminder() : null;
      if (reminder) {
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
        continue;
      }

      return await finalizeRemoteIdle(res.usage.inputTokens);
    } catch (error) {
      await stopAndDrainSteer();
      if (terminatedByTool) return await finalizeRemoteIdle();
      if (reseedRequested) return { status: 'reseed', progressed: attemptProgressed };
      if (signal?.aborted) {
        if (!session.isHealthy()) await resetSession();
        return { status: 'aborted' };
      }
      if (isProviderError(error, 'session_not_found') && canRetrySessionNotFound) {
        log.withError(error).warn('Remote ACP session missing; re-seeding cleanly');
        return { status: 'reseed', progressed: attemptProgressed, sessionNotFound: true };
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
};
