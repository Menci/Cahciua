import { encodeContentImages, encodePromptImages } from '@cahciua/media';

import { callAnthropic, createAnthropicConversation } from './anthropic';
import { callDecisionsRaw } from './decisions';
import { callOpenAiChat, createOpenAiChatConversation } from './openai-chat';
import { callOpenAiResponses, createOpenAiResponsesConversation } from './openai-responses';
import { isDecisionEndpoint } from './types';
import type {
  CreateLlmConversationParams,
  DecisionCallParams,
  DecisionCallResult,
  LlmCallParams,
  LlmCallResult,
  LlmConversation,
  LlmEndpoint,
} from './types';

const DECISION_IMAGE_FALLBACK = {
  passthroughFormats: ['png', 'jpeg'] as const,
  // Decisions endpoints enforce tight payload limits (~5 MB); JPEG keeps multi-image payloads ~6x smaller than lossless PNG.
  fallbackFormat: 'jpeg' as const,
  fallbackQuality: 85,
};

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
export const callLlm = async (params: LlmCallParams): Promise<LlmCallResult> => {
  const prompt = await encodePromptImages(params.prompt, params.endpoint.images);
  const prepared: LlmCallParams = { ...params, prompt };
  switch (params.endpoint.apiFormat) {
  case 'anthropic-messages':
    return await callAnthropic(params.endpoint, prepared);
  case 'responses':
    return await callOpenAiResponses(params.endpoint, prepared);
  case 'openai-chat':
    return await callOpenAiChat(params.endpoint, prepared);
  }
};

/** Opens or restores a stateful-first, storage-pure, protocol-opaque multi-turn LLM conversation. */
export const createLlmConversation = (params: CreateLlmConversationParams): LlmConversation => {
  const inner = (() => {
    switch (params.endpoint.apiFormat) {
    case 'anthropic-messages':
      return createAnthropicConversation(params.endpoint, params);
    case 'responses':
      return createOpenAiResponsesConversation(params.endpoint, params);
    case 'openai-chat':
      return createOpenAiChatConversation(params.endpoint, params);
    }
  })();

  const images = params.endpoint.images;
  if (!images?.format) return inner;

  return {
    async recordToolResults(results) {
      const encoded = await Promise.all(results.map(async result => ({
        callId: result.callId,
        content: await encodeContentImages(result.content, images),
      })));
      await inner.recordToolResults(encoded);
    },
    async step(stepParams) {
      const userPrompt = stepParams.userPrompt
        ? await encodePromptImages(stepParams.userPrompt, images)
        : undefined;
      return await inner.step({
        ...stepParams,
        ...(userPrompt ? { userPrompt } : {}),
      });
    },
    getState: () => inner.getState(),
    drainPendingChunks: () => inner.drainPendingChunks(),
  };
};

/** Evaluates structured typed predicate questions against a prompt envelope via OpenAI Decisions or TypeSafe System One. */
export const callDecisions = async (params: DecisionCallParams): Promise<DecisionCallResult> => {
  if (params.questions.length === 0)
    throw new Error('callDecisions requires at least one question');
  const prompt = await encodePromptImages(params.prompt, params.endpoint.images, DECISION_IMAGE_FALLBACK);
  return await callDecisionsRaw({ ...params, prompt });
};

export { isDecisionEndpoint };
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
