import {
  countContentImages,
  countPromptImages,
  plainPrompt,
} from '@cahciua/contracts';
import type {
  LlmStepDriver,
  PromptEnvelope,
  ToolCall,
} from '@cahciua/contracts';

import { retryProviderCall } from './retry';
import type { TurnAttemptInput, TurnAttemptOutcome, TurnRuntime } from './turn-context';

export interface HostStepAttemptInput extends TurnAttemptInput {
  readonly isWarmStart: boolean;
}

/** Executes one host-driven LLM session attempt with step retries, mid-turn steering, watermarking, and tool-use quarantine. */
export const runHostStepAttempt = async (
  rt: TurnRuntime,
  driver: LlmStepDriver,
  attempt: HostStepAttemptInput,
): Promise<TurnAttemptOutcome> => {
  const { row, isWarmStart } = attempt;
  const { ledger, sessionStore, toolExecutor, history, context, log, signal } = rt;

  const session = driver.openSession({
    systemPrompt: rt.systemPrompt,
    state: row.backendState,
    initialChunks: isWarmStart ? sessionStore.loadChunks(row.id) : [],
  });

  let seenEventVersion = attempt.seenEventVersion;
  let currentFedCursor = row.lastFedCursor;
  let currentImages = row.activeImageCount;
  let currentSteps = row.stepCount;
  let nextCursor = attempt.initialNextCursor;
  let nextImages = attempt.initialNextImages;
  let pendingUserPrompt: PromptEnvelope | undefined = attempt.initialPrompt;
  let hasUnansweredToolCalls = false;

  const tryQueueSteer = async (): Promise<'none' | 'steered' | 'reseed'> => {
    const latestEventVersion = rt.getEventVersion();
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
      rt.setPhase('thinking');

      const promptToSend = pendingUserPrompt;
      const stepRequestedAt = Date.now();
      const stepRes = await retryProviderCall(
        () => session.step({
          ...(promptToSend ? { userPrompt: promptToSend } : {}),
          tools: toolExecutor.schemas,
          signal,
        }),
        { ...rt.retry, signal, logger: log, label: rt.role },
      );
      const stepCompletedAt = Date.now();

      pendingUserPrompt = undefined;
      currentFedCursor = Math.max(currentFedCursor, nextCursor);
      currentImages = nextImages;
      currentSteps += 1;
      rt.addUsage(stepRes.usage);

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
        sessionStore.recordStep({
          backendKind: driver.kind,
          modelName: driver.model,
          requestedAtMs: stepRequestedAt,
          durationMs: Math.max(0, stepCompletedAt - stepRequestedAt),
          fedUpToCursor: currentFedCursor,
          text: stepRes.text,
          ...(stepRes.reasoning ? { reasoning: stepRes.reasoning } : {}),
          toolCalls: stepRes.toolCalls,
          inputTokens: stepRes.usage.inputTokens,
          outputTokens: stepRes.usage.outputTokens,
          cacheReadTokens: stepRes.usage.cacheReadTokens,
          cacheWriteTokens: stepRes.usage.cacheWriteTokens,
          createdAt: stepCompletedAt,
        });
      });
      hasUnansweredToolCalls = stepRes.toolCalls.length > 0;

      if (stepRes.text.trim().length > 0)
        history.appendAssistantText?.(stepRes.text);

      if (stepRes.toolCalls.length === 0) {
        const reminder = rt.consumeCompletionReminder();
        if (reminder) {
          pendingUserPrompt = plainPrompt([{ kind: 'text', text: reminder }]);
          nextCursor = currentFedCursor;
          nextImages = currentImages;
          continue;
        }

        // Do not steer on clean turn exit: leave trailing events to the outer scheduler (e.g. Probe gating).
        rt.commitIdleAndCursor(row.id, {}, currentFedCursor);
        return { status: 'completed', lastFedCursor: currentFedCursor, terminated: false };
      }

      const executed = await toolExecutor.executeBatch(stepRes.toolCalls, {
        signal,
        onToolStart: rt.recordToolStart,
        onToolEnd: item => {
          sessionStore.inTransaction(() => {
            rt.recordToolEnd(item);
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
          await rt.clearAndAdvanceCursor(currentFedCursor);
          return { status: 'completed', lastFedCursor: currentFedCursor, terminated: shouldTerminate };
        }
        return { status: 'reseed' };
      }

      await session.recordToolResults(budgetedResults);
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

      if (shouldTerminate || shouldYield) {
        rt.commitIdleAndCursor(row.id, {}, currentFedCursor);
        return { status: 'completed', lastFedCursor: currentFedCursor, terminated: shouldTerminate };
      }

      const steer = await tryQueueSteer();
      if (steer === 'steered') continue;
      if (steer === 'reseed') return { status: 'reseed' };
    }
  } catch (error) {
    if (signal?.aborted) return { status: 'aborted' };
    // Never leave unanswered `tool_use` chunks in an idle warm session; quarantine by resetting cleanly.
    if (currentSteps === 0 || hasUnansweredToolCalls)
      await rt.resetSession();
    else
      sessionStore.update(row.id, { turnState: { status: 'idle' } });
    throw error;
  }
};
