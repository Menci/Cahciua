import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import type { WriteStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Logger } from '@guiiai/logg';
import { Format, initLogger, LogLevel, useLogger } from '@guiiai/logg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createBackgroundCommandManager,
  formatSubagentOwnerKey,
  parseSubagentOwnerKey,
} from './background-task';
import type { BackgroundCommandManager, BackgroundTaskCompletion } from './background-task';

let onNextWriteStream: ((stream: WriteStream) => void) | undefined;
let nextExecaOverride: (() => unknown) | undefined;

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    createWriteStream: (...args: Parameters<typeof actual.createWriteStream>) => {
      const stream = actual.createWriteStream(...args);
      const hook = onNextWriteStream;
      onNextWriteStream = undefined;
      hook?.(stream);
      return stream;
    },
  };
});

vi.mock('execa', async importOriginal => {
  const actual = await importOriginal<typeof import('execa')>();
  return {
    ...actual,
    execa: (...args: [string, readonly string[], Record<string, unknown>]) => {
      const override = nextExecaOverride;
      nextExecaOverride = undefined;
      if (override) return override();
      return actual.execa(args[0], args[1], args[2]);
    },
  };
});

const createSpyLogger = () => {
  const error = vi.fn();
  const log = vi.fn();
  const stub = {
    withContext: () => stub,
    withFields: () => stub,
    withError: () => stub,
    error,
    log,
  };
  return { logger: stub as unknown as Logger, error, log };
};

initLogger(LogLevel.Error, Format.Pretty);
const logger = useLogger('background-task-test');
const SHELL = ['/bin/bash', '-c'];

const waitForCondition = async (predicate: () => boolean, timeoutMs = 5000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Condition not met within ${timeoutMs}ms`);
    await new Promise(resolve => setTimeout(resolve, 15));
  }
};

describe('createBackgroundCommandManager', () => {
  let rootDir: string;
  let outputDir: string;
  let completedEvents: Array<{ ownerKey: string; completion: BackgroundTaskCompletion }>;
  let managers: BackgroundCommandManager[];

  const createManager = (options: {
    retentionCount?: number;
    shell?: string[];
    logger?: Logger;
    onTaskCompleted?: (ownerKey: string, completion: BackgroundTaskCompletion) => void;
  } = {}): BackgroundCommandManager => {
    const manager = createBackgroundCommandManager({
      shell: options.shell ?? SHELL,
      outputDir,
      retentionCount: options.retentionCount ?? 10,
      logger: options.logger ?? logger,
      onTaskCompleted: options.onTaskCompleted ?? ((ownerKey, completion) => {
        completedEvents.push({ ownerKey, completion });
      }),
    });
    managers.push(manager);
    return manager;
  };

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'cahciua-bg-task-test-'));
    outputDir = join(rootDir, 'task-logs');
    completedEvents = [];
    managers = [];
  });

  afterEach(() => {
    onNextWriteStream = undefined;
    nextExecaOverride = undefined;
    for (const manager of managers) manager.shutdown();
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('completes fast commands in foreground without creating log files or emitting events', async () => {
    const manager = createManager();

    const ok = await manager.runCommand('chat-1', {
      command: 'printf "alpha\\n"; printf "beta\\n" >&2',
      waitMs: 3000,
      timeoutMs: 5000,
    });

    expect(ok.status).toBe('completed');
    if (ok.status !== 'completed') return;
    expect(ok.exitCode).toBe(0);
    expect(ok.truncated).toBe(false);
    expect(ok.totalLines).toBe(2);
    expect(ok.totalBytes).toBe(11);
    expect(ok.output).toContain('alpha\n');
    expect(ok.output).toContain('beta\n');
    expect(existsSync(outputDir)).toBe(false);
    expect(completedEvents).toHaveLength(0);
    expect(manager.listTasks('chat-1')).toEqual([]);
    expect(manager.getActiveTasks('chat-1')).toEqual([]);

    const noTrailingNewline = await manager.runCommand('chat-1', {
      command: 'printf "single"',
      waitMs: 3000,
      timeoutMs: 5000,
    });
    expect(noTrailingNewline).toEqual({
      status: 'completed',
      exitCode: 0,
      output: 'single',
      truncated: false,
      totalLines: 1,
      totalBytes: 6,
    });

    const empty = await manager.runCommand('chat-1', {
      command: 'exit 7',
      waitMs: 3000,
      timeoutMs: 5000,
    });
    expect(empty).toEqual({
      status: 'completed',
      exitCode: 7,
      output: '',
      truncated: false,
      totalLines: 0,
      totalBytes: 0,
    });
  });

  it('truncates foreground output at 4096 bytes on clean UTF-8 boundaries', async () => {
    const manager = createManager();
    // 1 byte prefix + 1500 x 4-byte emoji (6001 bytes total): byte 4096 lands mid-emoji.
    const result = await manager.runCommand('chat-1', {
      command: 'node -e "process.stdout.write(\'x\' + \'😀\'.repeat(1500))"',
      waitMs: 5000,
      timeoutMs: 10_000,
    });

    expect(result.status).toBe('completed');
    if (result.status !== 'completed') return;
    expect(result.exitCode).toBe(0);
    expect(result.truncated).toBe(true);
    expect(result.totalBytes).toBe(6001);
    expect(result.totalLines).toBe(1);
    expect(Buffer.byteLength(result.output, 'utf-8')).toBeLessThanOrEqual(4096);
    expect(result.output).not.toContain('\uFFFD');
    expect(result.output).toBe(`x${'😀'.repeat(1023)}`);
  });

  it('reports spawn failure and foreground timeout without creating background tasks', async () => {
    const badShellManager = createManager({ shell: ['/nonexistent-shell-binary-for-test', '-c'] });

    const failed = await badShellManager.runCommand('chat-1', {
      command: 'echo hi',
      waitMs: 3000,
      timeoutMs: 5000,
    });
    expect(failed.status).toBe('completed');
    if (failed.status !== 'completed') return;
    expect(failed.exitCode).toBe('failed');
    expect(existsSync(outputDir)).toBe(false);

    const manager = createManager();
    const timedOut = await manager.runCommand('chat-1', {
      command: 'sleep 10',
      waitMs: 5000,
      timeoutMs: 150,
    });
    expect(timedOut.status).toBe('completed');
    if (timedOut.status !== 'completed') return;
    expect(timedOut.exitCode).toBe('timeout');
    expect(completedEvents).toHaveLength(0);
    expect(existsSync(outputDir)).toBe(false);
  });

  it('auto-backgrounds slow commands, streams directly to log file, and supports reading before and after completion', async () => {
    const manager = createManager();
    const releaseFile = join(rootDir, 'release');

    const res = await manager.runCommand('chat-1', {
      command: `printf "line1\\nline2\\n"; while [ ! -f "${releaseFile}" ]; do sleep 0.02; done; printf "line3\\nline4\\n"`,
      waitMs: 250,
      timeoutMs: 10_000,
      intention: 'multi-stage output',
    });

    expect(res.status).toBe('running');
    if (res.status !== 'running') return;
    expect(res.taskId).toBe(1);
    expect(res.output).toBe('line1\nline2\n');
    expect(res.truncated).toBe(false);
    expect(res.totalLines).toBe(2);
    expect(res.totalBytes).toBe(12);

    const logPath = join(outputDir, '1.log');
    expect(existsSync(logPath)).toBe(true);

    const liveRead = await manager.readTaskOutput('chat-1', 1);
    expect(liveRead).toEqual({
      status: 'running',
      content: 'line1\nline2',
      totalLines: 2,
      truncated: false,
    });

    await manager.runCommand('chat-1', {
      command: `touch "${releaseFile}"`,
      waitMs: 3000,
      timeoutMs: 5000,
    });

    await waitForCondition(() => completedEvents.length === 1);
    const { ownerKey, completion } = completedEvents[0]!;
    expect(ownerKey).toBe('chat-1');
    expect(completion.ownerKey).toBe('chat-1');
    expect(completion.payload.type).toBe('task_completed');
    expect(completion.payload.taskId).toBe(1);
    expect(completion.payload.taskType).toBe('shell_execute');
    expect(completion.payload.intention).toBe('multi-stage output');
    expect(completion.payload.hasFullOutput).toBe(true);
    expect(completion.payload.finalSummary).toContain('line1\nline2\nline3\nline4');

    expect(readFileSync(logPath, 'utf-8')).toBe('line1\nline2\nline3\nline4\n');

    const paged = await manager.readTaskOutput('chat-1', 1, 1, 2);
    expect(paged).toEqual({
      status: 'completed',
      content: 'line2\nline3',
      totalLines: 4,
      truncated: true,
    });

    const tail = await manager.readTaskOutput('chat-1', 1, 2, 10);
    expect(tail).toEqual({
      status: 'completed',
      content: 'line3\nline4',
      totalLines: 4,
      truncated: false,
    });
  });

  it('backgrounds immediately when waitMs is 0 and formats truncated head/tail summary for large outputs', async () => {
    const manager = createManager();

    const started = await manager.runCommand('chat-1', {
      command: 'node -e "process.stdout.write(\'HEAD-\' + \'a\'.repeat(2000) + \'-TAIL\\n\')"',
      waitMs: 0,
      timeoutMs: 10_000,
    });

    expect(started.status).toBe('running');
    if (started.status !== 'running') return;
    expect(started.taskId).toBe(1);

    await waitForCondition(() => completedEvents.length === 1);
    const payload = completedEvents[0]!.completion.payload;
    expect(payload.taskId).toBe(1);
    expect(payload.intention).toBeUndefined();
    expect(payload.hasFullOutput).toBe(true);
    expect(payload.finalSummary).toContain('HEAD-');
    expect(Buffer.byteLength(payload.finalSummary, 'utf-8')).toBeLessThan(2011);
    expect(payload.finalSummary).toContain('-TAIL');
  });

  it('spills high-volume output during waitMs without leaking files on fast exit or losing bytes on promotion', async () => {
    const manager = createManager();

    // 300 KB exceeds the 256 KB foreground spill threshold.
    const fastHuge = await manager.runCommand('chat-1', {
      command: 'node -e "process.stdout.write(\'A\'.repeat(300 * 1024))"',
      waitMs: 5000,
      timeoutMs: 10_000,
    });
    expect(fastHuge.status).toBe('completed');
    if (fastHuge.status !== 'completed') return;
    expect(fastHuge.truncated).toBe(true);
    expect(fastHuge.totalBytes).toBe(300 * 1024);
    expect(existsSync(outputDir) ? readdirSync(outputDir) : []).toEqual([]);

    const releaseFile = join(rootDir, 'release-spill');
    const slowHuge = await manager.runCommand('chat-1', {
      command: `node -e "process.stdout.write('B'.repeat(300 * 1024) + '\\n')" && while [ ! -f "${releaseFile}" ]; do sleep 0.02; done && echo END`,
      waitMs: 300,
      timeoutMs: 10_000,
    });
    expect(slowHuge.status).toBe('running');
    if (slowHuge.status !== 'running') return;
    expect(slowHuge.taskId).toBe(1);

    await manager.runCommand('chat-1', {
      command: `touch "${releaseFile}"`,
      waitMs: 3000,
      timeoutMs: 5000,
    });
    await waitForCondition(() => completedEvents.length === 1);

    const logContents = readFileSync(join(outputDir, '1.log'), 'utf-8');
    expect(logContents).toBe(`${'B'.repeat(300 * 1024)}\nEND\n`);
    expect(readdirSync(outputDir)).toEqual(['1.log']);
  });

  it('kills running tasks, emits killed completion, and enforces chat isolation', async () => {
    const manager = createManager();

    const res = await manager.runCommand('chat-a', {
      command: 'echo started; sleep 30',
      waitMs: 150,
      timeoutMs: 30_000,
      intention: 'long sleep',
    });
    expect(res.status).toBe('running');
    if (res.status !== 'running') return;

    expect(manager.killTask('chat-b', res.taskId)).toEqual({
      error: `No task with id ${res.taskId}`,
    });
    expect(await manager.readTaskOutput('chat-b', res.taskId)).toEqual({
      error: expect.any(String),
    });
    expect(manager.getActiveTasks('chat-b')).toEqual([]);

    expect(manager.killTask('chat-a', res.taskId)).toEqual({ ok: true });

    await waitForCondition(() => completedEvents.length === 1);
    const payload = completedEvents[0]!.completion.payload;
    expect(payload.taskId).toBe(res.taskId);

    const summary = manager.listTasks('chat-a')[0]!;
    expect(summary.status).toBe('completed');
    expect(summary.exitCode).toBe('signal:SIGTERM');
    expect(manager.killTask('chat-a', res.taskId)).toEqual({
      error: `Task ${res.taskId} is already completed`,
    });
  });

  it('terminates background tasks when timeoutMs expires', async () => {
    const manager = createManager();

    const res = await manager.runCommand('chat-1', {
      command: 'sleep 30',
      waitMs: 0,
      timeoutMs: 200,
    });
    expect(res.status).toBe('running');
    if (res.status !== 'running') return;

    await waitForCondition(() => completedEvents.length === 1);
    const payload = completedEvents[0]!.completion.payload;
    expect(payload.taskId).toBe(res.taskId);
    expect(payload.hasFullOutput).toBe(false);

    const [item] = manager.listTasks('chat-1');
    expect(item?.status).toBe('completed');
    expect(item?.exitCode).toBe('timeout');
  });

  it('tracks running and completed tasks accurately via listTasks and getActiveTasks', async () => {
    const manager = createManager();
    const releaseFile = join(rootDir, 'release-list');

    const t1 = await manager.runCommand('chat-1', {
      command: 'printf "one\\ntwo\\n"',
      waitMs: 0,
      timeoutMs: 5000,
      intention: 'quick bg',
    });
    expect(t1.status).toBe('running');
    await waitForCondition(() => completedEvents.length === 1);

    const t2 = await manager.runCommand('chat-1', {
      command: `printf "running-line\\n"; while [ ! -f "${releaseFile}" ]; do sleep 0.02; done`,
      waitMs: 200,
      timeoutMs: 10_000,
      intention: 'still active',
    });
    expect(t2.status).toBe('running');

    const active = manager.getActiveTasks('chat-1');
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({
      id: 2,
      intention: 'still active',
      lines: 1,
      bytes: 13,
      timeoutMs: 10_000,
    });

    const listed = manager.listTasks('chat-1');
    expect(listed.map(item => [item.id, item.status, item.lines, item.bytes, item.exitCode])).toEqual([
      [1, 'completed', 2, 8, 0],
      [2, 'running', 1, 13, undefined],
    ]);
    expect(listed[0]?.completedMs).toBeTypeOf('number');
    expect(listed[1]?.completedMs).toBeUndefined();

    await manager.runCommand('chat-1', {
      command: `touch "${releaseFile}"`,
      waitMs: 3000,
      timeoutMs: 5000,
    });
    await waitForCondition(() => completedEvents.length === 2);
    expect(manager.getActiveTasks('chat-1')).toEqual([]);
  });

  it('evicts oldest completed task logs per chat when retentionCount is exceeded', async () => {
    const manager = createManager({ retentionCount: 2 });

    for (let i = 1; i <= 3; i++) {
      await manager.runCommand('chat-1', {
        command: `echo task-${i}`,
        waitMs: 0,
        timeoutMs: 5000,
      });
      await waitForCondition(() => completedEvents.length === i);
    }

    await manager.runCommand('chat-2', {
      command: 'echo other-chat',
      waitMs: 0,
      timeoutMs: 5000,
    });
    await waitForCondition(() => completedEvents.length === 4);

    expect(manager.listTasks('chat-1').map(t => t.id)).toEqual([2, 3]);
    expect(manager.listTasks('chat-2').map(t => t.id)).toEqual([4]);
    expect(existsSync(join(outputDir, '1.log'))).toBe(false);
    expect(existsSync(join(outputDir, '2.log'))).toBe(true);
    expect(existsSync(join(outputDir, '3.log'))).toBe(true);
    expect(existsSync(join(outputDir, '4.log'))).toBe(true);
    expect(await manager.readTaskOutput('chat-1', 1)).toEqual({ error: expect.any(String) });
  });

  it('shuts down active processes cleanly without emitting spurious completion events', async () => {
    const manager = createManager();

    const bg = await manager.runCommand('chat-1', {
      command: 'sleep 30',
      waitMs: 0,
      timeoutMs: 30_000,
    });
    expect(bg.status).toBe('running');

    const fgPromise = manager.runCommand('chat-1', {
      command: 'sleep 30',
      waitMs: 5000,
      timeoutMs: 30_000,
    });

    await new Promise(resolve => setTimeout(resolve, 80));
    manager.shutdown();

    const fgResult = await fgPromise;
    expect(fgResult.status).toBe('completed');

    await new Promise(resolve => setTimeout(resolve, 150));
    expect(completedEvents).toHaveLength(0);
    expect(manager.listTasks('chat-1')).toEqual([]);
    expect(manager.getActiveTasks('chat-1')).toEqual([]);

    await expect(manager.runCommand('chat-1', {
      command: 'echo nope',
      waitMs: 1000,
      timeoutMs: 5000,
    })).rejects.toThrow('shut down');
  });

  it('completes tasks and logs once when the log write stream errors on end', async () => {
    const spy = createSpyLogger();
    const manager = createManager({ logger: spy.logger });

    onNextWriteStream = stream => {
      stream.end = (() => {
        stream.destroy(new Error('disk full'));
        return stream;
      }) as typeof stream.end;
    };

    const promoted = await manager.runCommand('chat-1', {
      command: 'echo hello',
      waitMs: 0,
      timeoutMs: 5000,
    });
    expect(promoted.status).toBe('running');

    await waitForCondition(() => completedEvents.length === 1);
    expect(manager.getActiveTasks('chat-1')).toEqual([]);
    expect(manager.listTasks('chat-1')[0]?.status).toBe('completed');
    expect(spy.error).toHaveBeenCalledTimes(1);
    expect(spy.error).toHaveBeenCalledWith('Task log stream error');

    spy.error.mockClear();
    onNextWriteStream = stream => {
      stream.end = (() => {
        stream.destroy(new Error('spill disk full'));
        return stream;
      }) as typeof stream.end;
    };

    const spilled = await manager.runCommand('chat-1', {
      command: 'node -e "process.stdout.write(\'A\'.repeat(300 * 1024))"',
      waitMs: 5000,
      timeoutMs: 10_000,
    });
    expect(spilled.status).toBe('completed');
    expect(spy.error).toHaveBeenCalledTimes(1);
    expect(spy.error).toHaveBeenCalledWith('Task log stream error');
  });

  it('rejects runCommand cleanly on foreground finalize error and logs detached post-promotion errors', async () => {
    const fgSpy = createSpyLogger();
    const fgManager = createManager({ logger: fgSpy.logger });

    nextExecaOverride = () => {
      const failing = Promise.reject(new Error('unexpected execa failure'));
      return Object.assign(failing, {
        all: new EventEmitter(),
        kill: vi.fn(),
      });
    };

    await expect(fgManager.runCommand('chat-1', {
      command: 'echo boom',
      waitMs: 5000,
      timeoutMs: 10_000,
    })).rejects.toThrow('unexpected execa failure');
    expect(fgSpy.error).not.toHaveBeenCalled();

    const bgSpy = createSpyLogger();
    const bgManager = createManager({
      logger: bgSpy.logger,
      onTaskCompleted: () => { throw new Error('callback boom'); },
    });

    const bg = await bgManager.runCommand('chat-1', {
      command: 'echo ok',
      waitMs: 0,
      timeoutMs: 5000,
    });
    expect(bg.status).toBe('running');

    await waitForCondition(() => bgSpy.error.mock.calls.length === 1);
    expect(bgSpy.error).toHaveBeenCalledWith('Failed to finalize command');
  });

  it('isolates subagent owner keys from primary and reaps only the target owner without emitting spurious completions', async () => {
    expect(parseSubagentOwnerKey('-1001')).toBeNull();
    expect(parseSubagentOwnerKey(formatSubagentOwnerKey('-1001', 'sa-2'))).toEqual({
      chatId: '-1001',
      subagentId: 'sa-2',
    });

    const manager = createManager();
    const primaryKey = '-1001';
    const subKey = formatSubagentOwnerKey('-1001', 'sa-1');

    const primaryBg = await manager.runCommand(primaryKey, {
      command: 'echo primary-bg; sleep 30',
      waitMs: 0,
      timeoutMs: 30_000,
    });
    const subDone = await manager.runCommand(subKey, {
      command: 'echo sub-done',
      waitMs: 0,
      timeoutMs: 5_000,
    });
    expect(primaryBg.status).toBe('running');
    expect(subDone.status).toBe('running');
    if (primaryBg.status !== 'running' || subDone.status !== 'running') return;

    await waitForCondition(() => completedEvents.length === 1);
    expect(completedEvents[0]!.ownerKey).toBe(subKey);

    const subRunning = await manager.runCommand(subKey, {
      command: 'echo sub-running; sleep 30',
      waitMs: 0,
      timeoutMs: 30_000,
    });
    expect(subRunning.status).toBe('running');
    if (subRunning.status !== 'running') return;

    expect(manager.getActiveTasks(primaryKey).map(t => t.id)).toEqual([primaryBg.taskId]);
    expect(manager.listTasks(primaryKey).map(t => t.id)).toEqual([primaryBg.taskId]);
    expect(manager.getActiveTasks(subKey).map(t => t.id)).toEqual([subRunning.taskId]);
    expect(manager.listTasks(subKey).map(t => t.id)).toEqual([subDone.taskId, subRunning.taskId]);
    expect(manager.killTask(primaryKey, subRunning.taskId)).toEqual({ error: `No task with id ${subRunning.taskId}` });

    manager.reapOwner(subKey);
    expect(manager.listTasks(subKey)).toEqual([]);
    expect(manager.getActiveTasks(subKey)).toEqual([]);
    expect(manager.getActiveTasks(primaryKey).map(t => t.id)).toEqual([primaryBg.taskId]);

    await waitForCondition(() => !existsSync(join(outputDir, `${subRunning.taskId}.log`)));
    expect(existsSync(join(outputDir, `${subDone.taskId}.log`))).toBe(false);
    expect(completedEvents).toHaveLength(1);

    expect(manager.killTask(primaryKey, primaryBg.taskId)).toEqual({ ok: true });
    await waitForCondition(() => completedEvents.length === 2);
    expect(completedEvents[1]!.ownerKey).toBe(primaryKey);
  });
});
