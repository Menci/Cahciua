import {
  createReadStream,
  createWriteStream,
  mkdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import type { WriteStream } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

import type { TaskCompletedPayload } from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';
import { execa } from 'execa';

const FOREGROUND_OUTPUT_MAX_BYTES = 4096;
const FOREGROUND_SPILL_THRESHOLD_BYTES = 256 * 1024;
const SUMMARY_HEAD_MAX_BYTES = 512;
const SUMMARY_TAIL_MAX_BYTES = 512;
const SIGKILL_GRACE_MS = 5000;
const DEFAULT_READ_LIMIT = 200;
const TASK_TYPE_SHELL = 'shell_execute';
const SUBAGENT_OWNER_MARKER = ':subagent:';

export const formatSubagentOwnerKey = (chatId: string, subagentId: string): string =>
  `${chatId}${SUBAGENT_OWNER_MARKER}${subagentId}`;

export const parseSubagentOwnerKey = (
  ownerKey: string,
): { chatId: string; subagentId: string } | null => {
  const idx = ownerKey.lastIndexOf(SUBAGENT_OWNER_MARKER);
  if (idx <= 0) return null;
  const subagentId = ownerKey.slice(idx + SUBAGENT_OWNER_MARKER.length);
  if (subagentId.length === 0) return null;
  return { chatId: ownerKey.slice(0, idx), subagentId };
};

export interface BackgroundTaskCompletion {
  ownerKey: string;
  receivedAtMs: number;
  timestampSec: number;
  utcOffsetMin: number;
  payload: TaskCompletedPayload;
}

export interface ActiveTaskInfo {
  id: number;
  command: string;
  intention?: string;
  startedMs: number;
  timeoutMs: number;
  lines: number;
  bytes: number;
}

export interface TaskSummaryItem {
  id: number;
  status: 'running' | 'completed';
  command: string;
  intention?: string;
  startedMs: number;
  completedMs?: number;
  timeoutMs: number;
  lines: number;
  bytes: number;
  exitCode?: number | string;
}

export interface RunCommandParams {
  command: string;
  waitMs: number;
  timeoutMs: number;
  intention?: string;
}

export type RunCommandResult =
  | {
    status: 'completed';
    exitCode: number | string;
    output: string;
    truncated: boolean;
    totalLines: number;
    totalBytes: number;
  }
  | {
    status: 'running';
    taskId: number;
    output: string;
    truncated: boolean;
    totalLines: number;
    totalBytes: number;
  };

export type ReadTaskOutputResult =
  | { status: 'running' | 'completed'; content: string; totalLines: number; truncated: boolean }
  | { error: string };

export type KillTaskResult = { ok: true } | { error: string };

interface BackgroundCommandManagerDeps {
  shell: string[];
  onTaskCompleted: (ownerKey: string, completion: BackgroundTaskCompletion) => void;
  outputDir: string;
  retentionCount: number;
  logger: Logger;
}

type KillReason = 'timeout' | 'tool_call';

interface TaskRecordBase {
  id: number;
  ownerKey: string;
  command: string;
  intention?: string;
  startedMs: number;
  timeoutMs: number;
  logPath: string;
}

interface RunningTaskRecord extends TaskRecordBase {
  status: 'running';
  logStream: WriteStream;
  kill: (reason: KillReason) => void;
  getLines: () => number;
  getBytes: () => number;
}

interface CompletedTaskRecord extends TaskRecordBase {
  status: 'completed';
  completedMs: number;
  exitCode: number | string;
  lines: number;
  bytes: number;
}

type TaskRecord = RunningTaskRecord | CompletedTaskRecord;

interface RunningProcessEntry {
  ownerKey: string;
  stop: (reap: boolean) => void;
}

const captureUtcOffset = (): number => -new Date().getTimezoneOffset();

const countNewlines = (buf: Buffer): number => {
  let count = 0;
  for (const byte of buf) if (byte === 0x0A) count++;
  return count;
};

const buildOutputExcerpt = (head: Buffer, tail: Buffer, totalBytes: number): string => {
  if (totalBytes === 0) return '';
  const overlap = head.length + tail.length - totalBytes;
  if (overlap >= 0) return Buffer.concat([head, tail.subarray(overlap)]).toString('utf-8').trimEnd();
  const headText = head.toString('utf-8').replace(/\uFFFD+$/, '').trimEnd();
  const tailText = tail.toString('utf-8').replace(/^\uFFFD+/, '').trimStart();
  const gap = Math.max(0, totalBytes - Buffer.byteLength(headText, 'utf-8') - Buffer.byteLength(tailText, 'utf-8'));
  return `${headText}\n\n[... ${gap} bytes truncated ...]\n\n${tailText}`;
};

// Write buffered chunks synchronously before opening the append stream so
// immediate readers never hit an async open/write race on promotion.
const openLogStream = (filePath: string, chunks: Buffer[], onError: (err: Error) => void): WriteStream => {
  writeFileSync(filePath, chunks.length > 0 ? Buffer.concat(chunks) : Buffer.alloc(0));
  const stream = createWriteStream(filePath, { flags: 'a', autoClose: true });
  stream.on('error', onError);
  return stream;
};

const flushWriteStream = (stream: WriteStream): Promise<void> => new Promise(resolve => {
  if (stream.writableFinished || stream.destroyed) { resolve(); return; }
  const done = () => {
    stream.off('finish', done).off('close', done).off('error', done);
    resolve();
  };
  stream.once('finish', done).once('close', done).once('error', done);
  if (!stream.writableEnded) stream.write(Buffer.alloc(0), done);
});

const endWriteStream = (stream: WriteStream): Promise<void> => new Promise(resolve => {
  if (stream.writableFinished || stream.destroyed) { resolve(); return; }
  const done = () => {
    stream.off('finish', done).off('close', done).off('error', done);
    resolve();
  };
  stream.once('finish', done).once('close', done).once('error', done);
  if (!stream.writableEnded) stream.end();
});

const unlinkIgnoringEnoent = (filePath: string, log: Logger): void => {
  try {
    unlinkSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.withError(error).withFields({ filePath }).error('Failed to remove task log file');
    }
  }
};

const classifyOutcome = (
  result: { exitCode?: number; signal?: string; originalMessage?: string; shortMessage?: string },
  killReason: KillReason | null,
): { exitCode: number | string; reason: string } => {
  if (killReason === 'timeout') return { exitCode: 'timeout', reason: 'Timed out' };
  if (killReason === 'tool_call') {
    return {
      exitCode: result.signal !== undefined ? `signal:${result.signal}` : result.exitCode ?? 'killed',
      reason: 'Killed by user',
    };
  }
  if (result.exitCode !== undefined) return { exitCode: result.exitCode, reason: `Exited with code ${result.exitCode}` };
  if (result.signal !== undefined) return { exitCode: `signal:${result.signal}`, reason: `Killed by signal ${result.signal}` };
  return { exitCode: 'failed', reason: `Process error: ${result.originalMessage ?? result.shortMessage ?? 'unknown error'}` };
};

const createOutputTracker = () => {
  let totalBytes = 0;
  let newlineCount = 0;
  let lastByte = 0;
  let fgChunks: Buffer[] = [];
  let fgBytes = 0;
  let fgReleased = false;
  let headBuf: Buffer = Buffer.alloc(0);
  let tailBuf: Buffer = Buffer.alloc(0);

  const push = (chunk: Buffer): void => {
    totalBytes += chunk.length;
    newlineCount += countNewlines(chunk);
    lastByte = chunk[chunk.length - 1]!;

    if (!fgReleased && fgBytes < FOREGROUND_OUTPUT_MAX_BYTES) {
      const take = Math.min(chunk.length, FOREGROUND_OUTPUT_MAX_BYTES - fgBytes);
      fgChunks.push(Buffer.from(chunk.subarray(0, take)));
      fgBytes += take;
    }
    if (headBuf.length < SUMMARY_HEAD_MAX_BYTES) {
      const take = Math.min(chunk.length, SUMMARY_HEAD_MAX_BYTES - headBuf.length);
      headBuf = Buffer.concat([headBuf, chunk.subarray(0, take)]);
    }
    if (chunk.length >= SUMMARY_TAIL_MAX_BYTES) {
      tailBuf = Buffer.from(chunk.subarray(chunk.length - SUMMARY_TAIL_MAX_BYTES));
    } else if (tailBuf.length + chunk.length <= SUMMARY_TAIL_MAX_BYTES) {
      tailBuf = Buffer.concat([tailBuf, chunk]);
    } else {
      tailBuf = Buffer.concat([tailBuf.subarray(tailBuf.length - (SUMMARY_TAIL_MAX_BYTES - chunk.length)), chunk]);
    }
  };

  return {
    push,
    lines: (): number => (totalBytes === 0 ? 0 : newlineCount + (lastByte === 0x0A ? 0 : 1)),
    bytes: (): number => totalBytes,
    foregroundOutput: (trimEndForStreaming: boolean): { output: string; truncated: boolean } => {
      const truncated = totalBytes > FOREGROUND_OUTPUT_MAX_BYTES;
      const text = Buffer.concat(fgChunks).toString('utf-8');
      return { output: truncated || trimEndForStreaming ? text.replace(/\uFFFD+$/, '') : text, truncated };
    },
    releaseForegroundBuffer: (): void => {
      fgReleased = true;
      fgChunks = [];
      fgBytes = 0;
    },
    summaryExcerpt: (): string => buildOutputExcerpt(headBuf, tailBuf, totalBytes),
  };
};

export const createBackgroundCommandManager = (deps: BackgroundCommandManagerDeps) => {
  const [shellBin, ...shellArgs] = deps.shell;
  if (!shellBin) throw new Error('shell must contain at least one element');

  const log = deps.logger.withContext('bg-task');
  const tasks = new Map<number, TaskRecord>();
  const runningEntries = new Set<RunningProcessEntry>();
  let nextTaskId = 0;
  let spillSeq = 0;
  let isShutDown = false;

  const evictCompletedTasks = (ownerKey: string): void => {
    if (deps.retentionCount <= 0) return;
    const completed = [...tasks.values()]
      .filter((task): task is CompletedTaskRecord => task.ownerKey === ownerKey && task.status === 'completed')
      .sort((a, b) => a.completedMs - b.completedMs || a.id - b.id);
    const overflow = completed.length - deps.retentionCount;
    for (const task of completed.slice(0, Math.max(0, overflow))) {
      tasks.delete(task.id);
      unlinkIgnoringEnoent(task.logPath, log);
    }
  };

  const runCommand = async (ownerKey: string, params: RunCommandParams): Promise<RunCommandResult> => {
    if (isShutDown) throw new Error('BackgroundCommandManager has been shut down');

    const startedMs = Date.now();
    const tracker = createOutputTracker();
    const pendingChunks: Buffer[] = [];
    let pendingBytes = 0;
    let logStream: WriteStream | undefined;
    let spillPath: string | undefined;
    let promotedTask: RunningTaskRecord | null = null;
    let killReason: KillReason | null = null;
    let settled = false;
    let reaped = false;
    let waitTimer: ReturnType<typeof setTimeout> | undefined;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let onForegroundSettle: ((result: RunCommandResult) => void) | undefined;
    let onForegroundReject: ((error: unknown) => void) | undefined;

    // `killDescendants` isolates the child in its own process group so signals
    // terminate shell-spawned children instead of leaving stdio pipes open.
    // `forceKillAfterDelay: false` disables execa's ref'd fallback timer so we
    // manage the unref'd SIGKILL grace timer directly.
    const subprocess = execa(shellBin, [...shellArgs, params.command], {
      stdin: 'ignore',
      all: true,
      reject: false,
      buffer: false,
      cleanup: true,
      killDescendants: true,
      forceKillAfterDelay: false,
    });

    const terminateProcess = (reason: KillReason): void => {
      if (settled) return;
      killReason ??= reason;
      subprocess.kill('SIGTERM');
      if (!graceTimer) {
        graceTimer = setTimeout(() => { subprocess.kill('SIGKILL'); }, SIGKILL_GRACE_MS);
        graceTimer.unref();
      }
    };

    const timeoutTimer = setTimeout(() => {
      if (settled) return;
      log.withFields({ ownerKey, taskId: promotedTask?.id }).log('Command timed out, terminating');
      terminateProcess('timeout');
    }, params.timeoutMs);

    const onStreamError = (err: Error): void => {
      log.withError(err).withFields({ ownerKey, taskId: promotedTask?.id }).error('Task log stream error');
    };

    const forceStop = (markReaped: boolean): void => {
      if (markReaped) reaped = true;
      if (waitTimer) clearTimeout(waitTimer);
      clearTimeout(timeoutTimer);
      if (graceTimer) clearTimeout(graceTimer);
      subprocess.kill('SIGKILL');
      if (logStream && !logStream.destroyed) logStream.end();
      if (spillPath) { unlinkIgnoringEnoent(spillPath, log); spillPath = undefined; }
    };
    const runningEntry: RunningProcessEntry = { ownerKey, stop: forceStop };
    runningEntries.add(runningEntry);

    subprocess.all.on('data', (rawChunk: Buffer | string) => {
      const chunk = typeof rawChunk === 'string' ? Buffer.from(rawChunk) : rawChunk;
      tracker.push(chunk);

      if (logStream) {
        if (!logStream.writableEnded && !logStream.destroyed) logStream.write(chunk);
        return;
      }
      if (isShutDown || reaped) return;

      pendingChunks.push(chunk);
      pendingBytes += chunk.length;
      if (pendingBytes > FOREGROUND_SPILL_THRESHOLD_BYTES) {
        mkdirSync(deps.outputDir, { recursive: true });
        spillPath = join(deps.outputDir, `.pending-${++spillSeq}.log`);
        logStream = openLogStream(spillPath, pendingChunks, onStreamError);
        pendingChunks.length = 0;
        pendingBytes = 0;
      }
    });

    const promoteToBackground = (): RunCommandResult => {
      const id = ++nextTaskId;
      const logPath = join(deps.outputDir, `${id}.log`);
      if (logStream && spillPath) {
        renameSync(spillPath, logPath);
        spillPath = undefined;
      } else {
        mkdirSync(deps.outputDir, { recursive: true });
        logStream = openLogStream(logPath, pendingChunks, onStreamError);
        pendingChunks.length = 0;
        pendingBytes = 0;
      }

      const { output, truncated } = tracker.foregroundOutput(true);
      const totalLines = tracker.lines();
      const totalBytes = tracker.bytes();
      tracker.releaseForegroundBuffer();

      promotedTask = {
        id,
        ownerKey,
        command: params.command,
        ...(params.intention !== undefined ? { intention: params.intention } : {}),
        startedMs,
        timeoutMs: params.timeoutMs,
        status: 'running',
        logPath,
        getLines: tracker.lines,
        getBytes: tracker.bytes,
        logStream,
        kill: terminateProcess,
      };
      tasks.set(id, promotedTask);
      log.withFields({ id, ownerKey, timeoutMs: params.timeoutMs }).log('Command promoted to background task');

      return { status: 'running', taskId: id, output, truncated, totalLines, totalBytes };
    };

    const finalize = async (): Promise<void> => {
      let result: Awaited<typeof subprocess>;
      try {
        result = await subprocess;
      } finally {
        settled = true;
        clearTimeout(timeoutTimer);
        if (graceTimer) clearTimeout(graceTimer);
        runningEntries.delete(runningEntry);
      }

      const outcome = classifyOutcome(result, killReason);
      const totalLines = tracker.lines();
      const totalBytes = tracker.bytes();

      if (!promotedTask) {
        if (logStream) {
          await endWriteStream(logStream);
          logStream = undefined;
        }
        if (spillPath) { unlinkIgnoringEnoent(spillPath, log); spillPath = undefined; }
        const { output, truncated } = tracker.foregroundOutput(false);
        onForegroundSettle?.({ status: 'completed', exitCode: outcome.exitCode, output, truncated, totalLines, totalBytes });
        return;
      }

      if (logStream) {
        await endWriteStream(logStream);
        logStream = undefined;
      }
      if (reaped) {
        unlinkIgnoringEnoent(promotedTask.logPath, log);
        return;
      }
      if (isShutDown) return;

      const meta = `${outcome.reason}. ${totalLines} lines, ${totalBytes} bytes output.`;
      const excerpt = tracker.summaryExcerpt();
      const finalSummary = excerpt ? `${meta}\n\n${excerpt}` : meta;
      const completedMs = Date.now();

      const completedTask: CompletedTaskRecord = {
        id: promotedTask.id,
        ownerKey: promotedTask.ownerKey,
        command: promotedTask.command,
        ...(promotedTask.intention !== undefined ? { intention: promotedTask.intention } : {}),
        startedMs: promotedTask.startedMs,
        timeoutMs: promotedTask.timeoutMs,
        logPath: promotedTask.logPath,
        status: 'completed',
        completedMs,
        exitCode: outcome.exitCode,
        lines: totalLines,
        bytes: totalBytes,
      };
      tasks.set(promotedTask.id, completedTask);

      evictCompletedTasks(ownerKey);

      const completion: BackgroundTaskCompletion = {
        ownerKey,
        receivedAtMs: completedMs,
        timestampSec: Math.floor(completedMs / 1000),
        utcOffsetMin: captureUtcOffset(),
        payload: {
          type: 'task_completed',
          taskId: promotedTask.id,
          taskType: TASK_TYPE_SHELL,
          ...(promotedTask.intention ? { intention: promotedTask.intention } : {}),
          finalSummary,
          hasFullOutput: totalBytes > 0,
        },
      };

      log.withFields({ id: promotedTask.id, ownerKey, exitCode: outcome.exitCode }).log('Background task completed');
      deps.onTaskCompleted(ownerKey, completion);
    };

    void finalize().catch(error => {
      if (!promotedTask && onForegroundReject) {
        onForegroundReject(error);
        return;
      }
      log.withError(error).withFields({ ownerKey, taskId: promotedTask?.id }).error('Failed to finalize command');
    });

    if (params.waitMs <= 0) {
      try {
        return promoteToBackground();
      } catch (err) {
        forceStop(false);
        runningEntries.delete(runningEntry);
        throw err;
      }
    }

    return await new Promise<RunCommandResult>((resolve, reject) => {
      let resolved = false;
      const finishForeground = (result: RunCommandResult) => {
        if (resolved) return;
        resolved = true;
        onForegroundSettle = undefined;
        onForegroundReject = undefined;
        if (waitTimer) clearTimeout(waitTimer);
        resolve(result);
      };
      const failForeground = (error: unknown) => {
        if (resolved) return;
        resolved = true;
        onForegroundSettle = undefined;
        onForegroundReject = undefined;
        if (waitTimer) clearTimeout(waitTimer);
        reject(error);
      };

      waitTimer = setTimeout(() => {
        if (settled || isShutDown || reaped) return;
        try {
          finishForeground(promoteToBackground());
        } catch (err) {
          forceStop(false);
          runningEntries.delete(runningEntry);
          failForeground(err);
        }
      }, params.waitMs);

      onForegroundSettle = finishForeground;
      onForegroundReject = failForeground;
    });
  };

  const listTasks = (ownerKey: string): TaskSummaryItem[] =>
    [...tasks.values()]
      .filter(task => task.ownerKey === ownerKey)
      .map(task => ({
        id: task.id,
        status: task.status,
        command: task.command,
        ...(task.intention !== undefined ? { intention: task.intention } : {}),
        startedMs: task.startedMs,
        timeoutMs: task.timeoutMs,
        ...(task.status === 'running'
          ? { lines: task.getLines(), bytes: task.getBytes() }
          : { completedMs: task.completedMs, lines: task.lines, bytes: task.bytes, exitCode: task.exitCode }),
      }));

  const getActiveTasks = (ownerKey: string): ActiveTaskInfo[] =>
    [...tasks.values()]
      .filter((task): task is RunningTaskRecord => task.ownerKey === ownerKey && task.status === 'running')
      .map(task => ({
        id: task.id,
        command: task.command,
        ...(task.intention !== undefined ? { intention: task.intention } : {}),
        startedMs: task.startedMs,
        timeoutMs: task.timeoutMs,
        lines: task.getLines(),
        bytes: task.getBytes(),
      }));

  const readTaskOutput = async (
    ownerKey: string,
    taskId: number,
    offset = 0,
    limit = DEFAULT_READ_LIMIT,
  ): Promise<ReadTaskOutputResult> => {
    const task = tasks.get(taskId);
    if (task?.ownerKey !== ownerKey) return { error: `No task with id ${taskId}` };

    if (task.status === 'running') await flushWriteStream(task.logStream);
    const current = tasks.get(taskId);
    if (current?.ownerKey !== ownerKey) return { error: `No task with id ${taskId}` };

    const status = current.status;
    let totalLines = 0;
    const collected: string[] = [];
    const readStream = createReadStream(current.logPath, 'utf-8');
    const rl = createInterface({ input: readStream, crlfDelay: Infinity });
    try {
      for await (const line of rl) {
        if (totalLines >= offset && collected.length < limit) collected.push(line);
        totalLines++;
      }
    } finally {
      rl.close();
      readStream.destroy();
    }

    return { status, content: collected.join('\n'), totalLines, truncated: offset + limit < totalLines };
  };

  const killTask = (ownerKey: string, taskId: number): KillTaskResult => {
    const task = tasks.get(taskId);
    if (task?.ownerKey !== ownerKey) return { error: `No task with id ${taskId}` };
    if (task.status !== 'running') return { error: `Task ${taskId} is already completed` };
    task.kill('tool_call');
    return { ok: true };
  };

  const reapOwner = (ownerKey: string): void => {
    for (const entry of [...runningEntries]) {
      if (entry.ownerKey !== ownerKey) continue;
      entry.stop(true);
      runningEntries.delete(entry);
    }
    for (const [id, task] of [...tasks.entries()]) {
      if (task.ownerKey !== ownerKey) continue;
      tasks.delete(id);
      if (task.status === 'completed') unlinkIgnoringEnoent(task.logPath, log);
    }
  };

  const shutdown = (): void => {
    if (isShutDown) return;
    isShutDown = true;
    for (const entry of [...runningEntries]) entry.stop(false);
    runningEntries.clear();
    tasks.clear();
    log.log('All background tasks shut down');
  };

  return { runCommand, listTasks, getActiveTasks, readTaskOutput, killTask, reapOwner, shutdown };
};

export type BackgroundCommandManager = ReturnType<typeof createBackgroundCommandManager>;
