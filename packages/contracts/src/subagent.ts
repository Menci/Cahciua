export type SubagentRole = `subagent:${string}`;

export type SubagentStatus = 'running' | 'idle' | 'finalized' | 'killed' | 'failed';

export type MainToSubagentMessageType = 'task' | 'instruction' | 'status_request';

export type SubagentInboxMessageType = MainToSubagentMessageType | 'task_completed';

export type SubagentToMainMessageType = 'update' | 'question' | 'result' | 'error';

export type SubagentBackendRef =
  | { kind: 'llm'; modelKey: string }
  | { kind: 'acp'; acpKey: string };

/**
 * Persisted backend reference and tool allowlist per subagent so idle
 * re-hydration and restart resume preserve original bounds across preset
 * changes; holds only symbolic config keys, keeping credentials in live config.
 */
export interface SubagentConfigSnapshot {
  backendRef: SubagentBackendRef;
  toolNames: string[];
}

export interface SubagentRecord {
  id: number;
  chatId: string;
  subagentId: string;
  status: SubagentStatus;
  preset: string | null;
  backend: string;
  configSnapshot: SubagentConfigSnapshot;
  task: string;
  context: string | null;
  expectedOutput: string | null;
  errorMessage: string | null;
  compactedUpToMessageId: number | null;
  createdAt: number;
  updatedAt: number;
  finalizedAt: number | null;
}

export interface ActiveSubagentInfo {
  subagentId: string;
  status: 'running' | 'idle';
  preset?: string;
  backend: string;
  task: string;
  updatedAt: number;
  startedAt?: number;
  currentTool?: string;
  lastTool?: string;
  toolCallCount?: number;
}

/** Main -> subagent and runtime task-completion inbox item; subagent -> main reports use `AgentMessagePayload` (`agent_message`) chat events. */
export interface SubagentInboxMessage {
  id: number;
  chatId: string;
  subagentId: string;
  messageType: SubagentInboxMessageType;
  content: string;
  createdAt: number;
  deliveredAt: number | null;
}
