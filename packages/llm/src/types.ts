import type {
  DecisionAnswer,
  DecisionQuestion,
  GeminiImageSize,
  HostStepResult,
  HostToolNotification,
  HostToolResult,
  ImageGenAspectRatio,
  ImageGenBackground,
  ImageGenInputImage,
  ModelImageFormat,
  ModelImagesConfig,
  OpenAiImageQuality,
  PromptEnvelope,
  TokenUsage,
  ToolSchema,
} from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';

interface BaseLlmEndpoint<F extends ModelImageFormat = ModelImageFormat> {
  apiBaseUrl: string;
  apiKey: string;
  model: string;
  description?: string;
  images?: ModelImagesConfig<F>;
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
 * Conversations always retain full local replay history and record the latest
 * `previous_response_id`; `stateful` (default `true`) toggles whether steps
 * send `previous_response_id` + `store: true` (with automatic single-step full
 * replay fallback on `session_not_found`). Stateless `callLlm` always uses
 * `store: false`.
 */
export interface OpenAiResponsesEndpoint extends BaseLlmEndpoint {
  apiFormat: 'responses';
  stateful?: boolean;
  reasoning?: OpenAiResponsesReasoningConfig;
  enablePromptCacheKey?: boolean;
}

export type GeminiThinkingLevel = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

export interface GeminiThinkingConfig {
  includeThoughts?: boolean;
  /** Mutually exclusive with `thinkingBudget` (Gemini 3/4+ qualitative thinking effort). */
  thinkingLevel?: GeminiThinkingLevel;
  /** Mutually exclusive with `thinkingLevel` (Gemini 2.5 token budget; 0 disables, -1 automatic). */
  thinkingBudget?: number;
}

/** Native `@google/genai` GenerateContent API endpoint configuration. */
export interface GeminiGenerateContentEndpoint extends BaseLlmEndpoint {
  apiFormat: 'gemini-generate-content';
  /** Optional API version override (e.g. `'v1'` or `'v1beta'`); inferred from `apiBaseUrl` when present. */
  apiVersion?: string;
  maxOutputTokens?: number;
  thinking?: GeminiThinkingConfig;
}

/** Native `openai` Chat Completions API endpoint configuration. */
export interface OpenAiChatEndpoint extends BaseLlmEndpoint {
  apiFormat: 'openai-chat';
  reasoningEffort?: string;
  enablePromptCacheKey?: boolean;
}

/** OpenAI-compatible Decisions API (`POST /v1/decisions`) endpoint configuration. */
export interface OpenAiDecisionsEndpoint extends BaseLlmEndpoint<'jpeg' | 'png'> {
  apiFormat: 'decisions';
  enablePromptCacheKey?: boolean;
}

/** TypeSafe AI System One API (`POST /v1/systemone`) endpoint configuration. */
export interface SystemOneEndpoint extends BaseLlmEndpoint<'jpeg' | 'png'> {
  apiFormat: 'systemone';
  enableLongContext?: boolean;
}

/** OpenAI Images API (`POST /v1/images/generations` and `POST /v1/images/edits`) endpoint configuration. */
export interface OpenAiImagesEndpoint {
  apiFormat: 'openai-images';
  apiBaseUrl: string;
  apiKey: string;
  model: string;
  description?: string;
  timeoutSec?: number;
}

export type LlmEndpoint =
  | AnthropicMessagesEndpoint
  | GeminiGenerateContentEndpoint
  | OpenAiResponsesEndpoint
  | OpenAiChatEndpoint;

export type DecisionEndpoint =
  | OpenAiDecisionsEndpoint
  | SystemOneEndpoint;

export type ObserverEndpoint = LlmEndpoint | DecisionEndpoint;

export type ImageGenEndpoint =
  | OpenAiImagesEndpoint
  | GeminiGenerateContentEndpoint;

export type ModelEndpoint = LlmEndpoint | DecisionEndpoint | OpenAiImagesEndpoint;

export const isDecisionEndpoint = (endpoint: ModelEndpoint): endpoint is DecisionEndpoint =>
  endpoint.apiFormat === 'decisions' || endpoint.apiFormat === 'systemone';

export const isImageGenOnlyEndpoint = (endpoint: ModelEndpoint): endpoint is OpenAiImagesEndpoint =>
  endpoint.apiFormat === 'openai-images';

export const isImageGenEndpoint = (endpoint: ModelEndpoint): endpoint is ImageGenEndpoint =>
  endpoint.apiFormat === 'openai-images' || endpoint.apiFormat === 'gemini-generate-content';

export interface ImageGenerateCallParams {
  readonly endpoint: ImageGenEndpoint;
  readonly prompt: string;
  readonly inputImages?: readonly ImageGenInputImage[];
  readonly aspectRatio?: ImageGenAspectRatio;
  readonly background?: ImageGenBackground;
  readonly size?: string;
  readonly quality?: OpenAiImageQuality;
  readonly imageSize?: GeminiImageSize;
  readonly signal?: AbortSignal;
  readonly logger: Logger;
  readonly label: string;
  readonly dumpId?: string;
}

export interface ImageGenerateCallResult {
  readonly data: Buffer;
  readonly mimeType: string;
  readonly model: string;
  readonly usage: TokenUsage;
  readonly text?: string;
  readonly revisedPrompt?: string;
}

export interface DecisionCallParams {
  readonly endpoint: DecisionEndpoint;
  readonly system: string;
  readonly prompt: PromptEnvelope;
  readonly questions: readonly DecisionQuestion[];
  readonly signal?: AbortSignal;
  readonly logger: Logger;
  readonly label: string;
  readonly dumpId?: string;
  readonly promptCacheKey?: string;
}

export interface DecisionCallResult {
  readonly answers: ReadonlyMap<string, DecisionAnswer>;
  readonly usage: TokenUsage;
}

export type ToolResult = HostToolResult;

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

export type LlmStepResult = HostStepResult;

/**
 * Protocol-opaque, storage-pure multi-turn conversation backed by 1st-party
 * SDKs (`@anthropic-ai/sdk`, `@google/genai`, and `openai`).
 *
 * - `recordToolResults` may be called once per step or incrementally per tool;
 *   Anthropic coalesces consecutive tool-result chunks on replay, and Responses
 *   tracks unsent items via `syncedHistoryCount` so early-stopped turns cost
 *   zero extra round-trips whether `stateful` is on or off.
 * - `drainPendingChunks` hands newly produced replay chunks back to the caller
 *   so `(agent_sessions + agent_session_chunks)` commit atomically.
 */
export interface LlmConversation {
  recordToolResults: (results: readonly ToolResult[]) => Promise<void>;
  recordToolNotifications: (notifications: readonly HostToolNotification[]) => Promise<void>;
  step: (params: LlmStepParams) => Promise<LlmStepResult>;
  getState: () => string | null;
  drainPendingChunks: () => string[];
}
