import * as v from 'valibot';

import { createTool } from './create-tool';
import { READ_TOOL_OUTPUT_TOOL_NAME } from './read-tool-output';
import type { CahciuaTool } from './types';
import type {
  KillSubagentResult,
  MessageSubagentInput,
  MessageSubagentResult,
  StartSubagentInput,
  StartSubagentResult,
  SubagentListItem,
} from '../agent/subagent-manager';

export const SUBAGENT_INTERNAL_TOOL_NAMES = [
  'bash',
  'manage_task',
  'web_search',
  'web_fetch',
  'download_file',
  'read_image',
  'read_old_messages',
  READ_TOOL_OUTPUT_TOOL_NAME,
] as const;

export type SubagentInternalToolName = (typeof SUBAGENT_INTERNAL_TOOL_NAMES)[number];

const ALLOWED_SUBAGENT_INTERNAL_TOOLS = new Set<string>(SUBAGENT_INTERNAL_TOOL_NAMES);

export interface MainSubagentToolDeps {
  presets: ReadonlyArray<{ name: string; description?: string }>;
  startSubagent: (input: StartSubagentInput) => StartSubagentResult;
  messageSubagent: (input: MessageSubagentInput) => Promise<MessageSubagentResult>;
  listSubagents: () => SubagentListItem[];
  killSubagent: (subagentId: string) => Promise<KillSubagentResult>;
}

interface SubagentRuntimeToolDeps {
  messageMain: (input: {
    type: 'update' | 'question';
    message: string;
  }) => { ok: true } | { error: string };
  finalizeSubagent: (input: {
    message: string;
    result?: string;
  }) => { ok: true; status: 'finalized' } | { error: string };
}

const formatPresetSummary = (presets: ReadonlyArray<{ name: string; description?: string }>): string => {
  if (presets.length === 0) return '';
  const items = presets.map(p => (p.description ? `${p.name} (${p.description})` : p.name));
  return ` Available presets: ${items.join(', ')}.`;
};

const createStartSubagentTool = (deps: MainSubagentToolDeps): CahciuaTool => createTool({
  name: 'start_subagent',
  description:
    `Start an isolated background subagent to work asynchronously on a self-contained task without blocking this chat. Subagents do not receive the group chat history automatically in their prompt, so include key facts (and any relevant message IDs) in \`task\` and \`context\`; subagents can inspect specific messages in this chat on demand via \`read_old_messages\` when available. Returns immediately with a subagent ID (\`sa-1\`, etc.); results and updates arrive later as \`<agent-message>\` events.${formatPresetSummary(deps.presets)}`,
  schema: v.object({
    task: v.pipe(
      v.string(),
      v.minLength(1),
      v.description('Clear, self-contained task description for the subagent.'),
    ),
    context: v.optional(v.pipe(
      v.string(),
      v.description('Optional background context or relevant snippets needed to perform the task.'),
    )),
    expected_output: v.optional(v.pipe(
      v.string(),
      v.description('Optional specification of the expected deliverable or output format.'),
    )),
    preset: v.optional(v.pipe(
      v.string(),
      v.minLength(1),
      v.description('Optional configured subagent preset name.'),
    )),
  }),
  execute: ({ task, context, expected_output, preset }) => {
    const res = deps.startSubagent({
      task,
      ...(context !== undefined ? { context } : {}),
      ...(expected_output !== undefined ? { expectedOutput: expected_output } : {}),
      ...(preset !== undefined ? { preset } : {}),
    });
    if ('error' in res)
      return { content: JSON.stringify(res), requiresFollowUp: true };
    return {
      content: JSON.stringify({
        ok: true,
        subagent_id: res.subagentId,
        status: res.status,
        ...(res.preset !== undefined ? { preset: res.preset } : {}),
      }),
      requiresFollowUp: true,
    };
  },
});

const createMessageSubagentTool = (deps: MainSubagentToolDeps): CahciuaTool => createTool({
  name: 'message_subagent',
  description:
    'Send a structured mailbox message to an active or idle subagent and wake it to continue working. '
    + 'Set `still_working` to `true` if you have more foreground actions to take in this turn after messaging the subagent; '
    + 'leave `still_working` unset or `false` to finish your turn immediately.',
  schema: v.object({
    subagent_id: v.pipe(
      v.string(),
      v.minLength(1),
      v.description('Target subagent ID (e.g. "sa-1").'),
    ),
    type: v.pipe(
      v.picklist(['task', 'instruction', 'status_request']),
      v.description('Message type: "instruction" to answer/guide, "status_request" to request progress, or "task" for a follow-up assignment.'),
    ),
    message: v.pipe(
      v.string(),
      v.minLength(1),
      v.description('Message content to deliver to the subagent.'),
    ),
    still_working: v.optional(v.pipe(
      v.boolean(),
      v.description('Set to `true` if you need another foreground step after sending this message. Defaults to `false`.'),
    )),
  }),
  execute: async ({ subagent_id, type, message, still_working }) => {
    const res = await deps.messageSubagent({
      subagentId: subagent_id,
      type,
      message,
    });
    if ('error' in res)
      return { content: JSON.stringify(res), requiresFollowUp: true };
    return {
      content: JSON.stringify({
        ok: true,
        subagent_id: res.subagentId,
        status: res.status,
      }),
      requiresFollowUp: still_working ?? false,
    };
  },
});

const createListSubagentsTool = (deps: MainSubagentToolDeps): CahciuaTool => createTool({
  name: 'list_subagents',
  description: 'List active (`running`, `idle`) and recent (`finalized`, `killed`, `failed`) subagents for this chat.',
  schema: v.object({}),
  execute: () => {
    const subagents = deps.listSubagents().map(item => ({
      subagent_id: item.subagentId,
      status: item.status,
      ...(item.preset !== undefined ? { preset: item.preset } : {}),
      backend: item.backend,
      task_excerpt: item.taskExcerpt,
      created_ms: item.createdAt,
      updated_ms: item.updatedAt,
      ...(item.finalizedAt !== undefined ? { finalized_ms: item.finalizedAt } : {}),
      ...(item.error !== undefined ? { error: item.error } : {}),
      ...(item.startedAt !== undefined ? { run_started_ms: item.startedAt } : {}),
      ...(item.currentTool !== undefined ? { current_tool: item.currentTool } : {}),
      ...(item.lastTool !== undefined ? { last_tool: item.lastTool } : {}),
      ...(item.toolCallCount !== undefined ? { tool_call_count: item.toolCallCount } : {}),
    }));
    return { content: JSON.stringify({ subagents }), requiresFollowUp: true };
  },
});

const createKillSubagentTool = (deps: MainSubagentToolDeps): CahciuaTool => createTool({
  name: 'kill_subagent',
  description: 'Abort and terminate an active or idle subagent, closing its session and marking it killed.',
  schema: v.object({
    subagent_id: v.pipe(
      v.string(),
      v.minLength(1),
      v.description('Target subagent ID to terminate (e.g. "sa-1").'),
    ),
  }),
  execute: async ({ subagent_id }) => {
    const res = await deps.killSubagent(subagent_id);
    if ('error' in res)
      return { content: JSON.stringify(res), requiresFollowUp: true };
    return {
      content: JSON.stringify({
        ok: true,
        subagent_id: res.subagentId,
        status: res.status,
      }),
      requiresFollowUp: true,
    };
  },
});

export const createMainSubagentTools = (deps: MainSubagentToolDeps): CahciuaTool[] => [
  createStartSubagentTool(deps),
  createMessageSubagentTool(deps),
  createListSubagentsTool(deps),
  createKillSubagentTool(deps),
];

const createMessageMainTool = (deps: SubagentRuntimeToolDeps): CahciuaTool => createTool({
  name: 'message_main',
  description:
    'Send a concise update or blocking question to the coordinator (`main`). '
    + 'Set `still_working` to `true` only if you will immediately keep executing after sending this update; '
    + 'leave `still_working` unset or `false` to pause in `idle` state until `main` replies.',
  schema: v.object({
    type: v.pipe(
      v.picklist(['update', 'question']),
      v.description('Message type: "update" for intermediate progress, or "question" when needing input from main.'),
    ),
    message: v.pipe(
      v.string(),
      v.minLength(1),
      v.description('Concise message to send to the coordinator.'),
    ),
    still_working: v.optional(v.pipe(
      v.boolean(),
      v.description('Set to `true` to continue working immediately after sending. Defaults to `false`.'),
    )),
  }),
  executionMode: 'ordered',
  execute: ({ type, message, still_working }) => {
    const res = deps.messageMain({ type, message });
    if ('error' in res)
      return { content: JSON.stringify(res), requiresFollowUp: false };
    return {
      content: JSON.stringify({ ok: true }),
      requiresFollowUp: still_working ?? false,
    };
  },
});

const createFinalizeSubagentTool = (deps: SubagentRuntimeToolDeps): CahciuaTool => createTool({
  name: 'finalize_subagent',
  description:
    'Submit your final outcome to the coordinator (`main`) and permanently conclude this subagent session.',
  schema: v.object({
    message: v.pipe(
      v.string(),
      v.minLength(1),
      v.description('Concise summary of the completed work and outcome.'),
    ),
    result: v.optional(v.pipe(
      v.string(),
      v.description('Optional detailed findings, output, or deliverable text.'),
    )),
  }),
  executionMode: 'barrier',
  execute: ({ message, result }) => {
    const res = deps.finalizeSubagent({
      message,
      ...(result !== undefined ? { result } : {}),
    });
    if ('error' in res)
      return { content: JSON.stringify(res), requiresFollowUp: false };
    return {
      content: JSON.stringify({ ok: true, status: res.status }),
      requiresFollowUp: false,
    };
  },
});

export const createSubagentRuntimeTools = (deps: SubagentRuntimeToolDeps): CahciuaTool[] => [
  createMessageMainTool(deps),
  createFinalizeSubagentTool(deps),
];

export const filterSubagentInternalTools = (
  tools: readonly CahciuaTool[],
  allowlist?: readonly string[],
): CahciuaTool[] => {
  const allowed = allowlist
    ? new Set([
      ...allowlist.filter(name => ALLOWED_SUBAGENT_INTERNAL_TOOLS.has(name)),
      READ_TOOL_OUTPUT_TOOL_NAME,
    ])
    : ALLOWED_SUBAGENT_INTERNAL_TOOLS;
  return tools.filter(tool => allowed.has(tool.name));
};
