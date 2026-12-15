import {
  addTokenUsage,
  countContentImages,
  countPromptImages,
  emptyTokenUsage,
  isProviderError,
  plainPrompt,
} from '@cahciua/contracts';
import type {
  AgentSessionRecord,
  AgentSessionRole,
  PromptEnvelope,
  TokenUsage,
} from '@cahciua/contracts';
import { callLlm, createLlmConversation, getLlmBackendKind } from '@cahciua/llm';
import type { LlmEndpoint } from '@cahciua/llm';
import type { Logger } from '@guiiai/logg';

import type {
  AgentBackend,
  AgentTurnOutcome,
  BackendColdCompactionParams,
  BackendLiveCompactionParams,
  BackendLiveCompactionResult,
  BackendTurnParams,
} from './types';

export interface CreateLlmBackendParams {
  readonly endpoint: LlmEndpoint;
  readonly chatId: string;
  readonly role: AgentSessionRole;
  readonly logger: Logger;
}

/** Host-driven `AgentBackend` backed by native `@cahciua/llm` protocol drivers. */
export const createLlmBackend = (params: CreateLlmBackendParams): AgentBackend => {
  const { endpoint, chatId, role, logger } = params;
  const kind = getLlmBackendKind(endpoint);
  const model = endpoint.model;
  const maxImagesAllowed = endpoint.maxImagesAllowed;
  const promptCacheKey = `${chatId}:${role}`;
  const log = logger.withContext(`agent:${role}`);

  let newEventsPending = false;

  const consumeNewEventsFlag = (): boolean => {
    const pending = newEventsPending;
    newEventsPending = false;
    return pending;
  };

  return {
    kind,
    model,
    ...(maxImagesAllowed !== undefined ? { maxImagesAllowed } : {}),

    notifyNewEvents(): void {
      newEventsPending = true;
    },

    async reset(): Promise<void> {},

    async dispose(): Promise<void> {},

    async runTurn(turn: BackendTurnParams): Promise<AgentTurnOutcome> {
      const { systemPrompt, ledger, toolExecutor, context, resetSession, signal, hooks } = turn;
      const totalUsage = emptyTokenUsage();
      let forceReseed = false;
      let sessionNotFoundRetried = false;

      while (true) {
        if (signal?.aborted) return { status: 'aborted' };

        const existing = ledger.store.load();
        let row: AgentSessionRecord;
        let conv: ReturnType<typeof createLlmConversation>;
        let pendingUserPrompt: PromptEnvelope | undefined;
        let nextCursor: number;
        let nextImages: number;

        if (!forceReseed && ledger.isRowCompatible(existing)) {
          const delta = await context.loadDelta(existing.lastFedCursor, 'turn_start');
          const deltaImages = countPromptImages(delta.prompt);

          if (ledger.exceedsWatermark(existing.activeImageCount, deltaImages)) {
            ledger.logReseed('turn_start', existing.activeImageCount, deltaImages);
            await resetSession();
            forceReseed = true;
            continue;
          }

          const budgetedDelta = await ledger.budgetDeltaPrompt(delta.prompt, signal);
          row = existing;
          conv = createLlmConversation({
            endpoint,
            system: systemPrompt,
            state: row.backendState,
            initialChunks: ledger.store.loadChunks(row.id),
            logger,
            promptCacheKey,
          });
          pendingUserPrompt = budgetedDelta.prompt;
          nextCursor = Math.max(row.lastFedCursor, delta.cursor);
          nextImages = row.activeImageCount + budgetedDelta.images;
        } else {
          forceReseed = false;
          const full = await context.loadFullWindow(existing ? 'reseed' : 'turn_start');
          const budgeted = await ledger.budgetSeedPrompt(full.prompt, signal);

          row = ledger.store.replace({
            backendKind: ledger.backendKind,
            modelName: ledger.model,
            systemHash: ledger.systemHash,
            turnState: { status: 'running', pendingTools: [] },
          });
          conv = createLlmConversation({
            endpoint,
            system: systemPrompt,
            logger,
            promptCacheKey,
          });
          pendingUserPrompt = budgeted.prompt;
          nextCursor = full.cursor;
          nextImages = budgeted.images;
        }

        let currentFedCursor = row.lastFedCursor;
        let currentImages = row.activeImageCount;
        let currentSteps = row.stepCount;
        let restartedForReseed = false;
        const pendingTracker = ledger.createPendingTracker(row.id, () => ({
          activeImageCount: currentImages,
          stepCount: currentSteps,
        }));

        const tryQueueSteer = async (): Promise<'none' | 'steered' | 'reseed'> => {
          if (!consumeNewEventsFlag()) return 'none';
          const steerDelta = await context.loadDelta(currentFedCursor, 'steer');
          if (!steerDelta.hasExternalContent) return 'none';
          const incomingImgs = countPromptImages(steerDelta.prompt);
          if (ledger.exceedsWatermark(currentImages, incomingImgs)) {
            ledger.logReseed('steer', currentImages, incomingImgs);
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
            consumeNewEventsFlag();

            let stepRes;
            try {
              stepRes = await conv.step({
                ...(pendingUserPrompt ? { userPrompt: pendingUserPrompt } : {}),
                tools: toolExecutor.schemas,
                signal,
                label: role,
                dumpId: `${chatId}-${role}-${Date.now()}`,
              });
            } catch (error) {
              if (signal?.aborted) return { status: 'aborted' };
              if (isProviderError(error, 'session_not_found') && !sessionNotFoundRetried) {
                log.withError(error).warn('Stateful provider session expired; re-seeding cleanly');
                sessionNotFoundRetried = true;
                await resetSession();
                forceReseed = true;
                restartedForReseed = true;
                break;
              }
              throw error;
            }

            pendingUserPrompt = undefined;
            currentFedCursor = Math.max(currentFedCursor, nextCursor);
            currentImages = nextImages;
            currentSteps += 1;
            Object.assign(totalUsage, addTokenUsage(totalUsage, stepRes.usage));

            pendingTracker.replace(stepRes.toolCalls);
            const newChunks = conv.drainPendingChunks();
            ledger.store.inTransaction(() => {
              ledger.store.update(row.id, {
                backendState: conv.getState(),
                lastFedCursor: currentFedCursor,
                lastInputTokens: stepRes.usage.inputTokens,
                activeImageCount: currentImages,
                stepCount: currentSteps,
                turnState: { status: 'running', pendingTools: stepRes.toolCalls },
              });
              if (newChunks.length > 0) ledger.store.appendChunks(row.id, newChunks);
            });

            if (stepRes.text.trim().length > 0)
              await hooks?.onAssistantText?.(stepRes.text);

            if (stepRes.toolCalls.length === 0) {
              const steer = await tryQueueSteer();
              if (steer === 'steered') continue;
              if (steer === 'reseed') break;
              ledger.store.update(row.id, { turnState: { status: 'idle' } });
              return { status: 'completed', usage: totalUsage, lastFedCursor: currentFedCursor, terminated: false };
            }

            const executed = await toolExecutor.executeBatch(stepRes.toolCalls, {
              signal,
              onToolStart: hooks?.onToolStart,
              onToolEnd: async item => {
                await hooks?.onToolEnd?.(item);
                pendingTracker.remove(item.callId);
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
              await resetSession();
              if (shouldTerminate || shouldYield) {
                return {
                  status: 'completed',
                  usage: totalUsage,
                  lastFedCursor: currentFedCursor,
                  terminated: shouldTerminate,
                };
              }
              forceReseed = true;
              restartedForReseed = true;
              break;
            }

            conv.recordToolResults(budgetedResults);
            currentImages += toolImages;
            nextImages = currentImages;
            const resultChunks = conv.drainPendingChunks();
            ledger.store.inTransaction(() => {
              ledger.store.update(row.id, {
                backendState: conv.getState(),
                activeImageCount: currentImages,
                turnState: { status: 'running', pendingTools: [] },
              });
              if (resultChunks.length > 0) ledger.store.appendChunks(row.id, resultChunks);
            });

            if (shouldTerminate) {
              ledger.store.update(row.id, { turnState: { status: 'idle' } });
              return { status: 'completed', usage: totalUsage, lastFedCursor: currentFedCursor, terminated: true };
            }

            const steer = await tryQueueSteer();
            if (steer === 'steered') continue;
            if (steer === 'reseed') break;

            if (shouldYield) {
              ledger.store.update(row.id, { turnState: { status: 'idle' } });
              return { status: 'completed', usage: totalUsage, lastFedCursor: currentFedCursor, terminated: false };
            }
          }
        } catch (error) {
          if (signal?.aborted) return { status: 'aborted' };
          if (currentSteps === 0) ledger.store.clear();
          else ledger.store.update(row.id, { turnState: { status: 'idle' } });
          throw error;
        }

        if (!restartedForReseed) break;
      }

      return { status: 'aborted' };
    },

    async compactLive(req: BackendLiveCompactionParams): Promise<BackendLiveCompactionResult> {
      const conv = createLlmConversation({
        endpoint,
        system: req.systemPrompt,
        state: req.row.backendState,
        initialChunks: req.sessionStore.loadChunks(req.row.id),
        logger,
        promptCacheKey,
      });
      const res = await conv.step({
        userPrompt: plainPrompt([{ kind: 'text', text: req.prompt }]),
        tools: req.toolSchemas,
        signal: req.signal,
        label: `${role}:compact-live`,
        dumpId: `${chatId}-${role}-compact-live-${Date.now()}`,
      });
      const summary = res.text.trim();
      if (res.toolCalls.length === 0 && summary.length > 0)
        return { ok: true, summary, usage: res.usage };
      return {
        ok: false,
        reason: res.toolCalls.length > 0
          ? `attempted ${res.toolCalls.length} tool call(s)`
          : 'returned empty text',
      };
    },

    async compactCold(req: BackendColdCompactionParams): Promise<{ readonly text: string; readonly usage: TokenUsage }> {
      const res = await callLlm({
        endpoint,
        system: req.systemPrompt,
        prompt: req.prompt,
        signal: req.signal,
        logger,
        label: `${role}:compact-cold`,
        promptCacheKey,
      });
      return { text: res.text.trim(), usage: res.usage };
    },
  };
};
