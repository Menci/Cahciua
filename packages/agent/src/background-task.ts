import { truncateUtf8HeadTail } from '@cahciua/contracts';
import type {
  BackgroundTaskCompletion,
  BackgroundTaskSummary,
  FinishedBackgroundTaskSummary,
  RunningBackgroundTaskSummary,
  ToolOutputStore,
} from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';

import type { ToolOutput, ToolProgressHandle } from './tool-types';

export type {
  BackgroundTaskCompletion,
  BackgroundTaskSummary,
  FinishedBackgroundTaskSummary,
  RunningBackgroundTaskSummary,
};

export interface RunOrBackgroundParams {
  readonly toolName: string;
  readonly preview: string;
  readonly intention?: string;
  /** Foreground wait budget in ms before promoting to background (`0` promotes immediately). */
  readonly waitMs: number;
  /** Optional hard timeout in ms enforced across foreground and background execution. */
  readonly maxTimeoutMs?: number;
  /** Foreground abort signal; cancels the task ONLY while still waiting in foreground. */
  readonly foregroundSignal?: AbortSignal;
  readonly run: (ctx: {
    readonly signal: AbortSignal;
    readonly progress: ToolProgressHandle;
  }) => Promise<ToolOutput> | ToolOutput;
}

export type RunOrBackgroundResult =
  | { readonly backgrounded: false; readonly output: ToolOutput }
  | {
    readonly backgrounded: true;
    readonly taskId: number;
    readonly toolName: string;
    readonly preview: string;
    readonly partialOutput: string;
  };

/**
 * Isolated tool-agnostic background-task namespace bound to one owner (a
 * primary chat or an individual subagent). Any tool declaring `meta.background`
 * is promoted transparently by `ToolExecutor` via `runOrBackground`.
 */
export interface BackgroundTaskScope {
  readonly runOrBackground: (params: RunOrBackgroundParams) => Promise<RunOrBackgroundResult>;
  readonly list: () => BackgroundTaskSummary[];
  readonly peekLiveOutput: (taskId: number, offsetChars?: number, limitChars?: number) => {
    output: string;
    totalChars: number;
    truncated: boolean;
  } | { error: string };
  readonly kill: (taskId: number) => { ok: true } | { error: string };
  /** Aborts all running tasks in this scope while keeping the scope reusable (e.g. on `/clear`). */
  readonly killAll: () => void;
  readonly dispose: () => Promise<void>;
}

export interface BackgroundTaskManagerConfig {
  readonly maxOutputBytes: number;
  readonly maxTasksPerScope: number;
}

export interface CreateBackgroundTaskScopeParams {
  readonly toolOutputStore: ToolOutputStore;
  readonly onCompleted: (event: BackgroundTaskCompletion) => void;
  /** Optional scoped logger (e.g. carrying per-chat `chat` label) overriding the manager default. */
  readonly logger?: Logger;
}

export interface BackgroundTaskManager {
  readonly createScope: (params: CreateBackgroundTaskScopeParams) => BackgroundTaskScope;
  readonly disposeAll: () => Promise<void>;
}

const COMPLETION_EXCERPT_BYTES = 1_500;
const PREVIEW_MAX_CHARS = 60;
const DEFAULT_PEEK_LIMIT_CHARS = 8_000;

const normalizePreview = (value: string): string => {
  const clean = value.replace(/\s+/g, ' ').trim();
  return clean.length > PREVIEW_MAX_CHARS
    ? `${clean.slice(0, PREVIEW_MAX_CHARS)}...`
    : clean;
};

const formatToolOutputText = (output: ToolOutput): string => {
  if (typeof output.content === 'string') return output.content;
  return output.content
    .map(part => (part.kind === 'text' ? part.text : `[image:${part.mimeType}]`))
    .join('');
};

class TaskTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Timed out after ${Math.round(timeoutMs / 1000)}s`);
    this.name = 'TaskTimeoutError';
  }
}

interface InternalTask {
  readonly id: number;
  readonly toolName: string;
  preview: string;
  readonly intention?: string;
  readonly startedAtMs: number;
  readonly timeoutMs?: number;
  readonly abortController: AbortController;
  readonly chunks: Buffer[];
  bufferedBytes: number;
  droppedBytes: number;
  totalBytes: number;
  lines: number;
  backgrounded: boolean;
  suppressed: boolean;
  status: 'running' | 'completed' | 'failed' | 'killed' | 'timed_out';
  finishedAtMs?: number;
  outputId?: number;
  timeoutTimer?: ReturnType<typeof setTimeout>;
  settledPromise: Promise<void>;
}

export const createBackgroundTaskManager = (
  config: BackgroundTaskManagerConfig,
  logger: Logger,
): BackgroundTaskManager => {
  const scopes = new Set<BackgroundTaskScope>();

  const createScope = (scopeParams: CreateBackgroundTaskScopeParams): BackgroundTaskScope => {
    const scopeLog = (scopeParams.logger ?? logger).withContext('tasks');
    const tasks = new Map<number, InternalTask>();
    const foregroundTasks = new Set<InternalTask>();
    let nextTaskId = 1;
    let disposed = false;

    const appendOutput = (task: InternalTask, chunk: string | Buffer): void => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      if (buf.length === 0) return;
      task.totalBytes += buf.length;
      for (const byte of buf) {
        if (byte === 10) task.lines += 1;
      }
      task.chunks.push(buf);
      task.bufferedBytes += buf.length;
      while (task.bufferedBytes > config.maxOutputBytes && task.chunks.length > 1) {
        const dropped = task.chunks.shift()!;
        task.bufferedBytes -= dropped.length;
        task.droppedBytes += dropped.length;
      }
      if (task.bufferedBytes > config.maxOutputBytes && task.chunks.length === 1) {
        const only = task.chunks[0]!;
        const excess = only.length - config.maxOutputBytes;
        task.chunks[0] = only.subarray(excess);
        task.bufferedBytes = config.maxOutputBytes;
        task.droppedBytes += excess;
      }
    };

    const readBufferedOutput = (task: InternalTask): string => {
      const body = Buffer.concat(task.chunks).toString('utf8');
      if (task.droppedBytes > 0)
        return `[... ${task.droppedBytes} earlier bytes dropped from live buffer ...]\n${body}`;
      return body;
    };

    const clearTaskTimer = (task: InternalTask): void => {
      if (task.timeoutTimer) {
        clearTimeout(task.timeoutTimer);
        task.timeoutTimer = undefined;
      }
    };

    const abortTask = (task: InternalTask, markStatus: 'killed' | 'timed_out', suppressCallback: boolean, reason: Error): void => {
      if (suppressCallback) task.suppressed = true;
      if (task.status !== 'running') return;
      task.status = markStatus;
      clearTaskTimer(task);
      task.abortController.abort(reason);
    };

    const pruneFinishedIfNeeded = (): void => {
      if (tasks.size < config.maxTasksPerScope) return;
      for (const [id, task] of tasks) {
        if (task.status !== 'running') {
          tasks.delete(id);
          if (tasks.size < config.maxTasksPerScope) break;
        }
      }
    };

    const toSummary = (task: InternalTask): BackgroundTaskSummary => {
      const base = {
        id: task.id,
        toolName: task.toolName,
        preview: task.preview,
        ...(task.intention ? { intention: task.intention } : {}),
        startedAtMs: task.startedAtMs,
        ...(task.timeoutMs !== undefined ? { timeoutMs: task.timeoutMs } : {}),
        lines: task.lines,
        bytes: task.totalBytes,
      };
      if (task.status === 'running')
        return { ...base, status: 'running' };
      return {
        ...base,
        status: task.status,
        finishedAtMs: task.finishedAtMs ?? Date.now(),
        ...(task.outputId !== undefined ? { outputId: task.outputId } : {}),
      };
    };

    const runOrBackground = async (params: RunOrBackgroundParams): Promise<RunOrBackgroundResult> => {
      if (disposed) throw new Error('BackgroundTaskScope has been disposed');
      params.foregroundSignal?.throwIfAborted();

      pruneFinishedIfNeeded();
      const runningCount = [...tasks.values()].filter(t => t.status === 'running').length + foregroundTasks.size;
      if (runningCount >= config.maxTasksPerScope) {
        throw new Error(
          `Maximum concurrent background tasks (${config.maxTasksPerScope}) reached; kill or wait for existing tasks first.`,
        );
      }

      const id = nextTaskId++;
      const startedAtMs = Date.now();
      const abortController = new AbortController();

      let resolveSettled!: () => void;
      const settledPromise = new Promise<void>(resolve => { resolveSettled = resolve; });

      const task: InternalTask = {
        id,
        toolName: params.toolName,
        preview: normalizePreview(params.preview),
        ...(params.intention ? { intention: params.intention } : {}),
        startedAtMs,
        ...(params.maxTimeoutMs !== undefined ? { timeoutMs: params.maxTimeoutMs } : {}),
        abortController,
        chunks: [],
        bufferedBytes: 0,
        droppedBytes: 0,
        totalBytes: 0,
        lines: 0,
        backgrounded: false,
        suppressed: false,
        status: 'running',
        settledPromise,
      };

      const progress: ToolProgressHandle = {
        appendOutput: chunk => appendOutput(task, chunk),
        setPreview: preview => { task.preview = normalizePreview(preview); },
      };

      foregroundTasks.add(task);

      if (params.maxTimeoutMs !== undefined) {
        const limitMs = params.maxTimeoutMs;
        task.timeoutTimer = setTimeout(() => {
          scopeLog.withFields({
            taskId: task.id,
            tool: task.toolName,
            preview: task.preview,
            elapsedMs: Date.now() - task.startedAtMs,
          }).warn('Task timed out');
          abortTask(task, 'timed_out', false, new TaskTimeoutError(limitMs));
        }, limitMs);
      }

      let foregroundResult: { ok: true; output: ToolOutput } | { ok: false; error: unknown } | null = null;

      const emitBackgroundCompletion = (fullText: string, header?: string): void => {
        if (!task.backgrounded || task.suppressed || disposed) return;
        const body = fullText.trim();
        const combined = header ? (body.length > 0 ? `${header}\n${body}` : header) : (body || 'Completed.');
        const totalBytes = Buffer.byteLength(combined, 'utf8');
        let outputId: number | undefined;
        let finalSummary = combined;

        if (totalBytes > COMPLETION_EXCERPT_BYTES) {
          const saved = scopeParams.toolOutputStore.save(task.toolName, combined);
          outputId = saved.id;
          task.outputId = outputId;
          finalSummary = truncateUtf8HeadTail(combined, COMPLETION_EXCERPT_BYTES);
        }

        scopeLog.withFields({
          taskId: task.id,
          tool: task.toolName,
          status: task.status,
          elapsedMs: (task.finishedAtMs ?? Date.now()) - task.startedAtMs,
          bytes: totalBytes,
          ...(outputId !== undefined ? { outputId } : {}),
        }).log('Task completed');

        try {
          scopeParams.onCompleted({
            taskId: task.id,
            taskType: task.toolName,
            ...(task.intention ? { intention: task.intention } : {}),
            finalSummary,
            ...(outputId !== undefined ? { outputId } : {}),
          });
        } catch (err) {
          scopeLog.withError(err).withFields({ taskId: task.id, tool: task.toolName })
            .error('Background task completion callback threw');
        }
      };

      const execPromise = Promise.resolve()
        .then(() => params.run({ signal: abortController.signal, progress }))
        .then(
          output => {
            task.finishedAtMs = Date.now();
            clearTaskTimer(task);
            if (task.status === 'running') task.status = 'completed';
            foregroundResult = { ok: true, output };
            if (task.backgrounded) {
              const outputText = formatToolOutputText(output);
              const buffered = readBufferedOutput(task);
              const text = outputText.trim().length > 0 ? outputText : buffered;
              const header = task.status === 'timed_out' && task.timeoutMs !== undefined
                ? `Timed out after ${Math.round(task.timeoutMs / 1000)}s.`
                : undefined;
              emitBackgroundCompletion(text, header);
            }
            resolveSettled();
          },
          error => {
            task.finishedAtMs = Date.now();
            clearTaskTimer(task);
            if (task.status === 'running') task.status = 'failed';
            foregroundResult = { ok: false, error };
            if (task.backgrounded) {
              const buffered = readBufferedOutput(task);
              const header = task.status === 'timed_out' && task.timeoutMs !== undefined
                ? `Timed out after ${Math.round(task.timeoutMs / 1000)}s.`
                : `Failed: ${error instanceof Error ? error.message : String(error)}`;
              emitBackgroundCompletion(buffered, header);
            }
            resolveSettled();
          },
        );
      void execPromise;

      // Wait up to `waitMs` synchronously in the foreground before promoting to background.
      let foregroundAborted = false;
      if (params.waitMs > 0) {
        let waitTimer: ReturnType<typeof setTimeout> | undefined;
        let resolveWait!: () => void;
        const waitPromise = new Promise<void>(resolve => {
          resolveWait = resolve;
          waitTimer = setTimeout(resolve, params.waitMs);
        });
        const onForegroundAbort = (): void => {
          foregroundAborted = true;
          abortTask(task, 'killed', true, new Error('Foreground tool call aborted'));
          resolveWait();
        };
        params.foregroundSignal?.addEventListener('abort', onForegroundAbort, { once: true });
        try {
          await Promise.race([settledPromise, waitPromise]);
        } finally {
          if (waitTimer) clearTimeout(waitTimer);
          params.foregroundSignal?.removeEventListener('abort', onForegroundAbort);
        }
        if (foregroundAborted) {
          foregroundTasks.delete(task);
          params.foregroundSignal?.throwIfAborted();
        }
      }

      foregroundTasks.delete(task);

      if (foregroundResult !== null) {
        const settled = foregroundResult as { ok: true; output: ToolOutput } | { ok: false; error: unknown };
        if (task.status === 'timed_out' && task.timeoutMs !== undefined) {
          const buffered = readBufferedOutput(task);
          const timeoutNote = `Timed out after ${Math.round(task.timeoutMs / 1000)}s.`;
          const content = buffered.trim().length > 0 ? `${timeoutNote}\n${buffered}` : timeoutNote;
          return { backgrounded: false, output: { content } };
        }
        if (settled.ok) return { backgrounded: false, output: settled.output };
        throw settled.error;
      }

      if (disposed) {
        abortTask(task, 'killed', true, new Error('BackgroundTaskScope disposed'));
        throw new Error('BackgroundTaskScope has been disposed');
      }

      // Foreground wait budget elapsed while still running: promote to background.
      pruneFinishedIfNeeded();
      task.backgrounded = true;
      tasks.set(id, task);
      scopeLog.withFields({
        taskId: task.id,
        tool: task.toolName,
        preview: task.preview,
        ...(task.timeoutMs !== undefined ? { timeoutMs: task.timeoutMs } : {}),
      }).log('Task backgrounded');
      return {
        backgrounded: true,
        taskId: task.id,
        toolName: task.toolName,
        preview: task.preview,
        partialOutput: readBufferedOutput(task),
      };
    };

    const list = (): BackgroundTaskSummary[] =>
      [...tasks.values()].map(toSummary);

    const peekLiveOutput: BackgroundTaskScope['peekLiveOutput'] = (
      taskId,
      offsetChars = 0,
      limitChars = DEFAULT_PEEK_LIMIT_CHARS,
    ) => {
      const task = tasks.get(taskId);
      if (!task) return { error: `Unknown background task #${taskId}` };
      const full = readBufferedOutput(task);
      const start = Math.max(0, Math.floor(offsetChars));
      const limit = Math.max(1, Math.floor(limitChars));
      const slice = full.slice(start, start + limit);
      return {
        output: slice,
        totalChars: full.length,
        truncated: start + slice.length < full.length,
      };
    };

    const kill: BackgroundTaskScope['kill'] = taskId => {
      const task = tasks.get(taskId);
      if (!task) return { error: `Unknown background task #${taskId}` };
      if (task.status !== 'running')
        return { error: `Task #${taskId} is already ${task.status}` };
      abortTask(task, 'killed', true, new Error(`Task #${taskId} killed`));
      scopeLog.withFields({ taskId: task.id, tool: task.toolName, preview: task.preview }).log('Task killed');
      return { ok: true };
    };

    const killAll = (): void => {
      for (const task of [...tasks.values(), ...foregroundTasks]) {
        if (task.finishedAtMs === undefined)
          abortTask(task, 'killed', true, new Error('All background tasks killed'));
      }
    };

    const dispose = async (): Promise<void> => {
      if (disposed) return;
      disposed = true;
      scopes.delete(scope);
      const pending: Promise<void>[] = [];
      for (const task of [...tasks.values(), ...foregroundTasks]) {
        task.suppressed = true;
        if (task.finishedAtMs === undefined) {
          abortTask(task, 'killed', true, new Error('BackgroundTaskScope disposed'));
          pending.push(task.settledPromise);
        }
      }
      if (pending.length > 0) await Promise.allSettled(pending);
      foregroundTasks.clear();
      tasks.clear();
    };

    const scope: BackgroundTaskScope = {
      runOrBackground,
      list,
      peekLiveOutput,
      kill,
      killAll,
      dispose,
    };
    scopes.add(scope);
    return scope;
  };

  const disposeAll = async (): Promise<void> => {
    const active = [...scopes];
    scopes.clear();
    await Promise.allSettled(active.map(s => s.dispose()));
  };

  return {
    createScope,
    disposeAll,
  };
};
