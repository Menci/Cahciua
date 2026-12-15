import type { AcpConversation, AcpEndpoint, AcpRuntime } from '@cahciua/acp';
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
import type { Logger } from '@guiiai/logg';

import type {
  AgentBackend,
  AgentTurnOutcome,
  BackendColdCompactionParams,
  BackendLiveCompactionParams,
  BackendLiveCompactionResult,
  BackendTurnParams,
} from './types';

export interface CreateAcpBackendParams {
  readonly endpoint: AcpEndpoint;
  readonly acp: AcpRuntime;
  readonly role: AgentSessionRole;
  readonly logger: Logger;
}

/** Remote-driven `AgentBackend` encapsulating `@cahciua/acp` sessions and mid-turn steering. */
export const createAcpBackend = (params: CreateAcpBackendParams): AgentBackend => {
  const { endpoint, acp, role, logger } = params;
  const kind = `acp:${endpoint.name}` as const;
  const model = endpoint.model ?? endpoint.name;
  const maxImagesAllowed = endpoint.maxImagesAllowed;
  const log = logger.withContext(`agent:${role}`);

  let activeConv: AcpConversation | null = null;
  let activeSteerHook: (() => void) | null = null;

  const closeActive = async (closeRemote: boolean): Promise<void> => {
    const conv = activeConv;
    activeConv = null;
    if (conv) await conv.close({ closeRemote });
  };

  return {
    kind,
    model,
    ...(maxImagesAllowed !== undefined ? { maxImagesAllowed } : {}),

    notifyNewEvents(): void {
      activeSteerHook?.();
    },

    async reset(persistedState: string | null): Promise<void> {
      await closeActive(true);
      if (persistedState) await acp.terminateSession(endpoint, persistedState);
    },

    async dispose(options?: { readonly closeRemote?: boolean }): Promise<void> {
      activeSteerHook = null;
      await closeActive(options?.closeRemote ?? false);
    },

    async runTurn(turn: BackendTurnParams): Promise<AgentTurnOutcome> {
      const { systemPrompt, ledger, toolExecutor, context, resetSession, signal, hooks } = turn;
      const totalUsage = emptyTokenUsage();
      let forceReseed = false;
      let sessionNotFoundRetried = false;

      while (true) {
        if (signal?.aborted) return { status: 'aborted' };

        const existing = ledger.store.load();
        let row: AgentSessionRecord;
        let turnPrompt: PromptEnvelope;
        let nextCursor: number;
        let nextImages: number;

        if (!forceReseed && ledger.isRowCompatible(existing) && existing.backendState) {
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
          turnPrompt = budgetedDelta.prompt;
          nextCursor = Math.max(row.lastFedCursor, delta.cursor);
          nextImages = row.activeImageCount + budgetedDelta.images;
        } else {
          forceReseed = false;
          await closeActive(true);
          const full = await context.loadFullWindow(existing ? 'reseed' : 'turn_start');
          const budgeted = await ledger.budgetSeedPrompt(full.prompt, signal);
          row = ledger.store.replace({
            backendKind: ledger.backendKind,
            modelName: ledger.model,
            systemHash: ledger.systemHash,
            turnState: { status: 'running', pendingTools: [] },
          });
          turnPrompt = budgeted.prompt;
          nextCursor = full.cursor;
          nextImages = budgeted.images;
        }

        let currentFedCursor = nextCursor;
        let currentImages = nextImages;
        let currentSteps = row.stepCount;
        let terminatedByTool = false;
        let reseedRequested = false;

        const pendingTracker = ledger.createPendingTracker(row.id, () => ({
          activeImageCount: currentImages,
          stepCount: currentSteps,
        }));

        const turnAbort = new AbortController();
        const onExternalAbort = (): void => turnAbort.abort(signal?.reason);
        signal?.addEventListener('abort', onExternalAbort, { once: true });

        await closeActive(false);
        const conv = acp.openConversation({
          endpoint,
          state: row.backendState,
          systemPrompt,
          toolMode: {
            kind: 'interactive',
            tools: toolExecutor.schemas,
            callTool: async (name, args, callSignal) => {
              const callId = `acp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
              currentSteps += 1;
              pendingTracker.add({ callId, name, args: JSON.stringify(args) });

              const effectiveSignal = callSignal ?? turnAbort.signal;
              const executed = await toolExecutor.execute(
                { callId, name, args },
                {
                  signal: effectiveSignal,
                  onToolStart: hooks?.onToolStart,
                  onToolEnd: hooks?.onToolEnd,
                },
              );
              // Prune only after execute + onToolEnd commit; aborted calls stay persisted for restart recovery.
              pendingTracker.remove(callId);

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
                ledger.store.update(row.id, { activeImageCount: currentImages });
              }
              return budgeted;
            },
          },
        });
        activeConv = conv;

        let steerRunning = false;
        let steerQueued = false;
        const drainSteer = async (): Promise<void> => {
          if (steerRunning) {
            steerQueued = true;
            return;
          }
          steerRunning = true;
          try {
            do {
              steerQueued = false;
              if (turnAbort.signal.aborted) return;
              const delta = await context.loadDelta(currentFedCursor, 'steer');
              if (!delta.hasExternalContent) continue;
              const incomingImgs = countPromptImages(delta.prompt);
              if (ledger.exceedsWatermark(currentImages, incomingImgs)) {
                ledger.logReseed('steer', currentImages, incomingImgs);
                reseedRequested = true;
                turnAbort.abort(new Error('Image watermark exceeded during steer; re-seeding'));
                return;
              }
              const budgeted = await ledger.budgetDeltaPrompt(delta.prompt, turnAbort.signal);
              // Synchronously reserve image slots before awaiting conv.steer to prevent TOCTOU races with callTool.
              if (ledger.exceedsWatermark(currentImages, budgeted.images)) {
                ledger.logReseed('steer', currentImages, budgeted.images);
                reseedRequested = true;
                turnAbort.abort(new Error('Image watermark exceeded during steer; re-seeding'));
                return;
              }
              currentImages += budgeted.images;
              let steered = false;
              try {
                steered = await conv.steer(budgeted.prompt);
              } finally {
                if (!steered) currentImages -= budgeted.images;
              }
              if (steered) {
                currentFedCursor = Math.max(currentFedCursor, delta.cursor);
                ledger.store.update(row.id, { lastFedCursor: currentFedCursor, activeImageCount: currentImages });
                log.withFields({ cursor: currentFedCursor, images: currentImages }).log('Steered active ACP turn');
              }
            } while (steerQueued && !turnAbort.signal.aborted);
          } finally {
            steerRunning = false;
          }
        };

        activeSteerHook = () => {
          void drainSteer().catch(err => log.withError(err).debug('ACP mid-turn steer skipped'));
        };

        ledger.store.update(row.id, {
          lastFedCursor: currentFedCursor,
          activeImageCount: currentImages,
          turnState: { status: 'running', pendingTools: [] },
        });

        const finalizeIdle = (inputTokens?: number): AgentTurnOutcome => {
          ledger.store.update(row.id, {
            backendState: conv.getState(),
            lastFedCursor: currentFedCursor,
            ...(inputTokens !== undefined ? { lastInputTokens: inputTokens } : {}),
            activeImageCount: currentImages,
            stepCount: currentSteps + 1,
            turnState: { status: 'idle' },
          });
          return {
            status: 'completed',
            usage: totalUsage,
            lastFedCursor: currentFedCursor,
            terminated: terminatedByTool,
          };
        };

        try {
          const res = await conv.runTurn(turnPrompt, { signal: turnAbort.signal });
          Object.assign(totalUsage, addTokenUsage(totalUsage, res.usage));
          if (terminatedByTool) return finalizeIdle(res.usage.inputTokens);
          if (reseedRequested) {
            await resetSession();
            forceReseed = true;
            continue;
          }
          if (signal?.aborted) return { status: 'aborted' };

          const outcome = finalizeIdle(res.usage.inputTokens);
          if (res.text.trim().length > 0)
            await hooks?.onAssistantText?.(res.text);
          return outcome;
        } catch (error) {
          if (terminatedByTool) return finalizeIdle();
          if (reseedRequested) {
            await resetSession();
            forceReseed = true;
            continue;
          }
          if (signal?.aborted) return { status: 'aborted' };
          if (isProviderError(error, 'session_not_found') && !sessionNotFoundRetried) {
            log.withError(error).warn('Remote ACP session missing; re-seeding cleanly');
            sessionNotFoundRetried = true;
            await resetSession();
            forceReseed = true;
            continue;
          }
          if (currentSteps === 0)
            await resetSession();
          else
            ledger.store.update(row.id, { backendState: conv.getState(), turnState: { status: 'idle' } });
          throw error;
        } finally {
          activeSteerHook = null;
          signal?.removeEventListener('abort', onExternalAbort);
        }
      }
    },

    async compactLive(req: BackendLiveCompactionParams): Promise<BackendLiveCompactionResult> {
      if (!req.row.backendState)
        return { ok: false, reason: 'missing ACP backend state' };
      await closeActive(false);
      const conv = acp.openConversation({
        endpoint,
        state: req.row.backendState,
        systemPrompt: req.systemPrompt,
        toolMode: { kind: 'refuse_all', tools: req.toolSchemas },
      });
      try {
        const res = await conv.runTurn(
          plainPrompt([{ kind: 'text', text: req.prompt }]),
          { signal: req.signal },
        );
        req.signal?.throwIfAborted();
        const summary = res.text.trim();
        if (res.refusedToolCalls.length === 0 && summary.length > 0)
          return { ok: true, summary, usage: res.usage };
        return {
          ok: false,
          reason: res.refusedToolCalls.length > 0
            ? `attempted refused tools (${res.refusedToolCalls.join(', ')})`
            : 'returned empty text',
        };
      } finally {
        await conv.close({ closeRemote: false });
      }
    },

    async compactCold(req: BackendColdCompactionParams): Promise<{ readonly text: string; readonly usage: TokenUsage }> {
      const conv = acp.openConversation({
        endpoint,
        systemPrompt: req.systemPrompt,
        toolMode: { kind: 'none' },
      });
      try {
        const res = await conv.runTurn(req.prompt, { signal: req.signal });
        req.signal?.throwIfAborted();
        return { text: res.text.trim(), usage: res.usage };
      } finally {
        await conv.close({ closeRemote: true });
      }
    },
  };
};
