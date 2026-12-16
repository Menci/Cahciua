import { callAnthropic, createAnthropicConversation } from './anthropic';
import { callDecisions } from './decisions';
import { callOpenAiChat, createOpenAiChatConversation } from './openai-chat';
import { callOpenAiResponses, createOpenAiResponsesConversation } from './openai-responses';
import { isDecisionEndpoint } from './types';
import type {
  CreateLlmConversationParams,
  LlmCallParams,
  LlmCallResult,
  LlmConversation,
  LlmEndpoint,
} from './types';

/** Derives the opaque wire/session identity string for an LLM endpoint. */
export const getLlmBackendKind = (endpoint: LlmEndpoint): `llm:${string}` => {
  switch (endpoint.apiFormat) {
  case 'responses':
    return 'llm:responses';
  case 'anthropic-messages':
    return 'llm:anthropic-messages';
  case 'openai-chat':
    return 'llm:openai-chat';
  }
};

/** Stateless single-turn text/multimodal LLM call backed by 1st-party SDKs (media, Probe, fallback compaction). */
export const callLlm = (params: LlmCallParams): Promise<LlmCallResult> => {
  switch (params.endpoint.apiFormat) {
  case 'anthropic-messages':
    return callAnthropic(params.endpoint, params);
  case 'responses':
    return callOpenAiResponses(params.endpoint, params);
  case 'openai-chat':
    return callOpenAiChat(params.endpoint, params);
  }
};

/** Opens or restores a stateful-first, storage-pure, protocol-opaque multi-turn LLM conversation. */
export const createLlmConversation = (params: CreateLlmConversationParams): LlmConversation => {
  switch (params.endpoint.apiFormat) {
  case 'anthropic-messages':
    return createAnthropicConversation(params.endpoint, params);
  case 'responses':
    return createOpenAiResponsesConversation(params.endpoint, params);
  case 'openai-chat':
    return createOpenAiChatConversation(params.endpoint, params);
  }
};

export { callDecisions, isDecisionEndpoint };
export { createLlmDriver } from './driver';
export type { CreateLlmDriverParams } from './driver';
export type {
  AnthropicMessagesEndpoint,
  AnthropicThinkingConfig,
  CreateLlmConversationParams,
  DecisionCallParams,
  DecisionCallResult,
  DecisionEndpoint,
  DecisionProviderFormat,
  LlmCallParams,
  LlmCallResult,
  LlmConversation,
  LlmEndpoint,
  LlmStepParams,
  LlmStepResult,
  ModelEndpoint,
  OpenAiChatEndpoint,
  OpenAiDecisionsEndpoint,
  OpenAiResponsesEndpoint,
  OpenAiResponsesReasoningConfig,
  ProviderFormat,
  SystemOneEndpoint,
  ToolCall,
  ToolResult,
} from './types';
