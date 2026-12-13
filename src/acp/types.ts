import type { AcpEndpoint, AcpProviderKind } from '../config/config';
import type { CahciuaTool } from '../driver/tools/types';

export interface AcpTextBlock {
  type: 'text';
  text: string;
}

export interface AcpImageBlock {
  type: 'image';
  mimeType: string;
  data: string;
}

export type AcpContentBlock = AcpTextBlock | AcpImageBlock;

export interface AcpMcpServerConfig {
  type: 'http';
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
}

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

export interface AcpSessionUpdate {
  sessionId: string;
  update: Record<string, unknown>;
}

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
  buildSessionMeta: (systemPrompt: string, tools: CahciuaTool[], mcpServerName: string) => Record<string, unknown> | undefined;
  buildMcpInstructions: (tools: CahciuaTool[], mcpServerName: string) => string;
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

export const addAcpUsage = (target: AcpUsage, delta: Partial<AcpUsage> | undefined): void => {
  if (!delta) return;
  target.inputTokens += delta.inputTokens ?? 0;
  target.outputTokens += delta.outputTokens ?? 0;
  target.cachedReadTokens += delta.cachedReadTokens ?? 0;
  target.cachedWriteTokens += delta.cachedWriteTokens ?? 0;
  target.thoughtTokens += delta.thoughtTokens ?? 0;
  target.totalTokens += delta.totalTokens ?? 0;
};
