import {
  countContentImages,
  countPromptImages,
  plainPrompt,
} from '@cahciua/contracts';
import type {
  AgentSessionRecord,
  AgentSessionRole,
  AgentSessionStore,
  LlmStepDriver,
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

export interface HostStepAttemptParams {
  readonly role: AgentSessionRole;
  readonly driver: LlmStepDriver;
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
  readonly isWarmStart: boolean;
  readonly seenEventVersion: number;
  readonly getEventVersion: () => number;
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

export type HostStepAttemptOutcome =
  | { readonly status: 'completed'; readonly lastFedCursor: number; readonly terminated: boolean }
  | { readonly status: 'aborted' }
  | { readonly status: 'reseed'; readonly progressed: boolean };

/** Executes one host-driven LLM session attempt with step retries, mid-turn steering, watermarking, and tool-use quarantine. */
export const runHostStepAttempt = async (params: HostStepAttemptParams): Promise<HostStepAttemptOutcome> => {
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
    isWarmStart,
    getEventVersion,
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

  const session = driver.openSession({
    systemPrompt,
    state: row.backendState,
    initialChunks: isWarmStart ? sessionStore.loadChunks(row.id) : [],
  });

  let seenEventVersion = params.seenEventVersion;
  let currentFedCursor = row.lastFedCursor;
  let currentImages = row.activeImageCount;
  let currentSteps = row.stepCount;
  let nextCursor = initialNextCursor;
  let nextImages = initialNextImages;
  let attemptProgressed = false;
  let pendingUserPrompt: PromptEnvelope | undefined = initialPrompt;
  let hasUnansweredToolCalls = false;

  const tryQueueSteer = async (): Promise<'none' | 'steered' | 'reseed'> => {
    const latestEventVersion = getEventVersion();
    if (latestEventVersion === seenEventVersion) return 'none';
    seenEventVersion = latestEventVersion;
    const steerDelta = await context.loadDelta(currentFedCursor, 'steer');
    if (!steerDelta.hasExternalContent) return 'none';
    const incomingImgs = countPromptImages(steerDelta.prompt);
    if (ledger.exceedsWatermark(currentImages, incomingImgs)) {
      ledger.logReseed('steer', currentImages, incomingImgs);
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
      onProgress();
      addUsage(stepRes.usage);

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
        if (steer === 'reseed') return { status: 'reseed', progressed: attemptProgressed };

        const reminder = consumeCompletionReminder();
        if (reminder) {
          pendingUserPrompt = plainPrompt([{ kind: 'text', text: reminder }]);
          nextCursor = currentFedCursor;
          nextImages = currentImages;
          continue;
        }

        commitIdleAndCursor(row.id, {}, currentFedCursor);
        return { status: 'completed', lastFedCursor: currentFedCursor, terminated: false };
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
        if (shouldTerminate || shouldYield) {
          await clearAndAdvanceCursor(currentFedCursor);
          return { status: 'completed', lastFedCursor: currentFedCursor, terminated: shouldTerminate };
        }
        return { status: 'reseed', progressed: attemptProgressed };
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
        return { status: 'completed', lastFedCursor: currentFedCursor, terminated: true };
      }

      const steer = await tryQueueSteer();
      if (steer === 'steered') continue;
      if (steer === 'reseed') return { status: 'reseed', progressed: attemptProgressed };

      if (shouldYield) {
        commitIdleAndCursor(row.id, {}, currentFedCursor);
        return { status: 'completed', lastFedCursor: currentFedCursor, terminated: false };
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
};
