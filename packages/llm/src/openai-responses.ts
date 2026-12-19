import { flattenPromptEnvelope, formatToolNotification, isProviderError, ProviderError } from '@cahciua/contracts';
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
  CustomTool,
  FunctionTool,
  Response as OpenAiResponse,
  ResponseCreateParamsNonStreaming,
  ResponseCustomToolCallOutput,
  ResponseInputContent,
  ResponseInputItem,
  ResponseOutputItem,
} from 'openai/resources/responses/responses';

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
  OpenAiResponsesEndpoint,
  ToolResult,
} from './types';

interface ResponsesState {
  previousResponseId: string | null;
  syncedHistoryCount: number;
}

const parseResponsesState = (raw: string | null | undefined, historyLength: number): ResponsesState => {
  if (!raw) return { previousResponseId: null, syncedHistoryCount: 0 };
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    throw new Error('Malformed persisted Responses state: expected object');
  const obj = parsed as Record<string, unknown>;
  const previousResponseId = obj.previousResponseId;
  if (previousResponseId !== null && (typeof previousResponseId !== 'string' || previousResponseId.length === 0))
    throw new Error('Malformed persisted Responses state: invalid previousResponseId');
  const syncedHistoryCount = obj.syncedHistoryCount;
  if (
    typeof syncedHistoryCount !== 'number'
    || !Number.isInteger(syncedHistoryCount)
    || syncedHistoryCount < 0
    || syncedHistoryCount > historyLength
  ) {
    throw new Error('Malformed persisted Responses state: invalid syncedHistoryCount');
  }
  return { previousResponseId, syncedHistoryCount };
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

const toolResultToInputItem = (
  result: ToolResult,
  isCustomCall: boolean,
): ResponseInputItem.FunctionCallOutput | ResponseCustomToolCallOutput => {
  const hasImage = result.content.some(part => part.kind === 'image');
  const output = !hasImage
    ? result.content
        .filter((p): p is Extract<ContentPart, { kind: 'text' }> => p.kind === 'text')
        .map(p => p.text)
        .join('')
    : result.content.map(partToResponsesContent);

  if (isCustomCall) {
    return {
      type: 'custom_tool_call_output',
      call_id: result.callId,
      output,
    };
  }
  return {
    type: 'function_call_output',
    call_id: result.callId,
    output,
  };
};

const mapCustomToolFormat = (
  format: Extract<ToolSchema, { kind: 'freeform' }>['format'],
): CustomTool['format'] => {
  if (!format) return undefined;
  if (format.type === 'text') return { type: 'text' };
  return {
    type: 'grammar',
    syntax: format.syntax === 'regex' ? 'regex' : 'lark',
    definition: format.definition,
  };
};

const mapTools = (tools?: readonly ToolSchema[]): Array<FunctionTool | CustomTool> | undefined => {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((tool): FunctionTool | CustomTool => {
    if (tool.kind === 'freeform') {
      const format = mapCustomToolFormat(tool.format);
      return {
        type: 'custom',
        name: tool.name,
        description: tool.description,
        ...(format ? { format } : {}),
      };
    }
    return {
      type: 'function',
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      strict: false,
    };
  });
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
const sanitizeStatelessOutputItem = (item: ResponseOutputItem): ResponseInputItem => {
  const copy = { ...item } as Record<string, unknown>;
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
    } else if (item.type === 'custom_tool_call') {
      toolCalls.push({
        callId: item.call_id,
        name: item.name,
        args: item.input,
        kind: 'freeform',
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
  const useStateful = endpoint.stateful !== false;
  const dumpCtx: DumpContext = {};
  const client = buildClient(endpoint, dumpCtx);
  const log = params.logger.withContext('llm:responses');

  const history: ResponseInputItem[] = (params.initialChunks ?? []).map(raw => JSON.parse(raw) as ResponseInputItem);
  const customCallIds = new Set<string>();
  for (const item of history) {
    if (item.type === 'custom_tool_call') customCallIds.add(item.call_id);
  }
  const state = parseResponsesState(params.state, history.length);
  const pendingChunks: string[] = [];

  const pushItem = (item: ResponseInputItem): void => {
    if (item.type === 'custom_tool_call') customCallIds.add(item.call_id);
    history.push(item);
    pendingChunks.push(JSON.stringify(item));
  };

  const sendRequest = async (opts: {
    input: ResponseInputItem[];
    store: boolean;
    previousResponseId?: string | null;
    tools?: readonly ToolSchema[];
    signal?: AbortSignal;
    dumpId?: string;
  }): Promise<OpenAiResponse> => {
    const request = buildRequest({
      endpoint,
      system: params.system,
      input: opts.input,
      store: opts.store,
      includeEncryptedReasoning: true,
      previousResponseId: opts.previousResponseId,
      tools: opts.tools,
      promptCacheKey: params.promptCacheKey,
    });
    dumpCtx.dumpId = opts.dumpId;
    try {
      return await client.responses.create(request, { signal: opts.signal });
    } catch (error) {
      return classifyLlmError(error, opts.signal);
    } finally {
      dumpCtx.dumpId = undefined;
    }
  };

  return {
    async recordToolResults(results: readonly ToolResult[]): Promise<void> {
      for (const result of results)
        pushItem(toolResultToInputItem(result, customCallIds.has(result.callId)));
    },

    async recordToolNotifications(notifications: readonly HostToolNotification[]): Promise<void> {
      // Emit notifications as user input items rather than duplicate `custom_tool_call_output` items
      // sharing the same `call_id`: Responses translation proxies (e.g. Responses -> Chat/DeepSeek)
      // reject a second tool output for an already-answered `call_id` with HTTP 400, and cross-reseed
      // cells may reference a `call_id` absent from the reseeded history.
      for (const notification of notifications) {
        pushItem({
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: formatToolNotification(notification) }],
        });
      }
    },

    async step(stepParams: LlmStepParams): Promise<LlmStepResult> {
      const userItem = stepParams.userPrompt ? envelopeToUserItem(stepParams.userPrompt) : undefined;
      const fullInput = userItem ? [...history, userItem] : [...history];
      const startedAt = Date.now();

      let response: OpenAiResponse;
      if (useStateful && state.previousResponseId !== null) {
        const deltaInput = userItem
          ? [...history.slice(state.syncedHistoryCount), userItem]
          : history.slice(state.syncedHistoryCount);
        log.withFields({
          label: stepParams.label,
          model: endpoint.model,
          previousResponseId: state.previousResponseId,
          inputItems: deltaInput.length,
        }).debug('Stepping Responses conversation (stateful)');

        try {
          response = await sendRequest({
            input: deltaInput,
            store: true,
            previousResponseId: state.previousResponseId,
            tools: stepParams.tools,
            signal: stepParams.signal,
            dumpId: stepParams.dumpId,
          });
        } catch (error) {
          if (!isProviderError(error, 'session_not_found')) throw error;
          log.withFields({
            label: stepParams.label,
            model: endpoint.model,
            previousResponseId: state.previousResponseId,
            inputItems: fullInput.length,
          }).warn('Previous response not found; falling back to full replay for this step');
          response = await sendRequest({
            input: fullInput,
            store: true,
            tools: stepParams.tools,
            signal: stepParams.signal,
            dumpId: stepParams.dumpId ? `${stepParams.dumpId}-fallback` : undefined,
          });
        }
      } else {
        log.withFields({
          label: stepParams.label,
          model: endpoint.model,
          stateful: useStateful,
          inputItems: fullInput.length,
        }).debug('Stepping Responses conversation');

        response = await sendRequest({
          input: fullInput,
          store: useStateful,
          tools: stepParams.tools,
          signal: stepParams.signal,
          dumpId: stepParams.dumpId,
        });
      }

      const { text, reasoning, toolCalls } = extractResponse(response);
      const usage = extractUsage(response);
      if (userItem) pushItem(userItem);
      // Always retain sanitized output items locally so toggling `stateful` or falling back on
      // `previous_response_id` expiry replays full history (including encrypted reasoning) seamlessly.
      for (const outputItem of response.output)
        pushItem(sanitizeStatelessOutputItem(outputItem));
      state.previousResponseId = response.id.length > 0 ? response.id : null;
      state.syncedHistoryCount = history.length;

      logLlmResponse(log, {
        label: stepParams.label,
        model: endpoint.model,
        ms: Date.now() - startedAt,
        usage,
        text,
        reasoning,
        toolCalls,
      });
      return { text, ...(reasoning ? { reasoning } : {}), toolCalls, usage };
    },

    getState(): string | null {
      if (state.previousResponseId === null) return null;
      return JSON.stringify(state);
    },

    drainPendingChunks(): string[] {
      if (pendingChunks.length === 0) return [];
      const out = [...pendingChunks];
      pendingChunks.length = 0;
      return out;
    },
  };
};
