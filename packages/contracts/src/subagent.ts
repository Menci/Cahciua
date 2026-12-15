import type { SubagentStatus } from './records';

export type LiveSubagentStatus = Exclude<SubagentStatus, 'active'> | 'running' | 'idle';

interface SubagentInfoBase {
  readonly subagentId: string;
  readonly preset?: string;
  readonly backend: string;
  readonly task: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** Canonical subagent view shared by `list_subagents` and volatile-tail status summaries. */
export type SubagentInfo =
  | (SubagentInfoBase & {
    readonly status: 'running';
    readonly startedAt: number;
    readonly currentTool?: string;
    readonly lastTool?: string;
    readonly toolCallCount: number;
    readonly errorMessage?: string;
  })
  | (SubagentInfoBase & {
    readonly status: 'idle';
    readonly lastTool?: string;
    readonly toolCallCount: number;
    readonly errorMessage?: string;
  })
  | (SubagentInfoBase & {
    readonly status: 'finalized' | 'killed';
    readonly finalizedAt: number;
  })
  | (SubagentInfoBase & {
    readonly status: 'failed';
    readonly errorMessage: string;
    readonly finalizedAt: number;
  });

export type ActiveSubagentInfo = Extract<SubagentInfo, { readonly status: 'running' | 'idle' }>;

export interface StartSubagentInput {
  readonly task: string;
  readonly context?: string;
  readonly expectedOutput?: string;
  readonly preset?: string;
}

export type StartSubagentResult =
  | { readonly subagentId: string; readonly status: 'running' }
  | { readonly error: string };

export type MessageSubagentInput =
  | { readonly subagentId: string; readonly type: 'instruction'; readonly message: string }
  | { readonly subagentId: string; readonly type: 'status_request'; readonly message?: string };

export type MessageSubagentResult =
  | { readonly ok: true; readonly status: LiveSubagentStatus }
  | { readonly error: string };

export type KillSubagentResult =
  | { readonly ok: true }
  | { readonly error: string };

/** Shared subagent control contract implemented by `SubagentManager` and consumed by tools. */
export interface SubagentControl {
  readonly presets: ReadonlyArray<{ readonly name: string; readonly description?: string }>;
  start: (input: StartSubagentInput) => Promise<StartSubagentResult>;
  message: (input: MessageSubagentInput) => Promise<MessageSubagentResult>;
  list: () => SubagentInfo[];
  kill: (subagentId: string) => Promise<KillSubagentResult>;
}
