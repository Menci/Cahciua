import type {
  ContentPart,
  PromptEnvelope,
  TokenUsage,
  ToolCall,
  ToolSchema,
} from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';

interface BaseLlmEndpoint {
  apiBaseUrl: string;
  apiKey: string;
  model: string;
  maxImagesAllowed?: number;
  timeoutSec?: number;
}

export type AnthropicThinkingConfig =
  | { type: 'adaptive' }
  | { type: 'enabled'; budgetTokens: number }
  | { type: 'disabled' };

/** Native `@anthropic-ai/sdk` Messages endpoint configuration. */
export interface AnthropicMessagesEndpoint extends BaseLlmEndpoint {
  apiFormat: 'anthropic-messages';
  maxTokens?: number;
  betas?: string[];
  thinking?: AnthropicThinkingConfig;
  effort?: string;
}

export interface OpenAiResponsesReasoningConfig {
  effort?: string;
  summary?: 'auto' | 'concise' | 'detailed';
}

/**
 * Native `openai` Responses API endpoint configuration.
 * Defaults to `stateful: true` (`previous_response_id` + `store: true`) for
 * `createLlmConversation`; stateless `callLlm` always forces `store: false`.
 */
export interface OpenAiResponsesEndpoint extends BaseLlmEndpoint {
  apiFormat: 'responses';
  stateful?: boolean;
  reasoning?: OpenAiResponsesReasoningConfig;
  enablePromptCacheKey?: boolean;
}

/** Native `openai` Chat Completions API endpoint configuration. */
export interface OpenAiChatEndpoint extends BaseLlmEndpoint {
  apiFormat: 'openai-chat';
  reasoningEffort?: string;
  enablePromptCacheKey?: boolean;
}

export type LlmEndpoint =
  | AnthropicMessagesEndpoint
  | OpenAiResponsesEndpoint
  | OpenAiChatEndpoint;

export type ProviderFormat = LlmEndpoint['apiFormat'];

export interface ToolResult {
  readonly callId: string;
  readonly content: readonly ContentPart[];
}

export interface LlmCallParams {
  readonly endpoint: LlmEndpoint;
  readonly system: string;
  readonly prompt: PromptEnvelope;
  readonly signal?: AbortSignal;
  readonly logger: Logger;
  readonly label: string;
  readonly dumpId?: string;
  readonly promptCacheKey?: string;
}

export interface LlmCallResult {
  readonly text: string;
  readonly usage: TokenUsage;
}

export interface CreateLlmConversationParams {
  readonly endpoint: LlmEndpoint;
  /** Immutable system prompt pinned for KV-cache stability across turns in this conversation. */
  readonly system: string;
  /** Opaque state previously returned by `getState()` for the same `(backendKind, model)`. */
  readonly state?: string | null;
  /** Read-only snapshot of persisted chunks for stateless replay drivers; never mutated by `@cahciua/llm`. */
  readonly initialChunks?: readonly string[];
  readonly logger: Logger;
  readonly promptCacheKey?: string;
}

export interface LlmStepParams {
  /** Optional new user input (seed, delta, mid-turn steer, or live compaction instruction). */
  readonly userPrompt?: PromptEnvelope;
  readonly tools?: readonly ToolSchema[];
  readonly signal?: AbortSignal;
  readonly label: string;
  readonly dumpId?: string;
}

export interface LlmStepResult {
  readonly text: string;
  readonly toolCalls: readonly ToolCall[];
  readonly usage: TokenUsage;
}

/**
 * Stateful-first, storage-pure, protocol-opaque conversation backed by 1st-party
 * SDKs (`@anthropic-ai/sdk` and `openai`).
 *
 * - `recordToolResults` may be called once per step or incrementally per tool;
 *   stateless Anthropic coalesces consecutive tool-result chunks on replay, and
 *   stateful `previous_response_id` buffers results in `state` until the next
 *   `step({ userPrompt })` so early-stopped turns cost zero extra round-trips.
 * - `drainPendingChunks` hands newly produced stateless replay chunks back to
 *   the caller so `(agent_sessions + agent_session_chunks)` commit atomically.
 */
export interface LlmConversation {
  recordToolResults: (results: readonly ToolResult[]) => void;
  step: (params: LlmStepParams) => Promise<LlmStepResult>;
  getState: () => string | null;
  drainPendingChunks: () => string[];
}

export type { ToolCall };
