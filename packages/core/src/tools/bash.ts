import * as v from 'valibot';

import { createTool } from './create-tool';
import type { CahciuaTool } from './types';
import type { RunCommandParams, RunCommandResult } from '../background-task';

export interface BashToolDeps {
  runCommand: (params: RunCommandParams) => Promise<RunCommandResult>;
  defaultWaitMs: number;
}

export const createBashTool = (deps: BashToolDeps): CahciuaTool => createTool({
  name: 'bash',
  description:
    'Execute a shell command. Synchronous output (stdout + stderr combined) is truncated to 4 KB. '
    + `If the command does not finish within \`wait_ms\` (default ${deps.defaultWaitMs} ms), it continues running in the background and returns a task ID; `
    + 'you will be notified when it completes and can use `manage_task` to inspect output or kill it.',
  schema: v.object({
    command: v.pipe(v.string(), v.minLength(1), v.description('The shell command to execute.')),
    wait_ms: v.optional(v.pipe(
      v.number(),
      v.integer(),
      v.minValue(0),
      v.maxValue(60_000),
      v.description(`Milliseconds to wait synchronously before moving the command to the background (0 to start in background immediately). Default: ${deps.defaultWaitMs}.`),
    )),
    timeout_seconds: v.optional(v.pipe(
      v.number(),
      v.minValue(1),
      v.maxValue(600),
      v.description('Maximum execution time in seconds before the command is killed. Default: 120.'),
    )),
    intention: v.optional(v.pipe(
      v.string(),
      v.description('Brief description of what this command does (shown in background task status).'),
    )),
  }),
  execute: async ({ command, wait_ms, timeout_seconds, intention }) => {
    const result = await deps.runCommand({
      command,
      waitMs: wait_ms ?? deps.defaultWaitMs,
      timeoutMs: Math.round((timeout_seconds ?? 120) * 1000),
      ...(intention ? { intention } : {}),
    });

    if (result.status === 'completed') {
      return {
        content: JSON.stringify({
          status: 'completed',
          exit_code: result.exitCode,
          output: result.output,
          truncated: result.truncated,
          total_lines: result.totalLines,
          total_bytes: result.totalBytes,
        }),
        requiresFollowUp: true,
      };
    }

    return {
      content: JSON.stringify({
        status: 'running',
        task_id: result.taskId,
        partial_output: result.output,
        output_truncated: result.truncated,
        total_lines: result.totalLines,
        total_bytes: result.totalBytes,
        message: `Command is still running in the background (task #${result.taskId}). You will be notified when it completes. Use manage_task to inspect output or kill it.`,
      }),
      requiresFollowUp: true,
    };
  },
});
