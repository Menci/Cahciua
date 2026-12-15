import type { Logger } from '@guiiai/logg';

export type ProviderFormat = 'openai-chat' | 'responses' | 'anthropic-messages';

/**
 * How a model supports forcing a tool call.
 *
 * - `none`: forcing is unavailable; omit `tool_choice`.
 * - `anyToolOnly`: `tool_choice` may ask for "any" call but cannot name one, so
 *   a named request narrows the offered tool list to that single tool instead.
 * - `full`: `tool_choice` may name the tool directly.
 */
export type ForceToolChoiceSupport = 'none' | 'anyToolOnly' | 'full';

/** Force the model to call a tool. `'any'` allows any offered tool (including parallel calls); `{ name }` pins a specific tool. */
export type ForceToolChoice = 'any' | { name: string };

export interface LlmEndpoint {
  apiBaseUrl: string;
  apiKey: string;
  model: string;
  apiFormat: ProviderFormat;
  maxImagesAllowed?: number;
  timeoutSec?: number;
  extraBody?: Record<string, unknown>;
  anthropicBetas?: string[];
  /** Defaults to `full`. */
  forceToolChoiceSupport?: ForceToolChoiceSupport;
  reasoningEffort?: string;
  /** Omit `prompt_cache_key` on OpenAI Responses / Chat Completions requests for proxies that reject it. */
  disablePromptCacheKey?: boolean;
}

export interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export type InputPart =
  | { kind: 'text'; text: string }
  | { kind: 'image'; data: Buffer; mimeType: string; detail?: 'low' | 'high' };

export interface ToolCall {
  callId: string;
  name: string;
  args: string;
}

export interface ToolResult {
  callId: string;
  payload: string | InputPart[];
}

export interface LlmCallUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export type NativeEntry = Record<string, unknown>;

export type TranscriptItem =
  | { kind: 'message'; role: 'user' | 'assistant'; parts: InputPart[] }
  | { kind: 'tool_call'; callId: string; name: string; args: string }
  | { kind: 'tool_result'; callId: string; parts: InputPart[] };

export interface LlmProtocolCallParams {
  endpoint: LlmEndpoint;
  entries: NativeEntry[];
  system: string;
  tools?: ToolSchema[];
  forceToolChoice?: ForceToolChoice;
  signal?: AbortSignal;
  log: Logger;
  label: string;
  dumpId?: string;
  promptCacheKey?: string;
}

export interface LlmCallResult {
  entries: NativeEntry[];
  text: string;
  toolCalls: ToolCall[];
  usage: LlmCallUsage;
  forceApplied: boolean;
}

export interface LlmProtocol {
  makeUserMessage: (parts: InputPart[]) => NativeEntry;
  makeToolResultEntries: (results: ToolResult[]) => NativeEntry[];
  appendUserMessage: (entries: NativeEntry[], msg: NativeEntry) => NativeEntry[];
  findPendingToolCalls: (entries: NativeEntry[]) => ToolCall[];
  stripReasoning: (entry: NativeEntry) => NativeEntry | null;
  countEntryImages: (entries: readonly NativeEntry[]) => number;
  extractTranscript: (entries: readonly NativeEntry[]) => TranscriptItem[];
  call: (params: LlmProtocolCallParams) => Promise<LlmCallResult>;
}

export interface LlmCallParams {
  endpoint: LlmEndpoint;
  system: string;
  userParts: InputPart[];
  tools?: ToolSchema[];
  forceToolChoice?: ForceToolChoice;
  signal?: AbortSignal;
  log: Logger;
  label: string;
  dumpId?: string;
  promptCacheKey?: string;
}
