import { flattenPromptEnvelope, ProviderError } from '@cahciua/contracts';
import type {
  ContentPart,
  ModelImagesConfig,
  PromptEnvelope,
  TokenUsage,
  ToolCall,
  ToolSchema,
} from '@cahciua/contracts';
import OpenAI from 'openai';
import type {
  ChatCompletion,
  ChatCompletionContentPart,
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionFunctionTool,
  ChatCompletionMessageParam,
} from 'openai/resources/chat/completions/completions';

import { encodeOutboundImage } from './image-encode';
import {
  classifyLlmError,
  createDumpingFetch,
  DEFAULT_TIMEOUT_SEC,
  logLlmResponse,
  makeTokenUsage,
  normalizeOpenAiBaseUrl,
  toDataUrl,
} from './shared';
import type { DumpContext } from './shared';
import type {
  CreateLlmConversationParams,
  LlmCallParams,
  LlmCallResult,
  LlmConversation,
  LlmStepParams,
  LlmStepResult,
  OpenAiChatEndpoint,
  ToolResult,
} from './types';

const partToChatContent = async (
  part: ContentPart,
  images?: ModelImagesConfig,
): Promise<ChatCompletionContentPart> => {
  if (part.kind === 'text')
    return { type: 'text', text: part.text };
  const encoded = await encodeOutboundImage(part.data, part.mimeType, images);
  return {
    type: 'image_url',
    image_url: {
      url: toDataUrl(encoded?.data ?? part.data, encoded?.mimeType ?? part.mimeType),
      detail: part.detail ?? 'auto',
    },
  };
};

const envelopeToUserMessage = async (
  envelope: PromptEnvelope,
  images?: ModelImagesConfig,
): Promise<ChatCompletionMessageParam> => {
  const parts = flattenPromptEnvelope(envelope);
  if (parts.length === 0) return { role: 'user', content: '' };
  if (parts.every(part => part.kind === 'text')) {
    return {
      role: 'user',
      content: parts.map(p => (p as Extract<ContentPart, { kind: 'text' }>).text).join(''),
    };
  }
  return {
    role: 'user',
    content: await Promise.all(parts.map(part => partToChatContent(part, images))),
  };
};

const toolResultToMessages = async (
  result: ToolResult,
  images?: ModelImagesConfig,
): Promise<ChatCompletionMessageParam[]> => {
  const textParts: string[] = [];
  const imageParts: ChatCompletionContentPart[] = [];
  for (const part of result.content) {
    if (part.kind === 'text') {
      textParts.push(part.text);
    } else {
      imageParts.push(await partToChatContent(part, images));
    }
  }
  const out: ChatCompletionMessageParam[] = [{
    role: 'tool',
    tool_call_id: result.callId,
    content: textParts.join(''),
  }];
  if (imageParts.length > 0) {
    out.push({
      role: 'user',
      content: imageParts,
    });
  }
  return out;
};

const mapTools = (tools?: readonly ToolSchema[]): ChatCompletionFunctionTool[] | undefined => {
  if (!tools || tools.length === 0) return undefined;
  return tools.map(tool => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
};

const extractUsage = (completion: ChatCompletion): TokenUsage => {
  const usage = completion.usage;
  if (!usage) return makeTokenUsage(0, 0, 0, 0);
  return makeTokenUsage(
    usage.prompt_tokens,
    usage.completion_tokens,
    usage.prompt_tokens_details?.cached_tokens ?? 0,
    0,
  );
};

const sanitizeAssistantMessageForReplay = (message: unknown): ChatCompletionMessageParam => {
  const copy = { ...(message as Record<string, unknown>) };
  // Strip response-only fields rejected on replay while preserving provider-specific reasoning fields verbatim.
  delete copy.annotations;
  delete copy.audio;
  return copy as unknown as ChatCompletionMessageParam;
};

const extractReasoningText = (message: unknown): string => {
  if (typeof message !== 'object' || message === null) return '';
  const record = message as Record<string, unknown>;
  if (typeof record.reasoning_content === 'string') return record.reasoning_content;
  if (typeof record.reasoning === 'string') return record.reasoning;
  return '';
};

const extractResponse = (completion: ChatCompletion): {
  text: string;
  reasoning: string;
  toolCalls: ToolCall[];
  rawAssistantMessage: ChatCompletionMessageParam;
} => {
  const message = completion.choices[0]?.message;
  if (!message)
    throw new ProviderError('transient', 'OpenAI Chat Completions returned no choices');

  const toolCalls: ToolCall[] = [];
  for (const call of message.tool_calls ?? []) {
    if (call.type === 'function') {
      toolCalls.push({
        callId: call.id,
        name: call.function.name,
        args: call.function.arguments,
      });
    }
  }

  return {
    text: message.content ?? '',
    reasoning: extractReasoningText(message),
    toolCalls,
    rawAssistantMessage: sanitizeAssistantMessageForReplay(message),
  };
};

const buildClient = (endpoint: OpenAiChatEndpoint, dumpCtx: DumpContext): OpenAI =>
  new OpenAI({
    apiKey: endpoint.apiKey,
    baseURL: normalizeOpenAiBaseUrl(endpoint.apiBaseUrl),
    maxRetries: 0,
    timeout: (endpoint.timeoutSec ?? DEFAULT_TIMEOUT_SEC) * 1000,
    fetch: createDumpingFetch(dumpCtx),
  });

const buildRequest = (params: {
  endpoint: OpenAiChatEndpoint;
  system: string;
  messages: ChatCompletionMessageParam[];
  tools?: readonly ToolSchema[];
  promptCacheKey?: string;
}): ChatCompletionCreateParamsNonStreaming => {
  const mappedTools = mapTools(params.tools);
  const includeCacheKey = params.endpoint.enablePromptCacheKey !== false && params.promptCacheKey;

  return {
    model: params.endpoint.model,
    messages: [{ role: 'system', content: params.system }, ...params.messages],
    ...(mappedTools ? { tools: mappedTools } : {}),
    ...(params.endpoint.reasoningEffort
      ? { reasoning_effort: params.endpoint.reasoningEffort as ChatCompletionCreateParamsNonStreaming['reasoning_effort'] }
      : {}),
    ...(includeCacheKey ? { prompt_cache_key: params.promptCacheKey } : {}),
  };
};

export const callOpenAiChat = async (
  endpoint: OpenAiChatEndpoint,
  params: LlmCallParams,
): Promise<LlmCallResult> => {
  const dumpCtx: DumpContext = { dumpId: params.dumpId };
  const client = buildClient(endpoint, dumpCtx);
  const request = buildRequest({
    endpoint,
    system: params.system,
    messages: [await envelopeToUserMessage(params.prompt, endpoint.images)],
    promptCacheKey: params.promptCacheKey,
  });

  const log = params.logger.withContext('llm:chat');
  const startedAt = Date.now();
  log.withFields({ label: params.label, model: endpoint.model }).debug('Calling OpenAI Chat Completions');

  try {
    const completion = await client.chat.completions.create(request, { signal: params.signal });
    const { text, reasoning } = extractResponse(completion);
    const usage = extractUsage(completion);
    logLlmResponse(log, {
      label: params.label,
      model: endpoint.model,
      ms: Date.now() - startedAt,
      usage,
      text,
      reasoning,
    });
    return { text, usage };
  } catch (error) {
    return classifyLlmError(error, params.signal);
  }
};

/**
 * Ensures any synthetic `user` image messages emitted by incremental `recordToolResults`
 * calls do not split consecutive `role: 'tool'` replies to the same assistant turn.
 */
const normalizeChatHistory = (
  messages: readonly ChatCompletionMessageParam[],
): ChatCompletionMessageParam[] => {
  const out: ChatCompletionMessageParam[] = [];
  let i = 0;
  while (i < messages.length) {
    const msg = messages[i]!;
    if (msg.role !== 'tool') {
      out.push(msg);
      i++;
      continue;
    }
    const toolRun: ChatCompletionMessageParam[] = [];
    const deferredUsers: ChatCompletionMessageParam[] = [];
    while (i < messages.length) {
      const cur = messages[i]!;
      if (cur.role === 'tool') {
        toolRun.push(cur);
        i++;
      } else if (cur.role === 'user' && messages[i + 1]?.role === 'tool') {
        deferredUsers.push(cur);
        i++;
      } else {
        break;
      }
    }
    out.push(...toolRun, ...deferredUsers);
  }
  return out;
};

export const createOpenAiChatConversation = (
  endpoint: OpenAiChatEndpoint,
  params: CreateLlmConversationParams,
): LlmConversation => {
  const dumpCtx: DumpContext = {};
  const client = buildClient(endpoint, dumpCtx);
  const log = params.logger.withContext('llm:chat');

  const history: ChatCompletionMessageParam[] = (params.initialChunks ?? []).map(
    raw => JSON.parse(raw) as ChatCompletionMessageParam,
  );
  const pendingChunks: string[] = [];

  const pushMessage = (msg: ChatCompletionMessageParam): void => {
    history.push(msg);
    pendingChunks.push(JSON.stringify(msg));
  };

  return {
    async recordToolResults(results: readonly ToolResult[]): Promise<void> {
      const toolMsgs: ChatCompletionMessageParam[] = [];
      const extraUserImages: ChatCompletionContentPart[] = [];
      for (const result of results) {
        const msgs = await toolResultToMessages(result, endpoint.images);
        toolMsgs.push(msgs[0]!);
        const imgMsg = msgs[1];
        if (imgMsg?.role === 'user' && Array.isArray(imgMsg.content))
          extraUserImages.push(...imgMsg.content);
      }
      for (const msg of toolMsgs) pushMessage(msg);
      if (extraUserImages.length > 0)
        pushMessage({ role: 'user', content: extraUserImages });
    },

    async step(stepParams: LlmStepParams): Promise<LlmStepResult> {
      const userMsg = stepParams.userPrompt ? await envelopeToUserMessage(stepParams.userPrompt, endpoint.images) : undefined;
      const messages = normalizeChatHistory(userMsg ? [...history, userMsg] : history);

      const request = buildRequest({
        endpoint,
        system: params.system,
        messages,
        tools: stepParams.tools,
        promptCacheKey: params.promptCacheKey,
      });

      dumpCtx.dumpId = stepParams.dumpId;
      const startedAt = Date.now();
      log.withFields({ label: stepParams.label, model: endpoint.model, messages: messages.length }).debug('Stepping Chat Completions conversation');

      let completion: ChatCompletion;
      let extracted: ReturnType<typeof extractResponse>;
      try {
        completion = await client.chat.completions.create(request, { signal: stepParams.signal });
        extracted = extractResponse(completion);
      } catch (error) {
        return classifyLlmError(error, stepParams.signal);
      } finally {
        dumpCtx.dumpId = undefined;
      }

      const usage = extractUsage(completion);
      if (userMsg) pushMessage(userMsg);
      pushMessage(extracted.rawAssistantMessage);

      logLlmResponse(log, {
        label: stepParams.label,
        model: endpoint.model,
        ms: Date.now() - startedAt,
        usage,
        text: extracted.text,
        reasoning: extracted.reasoning,
        toolCalls: extracted.toolCalls,
      });
      return {
        text: extracted.text,
        ...(extracted.reasoning ? { reasoning: extracted.reasoning } : {}),
        toolCalls: extracted.toolCalls,
        usage,
      };
    },

    getState(): string | null {
      return null;
    },

    drainPendingChunks(): string[] {
      if (pendingChunks.length === 0) return [];
      const out = [...pendingChunks];
      pendingChunks.length = 0;
      return out;
    },
  };
};
