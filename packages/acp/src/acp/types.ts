import type {
  ContentBlock,
  McpServer,
  SessionNotification,
  Usage,
} from '@agentclientprotocol/sdk/unstable';
import type { ToolSchema } from '@cahciua/llm';

export type AcpProviderKind = 'agy';

export interface AcpEndpoint {
  name: string;
  provider: AcpProviderKind;
  model?: string;
  thoughtLevel?: string;
  maxImagesAllowed?: number;
  command: string;
  args: string[];
  workspaceDir: string;
  turnTimeoutSec: number;
  processPerSession: boolean;
  env?: Record<string, string>;
}

export type AcpTextBlock = Extract<ContentBlock, { type: 'text' }>;
export type AcpImageBlock = Extract<ContentBlock, { type: 'image' }>;
export type AcpContentBlock = ContentBlock;
export type AcpMcpServerConfig = Extract<McpServer, { type: 'http' }>;

export interface AcpUsage {
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  thoughtTokens: number;
  totalTokens: number;
}

export interface AcpPromptResult {
  stopReason: string;
  text: string;
  thoughts: string;
  usage: AcpUsage;
}

export type AcpSessionUpdate = SessionNotification;

export interface AcpSpawnSpec {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

export interface AcpProviderAdapter {
  readonly kind: AcpProviderKind;
  readonly maxPromptBytes: number;
  prepareWorkspace: (endpoint: AcpEndpoint) => Promise<string>;
  buildSpawnSpec: (endpoint: AcpEndpoint, cwd: string) => AcpSpawnSpec;
  buildSessionMeta: (systemPrompt: string, tools: ToolSchema[], mcpServerName: string) => Record<string, unknown> | undefined;
  buildMcpInstructions: (tools: ToolSchema[], mcpServerName: string) => string;
  buildConfigOptions: (endpoint: AcpEndpoint) => Array<{ configId: string; value: string }>;
}

export class AcpRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(`ACP JSON-RPC error ${code}: ${message}`);
    this.name = 'AcpRpcError';
    this.code = code;
    this.data = data;
  }
}

export class AcpSessionNotFoundError extends AcpRpcError {
  constructor(message: string, data?: unknown) {
    super(-32002, message, data);
    this.name = 'AcpSessionNotFoundError';
  }
}

export const createEmptyAcpUsage = (): AcpUsage => ({
  inputTokens: 0,
  outputTokens: 0,
  cachedReadTokens: 0,
  cachedWriteTokens: 0,
  thoughtTokens: 0,
  totalTokens: 0,
});

export const addAcpUsage = (
  target: AcpUsage,
  delta: Partial<Usage> | Partial<AcpUsage> | null | undefined,
): void => {
  if (!delta) return;
  target.inputTokens += delta.inputTokens ?? 0;
  target.outputTokens += delta.outputTokens ?? 0;
  target.cachedReadTokens += delta.cachedReadTokens ?? 0;
  target.cachedWriteTokens += delta.cachedWriteTokens ?? 0;
  target.thoughtTokens += delta.thoughtTokens ?? 0;
  target.totalTokens += delta.totalTokens ?? 0;
};
