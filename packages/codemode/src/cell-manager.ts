import { applyOutputTokenBudget, DEFAULT_MAX_OUTPUT_TOKENS } from './output-budget';
import type {
  ActiveCellSummary,
  CellCompletionPayload,
  CellExecuteOptions,
  CellExecutionLimits,
  CellManagerControl,
  CellObservation,
  CellWaitOptions,
  CodemodeHostHooks,
  CodemodeKeyValueSnapshot,
  CodemodeKeyValueStore,
  CodemodeOutputItem,
  CodemodeToolHost,
  CodeRunner,
  EnabledToolCatalogEntry,
  RunningCellHandle,
} from './types';

export interface CreateCellManagerParams {
  readonly runner: CodeRunner;
  readonly host: CodemodeToolHost;
  readonly kvStore: CodemodeKeyValueStore;
  readonly enabledTools: readonly EnabledToolCatalogEntry[];
  readonly hooks?: CodemodeHostHooks;
  readonly limits?: CellExecutionLimits;
  readonly maxActiveCells?: number;
}

export class CellNotFoundError extends Error {
  readonly cellId: string;

  constructor(cellId: string) {
    super(`exec cell ${cellId} not found`);
    this.name = 'CellNotFoundError';
    this.cellId = cellId;
  }
}

const DEFAULT_MAX_ACTIVE_CELLS = 16;
const DEFAULT_MAX_WALL_MS = 60 * 60 * 1_000;
const MAX_BUFFERED_COMPLETED_CELLS = 64;
const UNAWAITED_ABORT_DRAIN_MS = 2_000;

interface ActiveObserver {
  readonly maxOutputTokens: number;
  readonly timer?: ReturnType<typeof setTimeout>;
  readonly onAbort?: () => void;
  readonly signal?: AbortSignal;
  readonly resolve: (obs: CellObservation) => void;
  readonly observedStartedAtMs: number;
}

interface BufferedCompletion {
  readonly status: 'completed' | 'failed' | 'terminated';
  readonly durationMs: number;
  readonly items: readonly CodemodeOutputItem[];
  readonly error?: string;
}

interface LiveCell {
  readonly cellId: string;
  readonly originatingCallId: string;
  readonly maxOutputTokens: number;
  readonly startedAtMs: number;
  readonly preview: string;
  readonly abortController: AbortController;
  readonly inFlightHostCalls: Set<Promise<unknown>>;
  readonly inFlightNotifications: Set<Promise<unknown>>;
  readonly inFlightToolNames: Map<string, string>;
  readonly bufferedItems: CodemodeOutputItem[];
  readonly wallTimer?: ReturnType<typeof setTimeout>;
  storeSnapshot: CodemodeKeyValueSnapshot | null;
  handle: RunningCellHandle | null;
  observer: ActiveObserver | null;
  terminationWaiters: ActiveObserver[];
  closed: boolean;
  terminating: boolean;
  finalizingPromise: Promise<void> | null;
  bufferedCompletion: BufferedCompletion | null;
}

const formatSourcePreview = (source: string): string => {
  const clean = source
    .split('\n')
    .map(l => l.trim())
    .filter(l => l.length > 0 && !l.startsWith('//'))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > 80 ? `${clean.slice(0, 80)}...` : (clean || '<empty script>');
};

const waitWithTimeout = async (promises: Iterable<Promise<unknown>>, timeoutMs: number): Promise<void> => {
  const list = [...promises];
  if (list.length === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled(list),
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

export const createCellManager = (params: CreateCellManagerParams): CellManagerControl => {
  const { runner, host, kvStore, enabledTools, hooks } = params;
  const limits: CellExecutionLimits = params.limits ?? {};
  const maxActiveCells = params.maxActiveCells ?? DEFAULT_MAX_ACTIVE_CELLS;
  const maxWallMs = limits.maxWallMs ?? DEFAULT_MAX_WALL_MS;

  const cells = new Map<string, LiveCell>();
  let nextCellSeq = 1;
  let nextNestedCallSeq = 1;
  let permanentlyDisposed = false;
  let suppressingUnobservedCallbacks = false;

  const countRunningCells = (): number => {
    let count = 0;
    for (const cell of cells.values()) {
      if (!cell.closed) count += 1;
    }
    return count;
  };

  const pruneCompletedBuffer = (): void => {
    const completedIds: string[] = [];
    for (const [id, cell] of cells) {
      if (cell.closed) completedIds.push(id);
    }
    while (completedIds.length > MAX_BUFFERED_COMPLETED_CELLS) {
      const oldest = completedIds.shift();
      if (oldest !== undefined) cells.delete(oldest);
    }
  };

  const cleanupObserver = (obs: ActiveObserver): void => {
    if (obs.timer) clearTimeout(obs.timer);
    if (obs.signal && obs.onAbort) obs.signal.removeEventListener('abort', obs.onAbort);
  };

  const detachObserver = (cell: LiveCell): ActiveObserver | null => {
    const obs = cell.observer;
    if (!obs) return null;
    cell.observer = null;
    cleanupObserver(obs);
    return obs;
  };

  const drainBufferedItems = (cell: LiveCell, maxOutputTokens: number): CodemodeOutputItem[] => {
    const raw = cell.bufferedItems.splice(0, cell.bufferedItems.length);
    return applyOutputTokenBudget(raw, {
      maxOutputTokens,
      ...(hooks?.estimateTokens ? { estimateTokens: hooks.estimateTokens } : {}),
    });
  };

  const deliverYield = (cell: LiveCell): void => {
    const obs = detachObserver(cell);
    if (!obs) return;
    const items = drainBufferedItems(cell, obs.maxOutputTokens);
    obs.resolve({
      kind: 'yielded',
      cellId: cell.cellId,
      durationMs: Math.max(0, Date.now() - obs.observedStartedAtMs),
      items,
    });
  };

  const buildTerminalObservation = (
    cellId: string,
    status: 'completed' | 'failed' | 'terminated',
    durationMs: number,
    items: readonly CodemodeOutputItem[],
    error: string | undefined,
  ): CellObservation => {
    if (status === 'terminated') {
      return { kind: 'terminated', cellId, durationMs, items };
    }
    return {
      kind: 'completed',
      cellId,
      durationMs,
      items,
      ...(status === 'failed' && error !== undefined ? { error } : {}),
    };
  };

  const finalizeCell = (cell: LiveCell, payload: CellCompletionPayload): Promise<void> => {
    if (cell.finalizingPromise) return cell.finalizingPromise;
    cell.closed = true;
    const run = (async () => {
      if (cell.wallTimer) clearTimeout(cell.wallTimer);

      // Match Codex CallbackCompletion::DrainNotifications vs CallbackCompletion::Cancel:
      // normal completion / error drains in-flight notify() calls before aborting unawaited tools;
      // explicit termination cancels notifications immediately alongside unawaited tools.
      if (payload.status !== 'terminated') {
        await waitWithTimeout(cell.inFlightNotifications, UNAWAITED_ABORT_DRAIN_MS);
      }

      const hostRunningNames = [...cell.inFlightToolNames.values()];
      const allAbortedNames = [...new Set([...payload.abortedUnawaitedTools, ...hostRunningNames])];

      if (!cell.abortController.signal.aborted) {
        cell.abortController.abort(
          payload.status === 'terminated'
            ? new Error(`Code cell ${cell.cellId} terminated`)
            : new Error(`Code cell ${cell.cellId} exited`),
        );
      }

      if (payload.status === 'terminated') {
        await waitWithTimeout(cell.inFlightNotifications, UNAWAITED_ABORT_DRAIN_MS);
      }
      await waitWithTimeout(cell.inFlightHostCalls, UNAWAITED_ABORT_DRAIN_MS);

      // Release this cell's snapshot BEFORE committing so self-only commits take the zero-copy fast path.
      cell.storeSnapshot?.close();
      cell.storeSnapshot = null;

      let effectiveError = payload.error;
      let effectiveStatus = payload.status;

      // Codex commits store() writes on both completed and failed runs; only termination discards them.
      // Read-only cells that loaded keys also refresh LRU access recency on commit.
      if (effectiveStatus !== 'terminated' && (payload.storeWrites.size > 0 || payload.accessedKeys.size > 0)) {
        try {
          await kvStore.commit(payload.storeWrites, payload.accessedKeys);
        } catch (err) {
          effectiveStatus = 'failed';
          effectiveError = err instanceof Error ? err.message : String(err);
        }
      }

      if (effectiveStatus === 'completed' && !payload.explicitExit && allAbortedNames.length > 0) {
        cell.bufferedItems.push({
          kind: 'text',
          text: `[Warning: ${allAbortedNames.length} unawaited tool call(s) were still running at script exit and aborted: ${allAbortedNames.join(', ')}. They may have partially or completely executed side effects before abort took effect; inspect state if needed and use \`await\` to wait for tool completion.]`,
        });
      }

      for (const rej of payload.unhandledRejections) {
        cell.bufferedItems.push({
          kind: 'text',
          text: `[Warning: Unhandled promise rejection in tools.${rej.toolName}: ${rej.message}]`,
        });
      }

      if (effectiveStatus === 'failed' && effectiveError !== undefined) {
        cell.bufferedItems.push({
          kind: 'text',
          text: `Script error:\n${effectiveError}`,
        });
      }

      const primaryObs = detachObserver(cell);
      const termWaiters = cell.terminationWaiters.splice(0, cell.terminationWaiters.length);
      for (const w of termWaiters) cleanupObserver(w);

      if (primaryObs || termWaiters.length > 0) {
        const rawSnapshot = cell.bufferedItems.splice(0, cell.bufferedItems.length);
        cells.delete(cell.cellId);

        const deliverTo = (obs: ActiveObserver): void => {
          const items = applyOutputTokenBudget(rawSnapshot, {
            maxOutputTokens: obs.maxOutputTokens,
            ...(hooks?.estimateTokens ? { estimateTokens: hooks.estimateTokens } : {}),
          });
          obs.resolve(
            buildTerminalObservation(
              cell.cellId,
              effectiveStatus,
              Math.max(0, Date.now() - obs.observedStartedAtMs),
              items,
              effectiveError,
            ),
          );
        };

        if (primaryObs) deliverTo(primaryObs);
        for (const waiter of termWaiters) deliverTo(waiter);
        return;
      }

      // No active observer: buffer the completed outcome so a subsequent `wait({ cell_id })`
      // retrieves the completed result cleanly (Codex CompletionDelivery::Buffered), AND
      // fire `onUnobservedCompletion` for event-driven hosts.
      const remainingRaw = cell.bufferedItems.splice(0, cell.bufferedItems.length);
      const durationMs = Math.max(0, Date.now() - cell.startedAtMs);
      cell.bufferedCompletion = {
        status: effectiveStatus,
        durationMs,
        items: remainingRaw,
        ...(effectiveStatus === 'failed' && effectiveError !== undefined ? { error: effectiveError } : {}),
      };
      pruneCompletedBuffer();

      if (!permanentlyDisposed && !suppressingUnobservedCallbacks && hooks?.onUnobservedCompletion) {
        const budgeted = applyOutputTokenBudget(remainingRaw, {
          maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
          ...(hooks.estimateTokens ? { estimateTokens: hooks.estimateTokens } : {}),
        });
        await hooks.onUnobservedCompletion({
          cellId: cell.cellId,
          status: effectiveStatus,
          durationMs,
          preview: cell.preview,
          output: budgeted,
          ...(effectiveStatus === 'failed' && effectiveError !== undefined ? { error: effectiveError } : {}),
        });
      }
    })();
    cell.finalizingPromise = run;
    return run;
  };

  const attachObserver = (
    cell: LiveCell,
    yieldTimeMs: number,
    maxOutputTokens: number,
    observedStartedAtMs: number,
    signal?: AbortSignal,
  ): Promise<CellObservation> => {
    if (cell.observer) {
      return Promise.reject(new Error(`Cell "${cell.cellId}" already has an active wait observer.`));
    }

    return new Promise<CellObservation>(resolve => {
      if (yieldTimeMs <= 0) {
        const items = drainBufferedItems(cell, maxOutputTokens);
        resolve({
          kind: 'yielded',
          cellId: cell.cellId,
          durationMs: Math.max(0, Date.now() - observedStartedAtMs),
          items,
        });
        return;
      }

      const timer = Number.isFinite(yieldTimeMs)
        ? setTimeout(() => {
            if (!cell.closed) deliverYield(cell);
          }, yieldTimeMs)
        : undefined;

      const onAbort = (): void => {
        // Preemption yields accumulated output cleanly while the cell continues running (Codex preempt semantics).
        if (!cell.closed) deliverYield(cell);
      };

      if (signal) {
        if (signal.aborted) {
          if (timer) clearTimeout(timer);
          const items = drainBufferedItems(cell, maxOutputTokens);
          resolve({
            kind: 'yielded',
            cellId: cell.cellId,
            durationMs: Math.max(0, Date.now() - observedStartedAtMs),
            items,
          });
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      cell.observer = {
        maxOutputTokens,
        ...(timer ? { timer } : {}),
        ...(signal ? { signal, onAbort } : {}),
        resolve,
        observedStartedAtMs,
      };
    });
  };

  const terminateRunningCellsInternal = async (permanent: boolean): Promise<void> => {
    if (permanent) permanentlyDisposed = true;
    suppressingUnobservedCallbacks = true;
    try {
      const snapshot = [...cells.values()];
      await Promise.allSettled(snapshot.map(async cell => {
        if (cell.closed) {
          cells.delete(cell.cellId);
          return;
        }
        cell.terminating = true;
        cell.abortController.abort(new Error(`Code cell ${cell.cellId} terminated`));
        const donePromise = cell.handle?.done;
        cell.handle?.terminate();
        if (donePromise) await waitWithTimeout([donePromise], UNAWAITED_ABORT_DRAIN_MS);
        if (!cell.closed) {
          await finalizeCell(cell, {
            status: 'terminated',
            storeWrites: new Map(),
            accessedKeys: new Set(),
            explicitExit: false,
            abortedUnawaitedTools: [...cell.inFlightToolNames.values()],
            unhandledRejections: [],
          });
        }
      }));
      cells.clear();
    } finally {
      suppressingUnobservedCallbacks = false;
    }
  };

  return {
    async executeCell(options: CellExecuteOptions): Promise<CellObservation> {
      if (permanentlyDisposed) throw new Error('Codemode session is shut down.');
      if (options.signal?.aborted) throw new Error('Execution aborted before starting.');
      if (countRunningCells() >= maxActiveCells) {
        throw new Error(`Maximum concurrent running code cells (${maxActiveCells}) reached; wait for or terminate an existing cell first.`);
      }

      const cellId = String(nextCellSeq++);
      const storeSnapshot = await kvStore.openSnapshot();
      if (permanentlyDisposed) {
        storeSnapshot.close();
        throw new Error('Codemode session is shut down.');
      }
      if (options.signal?.aborted) {
        storeSnapshot.close();
        throw new Error('Execution aborted before starting.');
      }

      const abortController = new AbortController();
      const startedAtMs = Date.now();
      const preview = formatSourcePreview(options.source);

      const cell: LiveCell = {
        cellId,
        originatingCallId: options.callId ?? `cell-${cellId}`,
        maxOutputTokens: options.maxOutputTokens,
        startedAtMs,
        preview,
        abortController,
        inFlightHostCalls: new Set(),
        inFlightNotifications: new Set(),
        inFlightToolNames: new Map(),
        bufferedItems: [],
        wallTimer: Number.isFinite(maxWallMs)
          ? setTimeout(() => {
              if (!cell.closed) {
                cell.terminating = true;
                cell.bufferedItems.push({
                  kind: 'text',
                  text: `[Cell ${cellId} reached maximum wall time (${Math.round(maxWallMs / 1000)}s) and was terminated.]`,
                });
                cell.abortController.abort(new Error(`Cell ${cellId} exceeded wall time limit`));
                cell.handle?.terminate();
              }
            }, maxWallMs)
          : undefined,
        storeSnapshot,
        handle: null,
        observer: null,
        terminationWaiters: [],
        closed: false,
        terminating: false,
        finalizingPromise: null,
        bufferedCompletion: null,
      };
      cells.set(cellId, cell);

      let syncYieldRequested = false;

      let handle: RunningCellHandle;
      try {
        handle = await runner.spawnCell({
          cellId,
          source: options.source,
          tools: enabledTools,
          storeSnapshot,
          limits,
          bridge: {
            invokeTool: (toolName, args) => {
              const nestedCallId = `tool-${nextNestedCallSeq++}`;
              cell.inFlightToolNames.set(nestedCallId, toolName);
              const callPromise = host.invokeTool({
                cellId,
                nestedCallId,
                name: toolName,
                args,
                signal: cell.abortController.signal,
              }).finally(() => {
                cell.inFlightToolNames.delete(nestedCallId);
                cell.inFlightHostCalls.delete(callPromise);
              });
              cell.inFlightHostCalls.add(callPromise);
              return callPromise;
            },
            emitItem: item => {
              if (!cell.closed) cell.bufferedItems.push(item);
            },
            emitNotify: text => {
              if (cell.closed || !hooks?.onNotify) return;
              if (text.trim().length === 0) return;
              const budgetedItems = applyOutputTokenBudget([{ kind: 'text', text }], {
                maxOutputTokens: cell.maxOutputTokens,
                ...(hooks.estimateTokens ? { estimateTokens: hooks.estimateTokens } : {}),
              });
              const budgetedText = budgetedItems
                .filter((item): item is Extract<CodemodeOutputItem, { kind: 'text' }> => item.kind === 'text')
                .map(item => item.text)
                .join('');
              if (budgetedText.trim().length === 0) return;

              let maybePromise: Promise<void> | void;
              try {
                maybePromise = hooks.onNotify({
                  cellId,
                  callId: cell.originatingCallId,
                  text: budgetedText,
                  signal: cell.abortController.signal,
                });
              } catch {
                return;
              }
              if (maybePromise && typeof maybePromise.then === 'function') {
                const notifyPromise = Promise.resolve(maybePromise)
                  .catch(() => undefined)
                  .finally(() => {
                    cell.inFlightNotifications.delete(notifyPromise);
                  });
                cell.inFlightNotifications.add(notifyPromise);
              }
            },
            requestYield: () => {
              if (cell.closed) return;
              if (!cell.handle) {
                // `yield_control()` invoked synchronously during initial eval before observer attaches.
                syncYieldRequested = true;
                return;
              }
              // Unobserved `yield_control()` is a no-op (matching Codex cell_actor).
              if (cell.observer) {
                queueMicrotask(() => {
                  if (!cell.closed && cell.observer) deliverYield(cell);
                });
              }
            },
          },
        });
      } catch (err) {
        if (cell.wallTimer) clearTimeout(cell.wallTimer);
        cell.storeSnapshot?.close();
        cell.storeSnapshot = null;
        cells.delete(cellId);
        throw err;
      }

      cell.handle = handle;

      if (cell.closed || cell.terminating) {
        handle.terminate();
        if (cell.finalizingPromise) await cell.finalizingPromise;
        cells.delete(cell.cellId);
        return {
          kind: 'terminated',
          cellId: cell.cellId,
          durationMs: Math.max(0, Date.now() - startedAtMs),
          items: drainBufferedItems(cell, options.maxOutputTokens),
        };
      }

      // Give synchronous completion (already-resolved `handle.done`) priority before deciding to yield.
      const SYNC_SENTINEL = Symbol('pending');
      const immediatePayload = await Promise.race([
        handle.done,
        Promise.resolve(SYNC_SENTINEL),
      ]);

      if (immediatePayload !== SYNC_SENTINEL) {
        const obsPromise = new Promise<CellObservation>(resolve => {
          cell.observer = {
            maxOutputTokens: options.maxOutputTokens,
            resolve,
            observedStartedAtMs: startedAtMs,
          };
        });
        await finalizeCell(cell, immediatePayload);
        return await obsPromise;
      }

      // Cell is still running asynchronously.
      void handle.done.then(payload => finalizeCell(cell, payload));

      if (syncYieldRequested) {
        const items = drainBufferedItems(cell, options.maxOutputTokens);
        return {
          kind: 'yielded',
          cellId: cell.cellId,
          durationMs: Math.max(0, Date.now() - startedAtMs),
          items,
        };
      }

      return await attachObserver(
        cell,
        options.yieldTimeMs,
        options.maxOutputTokens,
        startedAtMs,
        options.signal,
      );
    },

    async waitCell(options: CellWaitOptions): Promise<CellObservation> {
      const cell = cells.get(options.cellId);
      if (!cell) {
        throw new CellNotFoundError(options.cellId);
      }

      // Already finalizing or completed while running unobserved: wait for finalizeCell to finish
      // populating `bufferedCompletion`, then deliver and close cleanly.
      if (cell.closed || cell.finalizingPromise) {
        if (cell.finalizingPromise) await cell.finalizingPromise;
        const buffered = cell.bufferedCompletion;
        cells.delete(cell.cellId);
        if (!buffered) throw new CellNotFoundError(options.cellId);
        const items = applyOutputTokenBudget(buffered.items, {
          maxOutputTokens: options.maxOutputTokens,
          ...(hooks?.estimateTokens ? { estimateTokens: hooks.estimateTokens } : {}),
        });
        return buildTerminalObservation(
          cell.cellId,
          buffered.status,
          buffered.durationMs,
          items,
          buffered.error,
        );
      }

      const observedStartedAtMs = Date.now();

      if (options.terminate) {
        cell.terminating = true;
        const termPromise = new Promise<CellObservation>(resolve => {
          const waiter: ActiveObserver = {
            maxOutputTokens: options.maxOutputTokens,
            resolve,
            observedStartedAtMs,
          };
          cell.terminationWaiters.push(waiter);
        });
        cell.abortController.abort(new Error(`Code cell ${cell.cellId} terminated by wait`));
        cell.handle?.terminate();
        return await termPromise;
      }

      return await attachObserver(
        cell,
        options.yieldTimeMs,
        options.maxOutputTokens,
        observedStartedAtMs,
        options.signal,
      );
    },

    async terminateAllCells(): Promise<void> {
      await terminateRunningCellsInternal(false);
    },

    async shutdown(): Promise<void> {
      await terminateRunningCellsInternal(true);
    },

    listActiveCells(): readonly ActiveCellSummary[] {
      return [...cells.values()]
        .filter(c => !c.closed)
        .map(c => ({
          cellId: c.cellId,
          startedAtMs: c.startedAtMs,
          preview: c.preview,
          activeTools: [...new Set([
            ...(c.handle?.getActiveTools() ?? []),
            ...c.inFlightToolNames.values(),
          ])],
        }));
    },

    async clearStore(): Promise<void> {
      await kvStore.clear();
    },
  };
};
