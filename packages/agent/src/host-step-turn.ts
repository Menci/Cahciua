import { countContentImages, formatToolNotification } from '@cahciua/contracts';
import type { ContentPart, HostToolNotification, LlmStepDriver, PromptEnvelope, ToolCall } from '@cahciua/contracts';

import { retryProviderCall } from './retry';
import type { TurnAttemptInput, TurnAttemptOutcome, TurnRuntime } from './turn-context';

export interface HostStepAttemptInput extends TurnAttemptInput {
  readonly isWarmStart: boolean;
}

const appendNotificationsToPrompt = (
  envelope: PromptEnvelope,
  notifications: readonly HostToolNotification[],
): PromptEnvelope => {
  const notifParts: ContentPart[] = notifications.map(n => ({
    kind: 'text',
    text: formatToolNotification(n),
  }));
  return {
    stableGroups: envelope.stableGroups,
    volatileTail: envelope.volatileTail
      ? [...envelope.volatileTail, ...notifParts]
      : notifParts,
  };
};

/** Executes one host-driven LLM session attempt with step retries, mid-turn steering, watermarking, and tool-use quarantine. */
export const runHostStepAttempt = async (
  rt: TurnRuntime,
  driver: LlmStepDriver,
  attempt: HostStepAttemptInput,
): Promise<TurnAttemptOutcome> => {
  const { row, isWarmStart } = attempt;
  const { ledger, sessionStore, toolExecutor, log, signal } = rt;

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
    const steer = await rt.prepareSteerDelta({ currentFedCursor, currentImages, signal });
    if (steer.kind !== 'steered') return steer.kind;
    pendingUserPrompt = steer.prompt;
    nextCursor = steer.cursor;
    nextImages = currentImages + steer.addedImages;
    return 'steered';
  };

  const persistToolNotifications = async (notifications: readonly HostToolNotification[]): Promise<void> => {
    if (notifications.length === 0) return;
    await session.recordToolNotifications(notifications);
    const notifChunks = session.drainPendingChunks();
    if (notifChunks.length > 0) {
      sessionStore.inTransaction(() => {
        sessionStore.update(row.id, { backendState: session.getState() });
        sessionStore.appendChunks(row.id, notifChunks);
      });
    }
  };

  try {
    while (true) {
      if (signal?.aborted) return { status: 'aborted' };
      rt.setPhase('thinking');

      let promptToSend = pendingUserPrompt;
      const preStepNotifs = rt.drainToolNotifications();
      if (preStepNotifs.length > 0) {
        if (promptToSend) {
          promptToSend = appendNotificationsToPrompt(promptToSend, preStepNotifs);
        } else {
          await persistToolNotifications(preStepNotifs);
        }
      }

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
        rt.recordModelStep({
          requestedAtMs: stepRequestedAt,
          completedAtMs: stepCompletedAt,
          fedUpToCursor: currentFedCursor,
          text: stepRes.text,
          ...(stepRes.reasoning ? { reasoning: stepRes.reasoning } : {}),
          toolCalls: stepRes.toolCalls,
          usage: stepRes.usage,
        });
      });
      hasUnansweredToolCalls = stepRes.toolCalls.length > 0;

      rt.appendAssistantText(stepRes.text);

      if (stepRes.toolCalls.length === 0) {
        const arrivedNotifs = rt.drainToolNotifications();
        if (arrivedNotifs.length > 0) {
          await persistToolNotifications(arrivedNotifs);
          nextCursor = currentFedCursor;
          nextImages = currentImages;
          rt.completeStep(true);
          continue;
        }

        // Do not steer on clean turn exit: leave trailing events to the outer scheduler (e.g. Probe gating).
        rt.commitIdleAndCursor(row.id, {}, currentFedCursor);
        rt.completeStep(false);
        return { status: 'completed', lastFedCursor: currentFedCursor, finalText: stepRes.text };
      }

      const executed = await toolExecutor.executeBatch(stepRes.toolCalls, {
        signal,
        onToolStart: rt.recordToolStart,
        onToolEnd: item => {
          rt.recordToolCompletion(row.id, pendingMap, item, {
            activeImageCount: currentImages,
            stepCount: currentSteps,
          });
        },
      });
      if (signal?.aborted) return { status: 'aborted' };

      const anyError = executed.some(r => r.isError);
      const shouldStopBatch = !anyError && executed.some(r => r.turnControl === 'stop_batch');
      const shouldYieldAll = !anyError && executed.every(r => r.turnControl === 'yield');

      const budgetedResults = await Promise.all(executed.map(async item => ({
        callId: item.callId,
        content: await ledger.budgetPartsZeroCap(item.content, signal),
      })));

      const toolImages = budgetedResults.reduce((sum, r) => sum + countContentImages(r.content), 0);
      if (ledger.exceedsWatermark(currentImages, toolImages)) {
        ledger.logReseed('tool_result', currentImages, toolImages);
        if (shouldYieldAll || (shouldStopBatch && rt.getEventVersion() === seenEventVersion && !rt.hasPendingToolNotifications())) {
          await rt.clearAndAdvanceCursor(currentFedCursor);
          rt.completeStep(false);
          return { status: 'completed', lastFedCursor: currentFedCursor, finalText: '' };
        }
        rt.completeStep(true);
        return { status: 'reseed' };
      }

      await session.recordToolResults(budgetedResults);
      const arrivedNotifs = rt.drainToolNotifications();
      if (arrivedNotifs.length > 0) {
        await session.recordToolNotifications(arrivedNotifs);
      }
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

      if (shouldYieldAll && arrivedNotifs.length === 0) {
        rt.commitIdleAndCursor(row.id, {}, currentFedCursor);
        rt.completeStep(false);
        return { status: 'completed', lastFedCursor: currentFedCursor, finalText: '' };
      }

      const steer = await tryQueueSteer();
      if (steer === 'steered') {
        rt.completeStep(true);
        continue;
      }
      if (steer === 'reseed') {
        rt.requeueToolNotifications(arrivedNotifs);
        rt.completeStep(true);
        return { status: 'reseed' };
      }

      if (shouldStopBatch && arrivedNotifs.length === 0) {
        rt.commitIdleAndCursor(row.id, {}, currentFedCursor);
        rt.completeStep(false);
        return { status: 'completed', lastFedCursor: currentFedCursor, finalText: '' };
      }

      rt.completeStep(true);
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
