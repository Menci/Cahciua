export type AgentLiveStatus = 'running' | 'queued' | 'idle';

export interface ListedAgentEntry {
  readonly agentPath: string;
  readonly status: AgentLiveStatus;
}

/** Live subagent summary shared by volatile-tail status blocks and `/status`. */
export interface SubagentSummary {
  readonly agentPath: string;
  readonly status: AgentLiveStatus;
  readonly backend: string;
  readonly taskPreview: string;
  readonly startedAt?: number;
  readonly updatedAt: number;
  readonly currentTool?: string;
  readonly lastTool?: string;
  readonly toolCallCount: number;
}

export interface SpawnAgentInput {
  readonly taskName: string;
  readonly message: string;
}

export type SpawnAgentResult =
  | { readonly agentPath: string }
  | { readonly error: string };

export interface MessageAgentInput {
  readonly target: string;
  readonly message: string;
}

export type MessageAgentResult =
  | { readonly target: string }
  | { readonly error: string };

export type StopAgentResult =
  | { readonly ok: true; readonly selfStop?: true }
  | { readonly error: string };

export type ListAgentsResult =
  | { readonly agents: readonly ListedAgentEntry[] }
  | { readonly error: string };

/**
 * Caller-scoped multi-agent collaboration contract bound to `callerPath`
 * (`/root` for primary chat sessions, `/root/...` for spawned workers).
 */
export interface AgentCollabControl {
  readonly callerPath: string;
  readonly depth: number;
  readonly maxDepth: number;
  spawnAgent: (input: SpawnAgentInput) => Promise<SpawnAgentResult>;
  messageAgent: (input: MessageAgentInput) => Promise<MessageAgentResult>;
  stopAgent: (target: string) => Promise<StopAgentResult>;
  listAgents: (pathPrefix?: string) => ListAgentsResult;
}
