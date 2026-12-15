/**
 * Pure domain-agnostic concurrency primitive providing a single-flight,
 * abortable serial execution lane:
 *
 * - At most one task executes at a time, each receiving its own `AbortSignal`.
 * - `enqueue(task, { preempt? })`: high-priority FIFO queue; `preempt: true`
 *   aborts the in-flight task and clears any coalesced `wake()`.
 * - `wake()`: coalesced low-priority wakeup processed after `enqueue` drains.
 * - `halt()`: synchronous self-stop for callers terminating from inside a task
 *   without deadlocking on `dispose()`.
 * - `dispose()`: aborts in-flight work, rejects pending queued tasks, and
 *   awaits the active task unwinding cleanly.
 */
export interface SerialExecutor {
  readonly isBusy: () => boolean;
  readonly enqueue: <T>(
    task: (signal: AbortSignal) => Promise<T>,
    options?: { readonly preempt?: boolean },
  ) => Promise<T>;
  readonly wake: () => void;
  readonly halt: () => void;
  readonly dispose: () => Promise<void>;
}

export interface CreateSerialExecutorParams {
  readonly onWake?: (signal: AbortSignal) => Promise<void>;
  readonly onIdle?: () => void;
  /** Invoked when `onWake` or `onIdle` throws unexpectedly so `runLoop` never leaks unhandled rejections. */
  readonly onError?: (error: unknown) => void;
}

interface QueuedTask {
  readonly preempt: boolean;
  readonly run: (signal: AbortSignal) => Promise<unknown>;
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: unknown) => void;
}

export const createSerialExecutor = (params: CreateSerialExecutorParams = {}): SerialExecutor => {
  const { onWake, onIdle, onError } = params;

  const queue: QueuedTask[] = [];
  let wakeQueued = false;
  let closed = false;
  let activeAbort: AbortController | null = null;
  let activeLoop: Promise<void> | null = null;
  let disposePromise: Promise<void> | null = null;

  const rejectQueued = (reason: Error): void => {
    while (queue.length > 0) queue.shift()!.reject(reason);
  };

  const insertTask = (task: QueuedTask): void => {
    if (!task.preempt) {
      queue.push(task);
      return;
    }
    // Place preempting tasks ahead of normal tasks while preserving FIFO order among preempting tasks.
    const firstNormalIdx = queue.findIndex(item => !item.preempt);
    if (firstNormalIdx === -1) queue.push(task);
    else queue.splice(firstNormalIdx, 0, task);
  };

  const runLoop = async (): Promise<void> => {
    try {
      while (!closed) {
        if (queue.length > 0) {
          const job = queue.shift()!;
          const abort = new AbortController();
          activeAbort = abort;
          try {
            const result = await job.run(abort.signal);
            job.resolve(result);
          } catch (error) {
            job.reject(error);
          } finally {
            activeAbort = null;
          }
          continue;
        }

        if (!wakeQueued) break;
        wakeQueued = false;
        if (!onWake) continue;

        const abort = new AbortController();
        activeAbort = abort;
        try {
          await onWake(abort.signal);
        } catch (error) {
          if (!abort.signal.aborted && !closed) onError?.(error);
        } finally {
          activeAbort = null;
        }
      }
    } finally {
      activeLoop = null;
      if (!closed && queue.length === 0 && !wakeQueued) {
        try {
          onIdle?.();
        } catch (error) {
          onError?.(error);
        }
      }
    }
  };

  const kick = (): void => {
    if (closed) return;
    activeLoop ??= runLoop();
  };

  return {
    isBusy: () => activeLoop !== null,

    enqueue<T>(
      task: (signal: AbortSignal) => Promise<T>,
      options?: { readonly preempt?: boolean },
    ): Promise<T> {
      if (closed) return Promise.reject(new Error('SerialExecutor is closed'));
      const preempt = options?.preempt === true;
      if (preempt) {
        wakeQueued = false;
        activeAbort?.abort(new Error('Preempted by higher-priority task'));
      }
      return new Promise<T>((resolve, reject) => {
        insertTask({
          preempt,
          run: task,
          resolve: value => resolve(value as T),
          reject,
        });
        kick();
      });
    },

    wake(): void {
      if (closed) return;
      wakeQueued = true;
      kick();
    },

    halt(): void {
      if (closed) return;
      closed = true;
      wakeQueued = false;
      rejectQueued(new Error('SerialExecutor halted'));
    },

    dispose(): Promise<void> {
      if (disposePromise) return disposePromise;
      closed = true;
      wakeQueued = false;
      rejectQueued(new Error('SerialExecutor disposed'));
      activeAbort?.abort(new Error('SerialExecutor disposed'));
      disposePromise = (async () => {
        if (activeLoop) await activeLoop.catch(() => undefined);
      })();
      return disposePromise;
    },
  };
};
