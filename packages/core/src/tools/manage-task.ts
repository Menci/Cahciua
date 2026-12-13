import * as v from 'valibot';

import { createTool } from './create-tool';
import type { CahciuaTool } from './types';
import type { KillTaskResult, ReadTaskOutputResult, TaskSummaryItem } from '../background-task';

export interface ManageTaskToolDeps {
  listTasks: () => TaskSummaryItem[];
  readTaskOutput: (taskId: number, offset?: number, limit?: number) => Promise<ReadTaskOutputResult>;
  killTask: (taskId: number) => KillTaskResult;
}

export const createManageTaskTool = (deps: ManageTaskToolDeps): CahciuaTool => createTool({
  name: 'manage_task',
  description:
    'Manage background commands started by `bash`: '
    + '`list` shows running and recently completed tasks; '
    + '`output` reads line-paginated output of a running or completed task; '
    + '`kill` terminates a running task.',
  schema: v.object({
    action: v.pipe(
      v.picklist(['list', 'output', 'kill']),
      v.description('Action to perform: list tasks, read task output, or kill a running task.'),
    ),
    task_id: v.optional(v.pipe(
      v.number(),
      v.integer(),
      v.minValue(1),
      v.description('Task ID. Required for action="output" and action="kill".'),
    )),
    offset: v.optional(v.pipe(
      v.number(),
      v.integer(),
      v.minValue(0),
      v.description('Starting 0-based line number for action="output". Default: 0.'),
    )),
    limit: v.optional(v.pipe(
      v.number(),
      v.integer(),
      v.minValue(1),
      v.description('Maximum number of lines to return for action="output". Default: 200.'),
    )),
  }),
  execute: async ({ action, task_id, offset, limit }) => {
    if (action === 'list') {
      const tasks = deps.listTasks().map(task => ({
        id: task.id,
        status: task.status,
        command: task.command,
        ...(task.intention !== undefined ? { intention: task.intention } : {}),
        started_ms: task.startedMs,
        ...(task.completedMs !== undefined ? { completed_ms: task.completedMs } : {}),
        timeout_ms: task.timeoutMs,
        lines: task.lines,
        bytes: task.bytes,
        ...(task.exitCode !== undefined ? { exit_code: task.exitCode } : {}),
      }));
      return { content: JSON.stringify({ tasks }), requiresFollowUp: true };
    }
    if (task_id == null) {
      return {
        content: JSON.stringify({ error: 'task_id is required for action="output" or "kill".' }),
        requiresFollowUp: true,
      };
    }
    if (action === 'output') {
      const result = await deps.readTaskOutput(task_id, offset, limit);
      if ('error' in result) {
        return { content: JSON.stringify(result), requiresFollowUp: true };
      }
      return {
        content: JSON.stringify({
          status: result.status,
          content: result.content,
          total_lines: result.totalLines,
          truncated: result.truncated,
        }),
        requiresFollowUp: true,
      };
    }
    return { content: JSON.stringify(deps.killTask(task_id)), requiresFollowUp: true };
  },
});
