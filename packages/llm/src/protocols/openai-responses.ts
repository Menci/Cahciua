import { postJson } from '../http';
import { resolveForcing } from '../tool-choice';
import { decodeDataUrlImage, extractContentParts, isRecord } from '../transcript';
import type {
  InputPart,
  LlmCallResult,
  LlmProtocol,
  LlmProtocolCallParams,
  NativeEntry,
  ToolCall,
  ToolResult,
  ToolSchema,
  TranscriptItem,
} from '../types';

interface ResponsesApiResponse {
  output: Record<string, unknown>[];
  status: 'completed' | 'failed' | 'incomplete' | 'in_progress';
  incomplete_details?: { reason: string };
  error?: { message: string };
  usage?: {
    input_tokens: number;
    output_tokens: number;
    input_tokens_details?: { cached_tokens?: number };
  };
}

const toResponsesContent = (part: InputPart): Record<string, unknown> => {
  if (part.kind === 'text') return { type: 'input_text', text: part.text };
  return {
    type: 'input_image',
    image_url: `data:${part.mimeType};base64,${part.data.toString('base64')}`,
    ...(part.detail ? { detail: part.detail } : {}),
  };
};

const requireContentBlocks = (content: unknown): unknown[] => {
  if (!Array.isArray(content)) throw new Error('Expected user message content to be an array');
  return content;
};

const toResponsesToolSchema = (tool: ToolSchema) => ({
  type: 'function' as const,
  name: tool.name,
  description: tool.description,
  parameters: tool.parameters,
  strict: false,
});

const requireFunctionCall = (entry: NativeEntry): ToolCall => {
  if (
    typeof entry.call_id !== 'string'
    || typeof entry.name !== 'string'
    || typeof entry.arguments !== 'string'
  ) {
    throw new Error('Responses API function_call entry missing string call_id, name, or arguments');
  }
  return {
    callId: entry.call_id,
    name: entry.name,
    args: entry.arguments,
  };
};

const decodeResponsesPart = (block: Record<string, unknown>): InputPart | null => {
  if (
    (block.type === 'input_text' || block.type === 'output_text')
    && typeof block.text === 'string'
    && block.text.length > 0
  ) {
    return { kind: 'text', text: block.text };
  }
  if (block.type === 'input_image') {
    if (typeof block.image_url !== 'string')
      throw new Error('Persisted Responses API input_image block missing string image_url');
    return decodeDataUrlImage(block.image_url, block.detail);
  }
  return null;
};

const extractResponsesParts = (content: unknown): InputPart[] =>
  extractContentParts(content, decodeResponsesPart);

const extractResponsesTranscript = (entries: readonly NativeEntry[]): TranscriptItem[] => {
  const items: TranscriptItem[] = [];
  for (const entry of entries) {
    if (typeof entry.type !== 'string')
      throw new Error(`Persisted Responses API entry missing string type: ${String(entry.type)}`);
    if (entry.type === 'reasoning') continue;
    if (entry.type === 'function_call') {
      const tc = requireFunctionCall(entry);
      items.push({ kind: 'tool_call', callId: tc.callId, name: tc.name, args: tc.args });
      continue;
    }
    if (entry.type === 'function_call_output') {
      if (typeof entry.call_id !== 'string')
        throw new Error('Persisted Responses API function_call_output entry missing string call_id');
      items.push({ kind: 'tool_result', callId: entry.call_id, parts: extractResponsesParts(entry.output) });
      continue;
    }
    if (entry.type === 'message') {
      if (entry.role !== 'assistant' && entry.role !== 'user')
        throw new Error(`Unexpected Responses API message role: ${String(entry.role)}`);
      const parts = extractResponsesParts(entry.content);
      if (parts.length > 0) items.push({ kind: 'message', role: entry.role, parts });
    }
  }
  return items;
};

export const openaiResponsesProtocol: LlmProtocol = {
  makeUserMessage: (parts: InputPart[]): NativeEntry => ({
    type: 'message',
    role: 'user',
    content: parts.map(toResponsesContent),
  }),

  makeToolResultEntries: (results: ToolResult[]): NativeEntry[] =>
    results.map(r => ({
      type: 'function_call_output',
      call_id: r.callId,
      output: typeof r.payload === 'string' ? r.payload : r.payload.map(toResponsesContent),
    })),

  appendUserMessage: (entries: NativeEntry[], msg: NativeEntry): NativeEntry[] => {
    const last = entries.at(-1);
    if (last?.type === 'message' && last.role === 'user') {
      return [
        ...entries.slice(0, -1),
        { ...last, content: [...requireContentBlocks(last.content), ...requireContentBlocks(msg.content)] },
      ];
    }
    return [...entries, msg];
  },

  findPendingToolCalls: (entries: NativeEntry[]): ToolCall[] => {
    const pending = new Map<string, ToolCall>();
    for (const entry of entries) {
      if (typeof entry.type !== 'string')
        throw new Error(`Persisted Responses API entry missing string type: ${String(entry.type)}`);
      if (entry.type === 'function_call') {
        const parsed = requireFunctionCall(entry);
        pending.set(parsed.callId, parsed);
      } else if (entry.type === 'function_call_output') {
        if (typeof entry.call_id !== 'string')
          throw new Error('Persisted Responses API function_call_output entry missing string call_id');
        pending.delete(entry.call_id);
      }
    }
    return [...pending.values()];
  },

  stripReasoning: (entry: NativeEntry): NativeEntry | null =>
    entry.type === 'reasoning' ? null : entry,

  countEntryImages: (entries: readonly NativeEntry[]): number => {
    let count = 0;
    for (const entry of entries) {
      const blocks = entry.type === 'message' && entry.role === 'user' && Array.isArray(entry.content)
        ? entry.content
        : entry.type === 'function_call_output' && Array.isArray(entry.output)
          ? entry.output
          : null;
      if (!blocks) continue;
      for (const block of blocks) {
        if (isRecord(block) && block.type === 'input_image') count++;
      }
    }
    return count;
  },

  extractTranscript: extractResponsesTranscript,

  call: async (params: LlmProtocolCallParams): Promise<LlmCallResult> => {
    const {
      endpoint,
      entries,
      system,
      tools,
      forceToolChoice: requestedForce,
      signal,
      log,
      label,
      dumpId,
      promptCacheKey,
    } = params;
    const forcing = resolveForcing(endpoint, requestedForce, tools);
    const wireTools = forcing.tools?.map(toResponsesToolSchema);
    const rawExtraReasoning = endpoint.extraBody?.reasoning;
    if (endpoint.reasoningEffort && rawExtraReasoning !== undefined && !isRecord(rawExtraReasoning))
      throw new Error('Responses API extraBody.reasoning must be an object when reasoningEffort is set');
    const extraReasoning = isRecord(rawExtraReasoning) ? rawExtraReasoning : undefined;

    const requestBody: Record<string, unknown> = {
      model: endpoint.model,
      input: entries,
      ...(system ? { instructions: system } : {}),
      ...(wireTools ? { tools: wireTools } : {}),
      ...(forcing.forceToolChoice && wireTools
        ? {
            tool_choice: forcing.forceToolChoice === 'any'
              ? 'required'
              : { type: 'function' as const, name: forcing.forceToolChoice.name },
          }
        : {}),
      ...(promptCacheKey && !endpoint.disablePromptCacheKey
        ? { prompt_cache_key: promptCacheKey }
        : {}),
      ...endpoint.extraBody,
      // `extraBody` may carry non-effort reasoning knobs such as a summary
      // preference, so effort is merged in rather than replacing them.
      ...(endpoint.reasoningEffort
        ? { reasoning: { ...extraReasoning, effort: endpoint.reasoningEffort } }
        : {}),
    };

    const url = `${endpoint.apiBaseUrl.replace(/\/$/, '')}/responses`;
    const json = await postJson<ResponsesApiResponse>({
      url,
      headers: {
        Authorization: `Bearer ${endpoint.apiKey}`,
      },
      body: requestBody,
      timeoutSec: endpoint.timeoutSec,
      signal,
      apiName: 'Responses API',
      dumpId,
    });

    if (json.status !== 'completed') {
      const reason = json.error?.message ?? json.incomplete_details?.reason ?? json.status;
      throw new Error(`Responses API returned ${json.status}: ${reason}`);
    }
    if (!json.usage) throw new Error('Completed Responses API result has no usage');

    const assistantItems = json.output.filter(item =>
      item.type === 'message' || item.type === 'function_call' || item.type === 'reasoning');

    const textParts: string[] = [];
    const toolCalls: ToolCall[] = [];

    for (const item of assistantItems) {
      if (item.type === 'message' && Array.isArray(item.content)) {
        for (const block of item.content) {
          if (isRecord(block) && block.type === 'output_text' && typeof block.text === 'string') {
            textParts.push(block.text);
            log.withFields({ label, text: block.text }).log('content');
          }
        }
      } else if (item.type === 'function_call') {
        const parsedCall = requireFunctionCall(item);
        toolCalls.push(parsedCall);
        let args: unknown = parsedCall.args;
        try { args = JSON.parse(parsedCall.args); } catch { /* keep raw string */ }
        log.withFields({ label, tool: parsedCall.name, args }).log('tool call');
      } else if (item.type === 'reasoning' && Array.isArray(item.summary)) {
        const reasoning = item.summary
          .filter((s): s is Record<string, unknown> & { text: string } => isRecord(s) && typeof s.text === 'string')
          .map(s => s.text)
          .join('\n');
        if (reasoning) log.withFields({ label, reasoning }).log('reasoning');
      }
    }

    return {
      entries: assistantItems,
      text: textParts.join(''),
      toolCalls,
      usage: {
        // Responses' input_tokens already includes cache hits; cached_tokens is a breakdown.
        inputTokens: json.usage.input_tokens,
        outputTokens: json.usage.output_tokens,
        cacheReadTokens: json.usage.input_tokens_details?.cached_tokens ?? 0,
        cacheWriteTokens: 0,
      },
      forceApplied: forcing.forceToolChoice != null,
    };
  },
};
