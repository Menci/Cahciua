import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';

import type { ToolDefinition } from '@cahciua/agent';
import type { RuntimeConfig } from '@cahciua/contracts';
import * as v from 'valibot';

const DEFAULT_BASH_TIMEOUT_SEC = 600;
const MAX_BASH_TIMEOUT_SEC = 3600;
const KILL_GRACE_MS = 2_000;
const MAX_CAPTURE_BYTES = 1_048_576;

const killProcessGroup = (child: ChildProcess, signal: NodeJS.Signals): void => {
  const pid = child.pid;
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try { child.kill(signal); } catch {}
  }
};

const BashSchema = v.object({
  command: v.pipe(v.string(), v.minLength(1), v.description('Shell command to execute.')),
  timeout_sec: v.optional(v.pipe(
    v.number(),
    v.integer(),
    v.minValue(1),
    v.maxValue(MAX_BASH_TIMEOUT_SEC),
    v.description(`Hard process timeout in seconds (default ${DEFAULT_BASH_TIMEOUT_SEC}, max ${MAX_BASH_TIMEOUT_SEC}).`),
  )),
});

export interface BashToolDeps {
  readonly runtime: RuntimeConfig;
}

export const createBashTool = (deps: BashToolDeps): ToolDefinition => ({
  name: 'bash',
  description: 'Run a shell command and return its exit status and combined stdout/stderr output.',
  schema: BashSchema,
  meta: {
    concurrency: 'parallel',
    recordEvent: true,
    truncateOutput: true,
  },
  execute: async (input, ctx) => {
    const { command, timeout_sec } = input as v.InferOutput<typeof BashSchema>;
    ctx.signal?.throwIfAborted();

    const timeoutSec = Math.min(MAX_BASH_TIMEOUT_SEC, timeout_sec ?? DEFAULT_BASH_TIMEOUT_SEC);
    const timeoutSignal = AbortSignal.timeout(timeoutSec * 1_000);
    const combinedSignal = ctx.signal
      ? AbortSignal.any([ctx.signal, timeoutSignal])
      : timeoutSignal;

    const shellBin = deps.runtime.shell[0]!;
    const shellArgs = [...deps.runtime.shell.slice(1), command];
    const child = spawn(shellBin, shellArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });

    const chunks: Buffer[] = [];
    let bufferedBytes = 0;
    let droppedBytes = 0;

    const onData = (chunk: Buffer): void => {
      if (chunk.length === 0) return;
      chunks.push(chunk);
      bufferedBytes += chunk.length;
      while (bufferedBytes > MAX_CAPTURE_BYTES && chunks.length > 1) {
        const dropped = chunks.shift()!;
        bufferedBytes -= dropped.length;
        droppedBytes += dropped.length;
      }
      if (bufferedBytes > MAX_CAPTURE_BYTES && chunks.length === 1) {
        const only = chunks[0]!;
        const excess = only.length - MAX_CAPTURE_BYTES;
        chunks[0] = only.subarray(excess);
        bufferedBytes = MAX_CAPTURE_BYTES;
        droppedBytes += excess;
      }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);

    let killGraceTimer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = (): void => {
      killProcessGroup(child, 'SIGTERM');
      killGraceTimer = setTimeout(() => killProcessGroup(child, 'SIGKILL'), KILL_GRACE_MS);
    };
    combinedSignal.addEventListener('abort', onAbort, { once: true });

    const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>(resolve => {
      let settled = false;
      const finish = (res: { code: number | null; signal: NodeJS.Signals | null; error?: Error }): void => {
        if (settled) return;
        settled = true;
        if (killGraceTimer) clearTimeout(killGraceTimer);
        combinedSignal.removeEventListener('abort', onAbort);
        resolve(res);
      };
      child.once('error', error => finish({ code: null, signal: null, error }));
      child.once('close', (code, signal) => finish({ code, signal }));
    });

    if (outcome.error) throw outcome.error;
    if (ctx.signal?.aborted) ctx.signal.throwIfAborted();

    const body = Buffer.concat(chunks).toString('utf8');
    const output = droppedBytes > 0
      ? `[... ${droppedBytes} earlier bytes dropped ...]\n${body}`
      : body;
    const statusLine = timeoutSignal.aborted
      ? `Timed out after ${timeoutSec}s.`
      : outcome.signal
        ? `Terminated by signal ${outcome.signal}.`
        : `Exit code: ${outcome.code ?? -1}`;
    return {
      content: output.length > 0 ? `${statusLine}\n${output}` : statusLine,
    };
  },
});
