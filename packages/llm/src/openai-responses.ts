import { flattenPromptEnvelope, ProviderError } from '@cahciua/contracts';
import type {
  ContentPart,
  PromptEnvelope,
  TokenUsage,
  ToolCall,
  ToolSchema,
} from '@cahciua/contracts';
import OpenAI from 'openai';
import type {
  FunctionTool,
  Response as OpenAiResponse,
  ResponseCreateParamsNonStreaming,
  ResponseInputContent,
  ResponseInputItem,
} from 'openai/resources/responses/responses';

import {
  classifyLlmError,
  createDumpingFetch,
  DEFAULT_TIMEOUT_SEC,
  deserializeToolResult,
  logLlmResponse,
  makeTokenUsage,
  normalizeOpenAiBaseUrl,
  serializeToolResult,
  toDataUrl,
} from './shared';
import type { DumpContext, SerializedToolResult } from './shared';
import type {
  CreateLlmConversationParams,
  LlmCallParams,
  LlmCallResult,
  LlmConversation,
  LlmStepParams,
  LlmStepResult,
  OpenAiResponsesEndpoint,
  ToolResult,
} from './types';

interface StatefulResponsesState {
  previousResponseId: string | null;
  bufferedToolResults: SerializedToolResult[];
}

const isValidSerializedPart = (value: unknown): boolean => {
  if (typeof value !== 'object' || value === null) return false;
  const part = value as Record<string, unknown>;
  if (part.kind === 'text') return typeof part.text === 'string';
  if (part.kind === 'image')
    return typeof part.dataBase64 === 'string' && typeof part.mimeType === 'string';
  return false;
};

const isValidSerializedToolResult = (value: unknown): value is SerializedToolResult => {
  if (typeof value !== 'object' || value === null) return false;
  const item = value as Record<string, unknown>;
  return typeof item.callId === 'string'
    && Array.isArray(item.content)
    && item.content.every(isValidSerializedPart);
};

const parseStatefulState = (raw?: string | null): StatefulResponsesState => {
  if (!raw) return { previousResponseId: null, bufferedToolResults: [] };
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    throw new Error('Malformed persisted stateful Responses state: expected object');
  const obj = parsed as Record<string, unknown>;
  const previousResponseId = obj.previousResponseId;
  if (previousResponseId !== null && (typeof previousResponseId !== 'string' || previousResponseId.length === 0))
    throw new Error('Malformed persisted stateful Responses state: invalid previousResponseId');
  const bufferedToolResults = obj.bufferedToolResults;
  if (!Array.isArray(bufferedToolResults) || !bufferedToolResults.every(isValidSerializedToolResult))
    throw new Error('Malformed persisted stateful Responses state: invalid bufferedToolResults');
  return {
    previousResponseId,
    bufferedToolResults: [...bufferedToolResults],
  };
};

const partToResponsesContent = (part: ContentPart): ResponseInputContent => {
  if (part.kind === 'text')
    return { type: 'input_text', text: part.text };
  return {
    type: 'input_image',
    image_url: toDataUrl(part.data, part.mimeType),
    detail: part.detail ?? 'auto',
  };
};

const envelopeToUserItem = (envelope: PromptEnvelope): ResponseInputItem => {
  const parts = flattenPromptEnvelope(envelope);
  const content: ResponseInputContent[] = parts.length > 0
    ? parts.map(partToResponsesContent)
    : [{ type: 'input_text', text: '' }];
  return {
    type: 'message',
    role: 'user',
    content,
  };
};

const toolResultToInputItem = (result: ToolResult): ResponseInputItem.FunctionCallOutput => {
  const hasImage = result.content.some(part => part.kind === 'image');
  if (!hasImage) {
    const text = result.content
      .filter((p): p is Extract<ContentPart, { kind: 'text' }> => p.kind === 'text')
      .map(p => p.text)
      .join('');
    return {
      type: 'function_call_output',
      call_id: result.callId,
      output: text,
    };
  }
  return {
    type: 'function_call_output',
    call_id: result.callId,
    output: result.content.map(part =>
      part.kind === 'text'
        ? { type: 'input_text' as const, text: part.text }
        : {
            type: 'input_image' as const,
            image_url: toDataUrl(part.data, part.mimeType),
            detail: part.detail ?? 'auto',
          }),
  };
};

const mapTools = (tools?: readonly ToolSchema[]): FunctionTool[] | undefined => {
  if (!tools || tools.length === 0) return undefined;
  return tools.map(tool => ({
    type: 'function',
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    strict: false,
  }));
};

const mapReasoning = (endpoint: OpenAiResponsesEndpoint): ResponseCreateParamsNonStreaming['reasoning'] => {
  if (!endpoint.reasoning) return undefined;
  const out: NonNullable<ResponseCreateParamsNonStreaming['reasoning']> = {};
  if (endpoint.reasoning.effort !== undefined)
    out.effort = endpoint.reasoning.effort as NonNullable<typeof out.effort>;
  if (endpoint.reasoning.summary !== undefined)
    out.summary = endpoint.reasoning.summary;
  return Object.keys(out).length > 0 ? out : undefined;
};

const extractUsage = (response: OpenAiResponse): TokenUsage => {
  const usage = response.usage;
  if (!usage) return makeTokenUsage(0, 0, 0, 0);
  return makeTokenUsage(
    usage.input_tokens,
    usage.output_tokens,
    usage.input_tokens_details?.cached_tokens ?? 0,
    0,
  );
};

const assertCompletedResponse = (response: OpenAiResponse): void => {
  if (response.status === undefined || response.status === 'completed') return;

  if (response.status === 'failed') {
    const code = response.error?.code;
    const message = response.error?.message ?? 'OpenAI Responses returned status=failed';
    if (code === 'rate_limit_exceeded')
      throw new ProviderError('rate_limited', message);
    if (code === 'server_error')
      throw new ProviderError('transient', message);
    if (code === 'invalid_prompt' || code === 'invalid_image' || code === 'invalid_image_format' || code === 'unsupported_image_media_type' || code === 'image_too_large')
      throw new ProviderError('payload_rejected', message);
    throw new ProviderError('fatal', code ? `${code}: ${message}` : message);
  }

  if (response.status === 'incomplete') {
    const reason = response.incomplete_details?.reason;
    if (reason === 'content_filter')
      throw new ProviderError('payload_rejected', 'OpenAI Responses output blocked by content_filter');
    if (reason === 'max_output_tokens')
      throw new ProviderError('context_overflow', 'OpenAI Responses output truncated at max_output_tokens');
    throw new ProviderError('fatal', `OpenAI Responses incomplete (${reason ?? 'unknown'})`);
  }

  if (response.status === 'cancelled')
    throw new ProviderError('aborted', 'OpenAI Responses request cancelled');

  throw new ProviderError('transient', `OpenAI Responses returned unexpected status "${response.status}"`);
};

// Under `store: false`, OpenAI rejects replayed output items that still carry
// server-assigned `id`s (`rs_...`, `msg_...`, `fc_...`) with 404. Strip only `id`
// while preserving `encrypted_content`, `summary`, `call_id`, `content`, etc.
const sanitizeStatelessOutputItem = (item: unknown): ResponseInputItem => {
  if (typeof item !== 'object' || item === null) return item as ResponseInputItem;
  const copy = { ...(item as Record<string, unknown>) };
  delete copy.id;
  return copy as unknown as ResponseInputItem;
};

const extractResponse = (response: OpenAiResponse): { text: string; reasoning: string; toolCalls: ToolCall[] } => {
  assertCompletedResponse(response);
  const textParts: string[] = [];
  const reasoningParts: string[] = [];
  const toolCalls: ToolCall[] = [];
  for (const item of response.output) {
    if (item.type === 'message') {
      for (const content of item.content) {
        if (content.type === 'output_text') textParts.push(content.text);
      }
    } else if (item.type === 'reasoning') {
      for (const s of item.summary) {
        if (s.type === 'summary_text' && s.text) reasoningParts.push(s.text);
      }
    } else if (item.type === 'function_call') {
      toolCalls.push({
        callId: item.call_id,
        name: item.name,
        args: item.arguments,
      });
    }
  }
  return {
    text: textParts.length > 0 ? textParts.join('') : (response.output_text ?? ''),
    reasoning: reasoningParts.join('\n'),
    toolCalls,
  };
};

const buildClient = (endpoint: OpenAiResponsesEndpoint, dumpCtx: DumpContext): OpenAI =>
  new OpenAI({
    apiKey: endpoint.apiKey,
    baseURL: normalizeOpenAiBaseUrl(endpoint.apiBaseUrl),
    maxRetries: 0,
    timeout: (endpoint.timeoutSec ?? DEFAULT_TIMEOUT_SEC) * 1000,
    fetch: createDumpingFetch(dumpCtx),
  });

const buildRequest = (params: {
  endpoint: OpenAiResponsesEndpoint;
  system: string;
  input: ResponseInputItem[];
  store: boolean;
  includeEncryptedReasoning?: boolean;
  previousResponseId?: string | null;
  tools?: readonly ToolSchema[];
  promptCacheKey?: string;
}): ResponseCreateParamsNonStreaming => {
  const mappedTools = mapTools(params.tools);
  const reasoning = mapReasoning(params.endpoint);
  const includeCacheKey = params.endpoint.enablePromptCacheKey !== false && params.promptCacheKey;

  return {
    model: params.endpoint.model,
    instructions: params.system,
    input: params.input,
    store: params.store,
    ...(params.previousResponseId ? { previous_response_id: params.previousResponseId } : {}),
    ...(mappedTools ? { tools: mappedTools } : {}),
    ...(reasoning ? { reasoning } : {}),
    ...(params.includeEncryptedReasoning && params.endpoint.reasoning !== undefined
      ? { include: ['reasoning.encrypted_content'] }
      : {}),
    ...(includeCacheKey ? { prompt_cache_key: params.promptCacheKey } : {}),
  };
};

export const callOpenAiResponses = async (
  endpoint: OpenAiResponsesEndpoint,
  params: LlmCallParams,
): Promise<LlmCallResult> => {
  const dumpCtx: DumpContext = { dumpId: params.dumpId };
  const client = buildClient(endpoint, dumpCtx);
  const request = buildRequest({
    endpoint,
    system: params.system,
    input: [envelopeToUserItem(params.prompt)],
    store: false,
    promptCacheKey: params.promptCacheKey,
  });

  const log = params.logger.withContext('llm:responses');
  const startedAt = Date.now();
  log.withFields({ label: params.label, model: endpoint.model }).debug('Calling OpenAI Responses (stateless)');

  try {
    const response = await client.responses.create(request, { signal: params.signal });
    const { text, reasoning } = extractResponse(response);
    const usage = extractUsage(response);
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

export const createOpenAiResponsesConversation = (
  endpoint: OpenAiResponsesEndpoint,
  params: CreateLlmConversationParams,
): LlmConversation => {
  const stateful = endpoint.stateful !== false;
  const dumpCtx: DumpContext = {};
  const client = buildClient(endpoint, dumpCtx);
  const log = params.logger.withContext(stateful ? 'llm:responses:stateful' : 'llm:responses:stateless');

  if (stateful) {
    const state = parseStatefulState(params.state);

    return {
      recordToolResults(results: readonly ToolResult[]): void {
        for (const result of results)
          state.bufferedToolResults.push(serializeToolResult(result));
      },

      async step(stepParams: LlmStepParams): Promise<LlmStepResult> {
        const input: ResponseInputItem[] = state.bufferedToolResults
          .map(deserializeToolResult)
          .map(toolResultToInputItem);

        if (stepParams.userPrompt)
          input.push(envelopeToUserItem(stepParams.userPrompt));

        const request = buildRequest({
          endpoint,
          system: params.system,
          input,
          store: true,
          previousResponseId: state.previousResponseId,
          tools: stepParams.tools,
          promptCacheKey: params.promptCacheKey,
        });

        dumpCtx.dumpId = stepParams.dumpId;
        const startedAt = Date.now();
        log.withFields({
          label: stepParams.label,
          model: endpoint.model,
          hasPreviousResponse: state.previousResponseId !== null,
          inputItems: input.length,
        }).debug('Stepping stateful Responses conversation');

        let response: OpenAiResponse;
        try {
          response = await client.responses.create(request, { signal: stepParams.signal });
        } catch (error) {
          return classifyLlmError(error, stepParams.signal);
        } finally {
          dumpCtx.dumpId = undefined;
        }

        const { text, reasoning, toolCalls } = extractResponse(response);
        const usage = extractUsage(response);
        state.previousResponseId = response.id;
        state.bufferedToolResults.length = 0;

        logLlmResponse(log, {
          label: stepParams.label,
          model: endpoint.model,
          ms: Date.now() - startedAt,
          usage,
          text,
          reasoning,
          toolCalls,
        });
        return { text, toolCalls, usage };
      },

      getState(): string | null {
        if (state.previousResponseId === null && state.bufferedToolResults.length === 0)
          return null;
        return JSON.stringify(state);
      },

      drainPendingChunks(): string[] {
        return [];
      },
    };
  }

  // Stateless replay mode (`store: false` + `reasoning.encrypted_content`).
  const history: ResponseInputItem[] = (params.initialChunks ?? []).map(raw => JSON.parse(raw) as ResponseInputItem);
  const pendingChunks: string[] = [];

  const pushItem = (item: ResponseInputItem): void => {
    history.push(item);
    pendingChunks.push(JSON.stringify(item));
  };

  return {
    recordToolResults(results: readonly ToolResult[]): void {
      for (const result of results)
        pushItem(toolResultToInputItem(result));
    },

    async step(stepParams: LlmStepParams): Promise<LlmStepResult> {
      const userItem = stepParams.userPrompt ? envelopeToUserItem(stepParams.userPrompt) : undefined;
      const input = userItem ? [...history, userItem] : [...history];

      const request = buildRequest({
        endpoint,
        system: params.system,
        input,
        store: false,
        includeEncryptedReasoning: true,
        tools: stepParams.tools,
        promptCacheKey: params.promptCacheKey,
      });

      dumpCtx.dumpId = stepParams.dumpId;
      const startedAt = Date.now();
      log.withFields({ label: stepParams.label, model: endpoint.model, inputItems: input.length }).debug('Stepping stateless Responses conversation');

      let response: OpenAiResponse;
      try {
        response = await client.responses.create(request, { signal: stepParams.signal });
      } catch (error) {
        return classifyLlmError(error, stepParams.signal);
      } finally {
        dumpCtx.dumpId = undefined;
      }

      const { text, reasoning, toolCalls } = extractResponse(response);
      const usage = extractUsage(response);
      if (userItem) pushItem(userItem);
      // Persist output items (without server-only `id`s) so encrypted reasoning items echo faithfully.
      for (const outputItem of response.output)
        pushItem(sanitizeStatelessOutputItem(outputItem));

      logLlmResponse(log, {
        label: stepParams.label,
        model: endpoint.model,
        ms: Date.now() - startedAt,
        usage,
        text,
        reasoning,
        toolCalls,
      });
      return { text, toolCalls, usage };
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
