import { flattenPromptEnvelope, formatToolNotification, ProviderError } from '@cahciua/contracts';
import type {
  ContentPart,
  HostToolNotification,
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
  ChatCompletionCustomTool,
  ChatCompletionFunctionTool,
  ChatCompletionMessage,
  ChatCompletionMessageParam,
} from 'openai/resources/chat/completions/completions';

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

const partToChatContent = (part: ContentPart): ChatCompletionContentPart => {
  if (part.kind === 'text')
    return { type: 'text', text: part.text };
  return {
    type: 'image_url',
    image_url: {
      url: toDataUrl(part.data, part.mimeType),
      detail: part.detail ?? 'auto',
    },
  };
};

const envelopeToUserMessage = (envelope: PromptEnvelope): ChatCompletionMessageParam => {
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
    content: parts.map(partToChatContent),
  };
};

const toolResultToMessages = (result: ToolResult): ChatCompletionMessageParam[] => {
  const textParts: string[] = [];
  const imageParts: ChatCompletionContentPart[] = [];
  for (const part of result.content) {
    if (part.kind === 'text')
      textParts.push(part.text);
    else
      imageParts.push(partToChatContent(part));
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

const mapChatCustomFormat = (
  format: Extract<ToolSchema, { kind: 'freeform' }>['format'],
): ChatCompletionCustomTool.Custom['format'] => {
  if (!format) return undefined;
  if (format.type === 'text') return { type: 'text' };
  return {
    type: 'grammar',
    grammar: {
      syntax: format.syntax === 'regex' ? 'regex' : 'lark',
      definition: format.definition,
    },
  };
};

const mapTools = (
  tools?: readonly ToolSchema[],
): Array<ChatCompletionFunctionTool | ChatCompletionCustomTool> | undefined => {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((tool): ChatCompletionFunctionTool | ChatCompletionCustomTool => {
    if (tool.kind === 'freeform') {
      const format = mapChatCustomFormat(tool.format);
      return {
        type: 'custom',
        custom: {
          name: tool.name,
          description: tool.description,
          ...(format ? { format } : {}),
        },
      };
    }
    return {
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    };
  });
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

const sanitizeAssistantMessageForReplay = (message: ChatCompletionMessage): ChatCompletionMessageParam => {
  const copy = { ...message } as Record<string, unknown>;
  // Strip response-only fields rejected on replay while preserving provider-specific reasoning fields verbatim.
  delete copy.annotations;
  delete copy.audio;
  return copy as unknown as ChatCompletionMessageParam;
};

const extractReasoningText = (message: ChatCompletionMessage): string => {
  const record = message as unknown as Record<string, unknown>;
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
    } else if (call.type === 'custom') {
      toolCalls.push({
        callId: call.id,
        name: call.custom.name,
        args: call.custom.input,
        kind: 'freeform',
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
    messages: [envelopeToUserMessage(params.prompt)],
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
        const msgs = toolResultToMessages(result);
        toolMsgs.push(msgs[0]!);
        const imgMsg = msgs[1];
        if (imgMsg?.role === 'user' && Array.isArray(imgMsg.content))
          extraUserImages.push(...imgMsg.content);
      }
      for (const msg of toolMsgs) pushMessage(msg);
      if (extraUserImages.length > 0)
        pushMessage({ role: 'user', content: extraUserImages });
    },

    async recordToolNotifications(notifications: readonly HostToolNotification[]): Promise<void> {
      if (notifications.length === 0) return;
      pushMessage({
        role: 'user',
        content: notifications.map(formatToolNotification).join('\n\n'),
      });
    },

    async step(stepParams: LlmStepParams): Promise<LlmStepResult> {
      const userMsg = stepParams.userPrompt ? envelopeToUserMessage(stepParams.userPrompt) : undefined;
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
