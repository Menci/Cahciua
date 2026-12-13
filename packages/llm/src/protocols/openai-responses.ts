import { postJson } from '../http';
import { resolveForcing } from '../tool-choice';
import type {
  InputPart,
  LlmCallResult,
  LlmProtocol,
  LlmProtocolCallParams,
  NativeEntry,
  ToolCall,
  ToolResult,
  ToolSchema,
} from '../types';

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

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

const getImageSlot = (
  entry: NativeEntry,
): { field: 'content' | 'output'; blocks: unknown[]; emptyFallback: unknown } | null => {
  if (entry.type === 'message' && entry.role === 'user' && Array.isArray(entry.content)) {
    return {
      field: 'content',
      blocks: entry.content,
      emptyFallback: [{ type: 'input_text', text: '[image removed]' }],
    };
  }
  if (entry.type === 'function_call_output' && Array.isArray(entry.output)) {
    return {
      field: 'output',
      blocks: entry.output,
      emptyFallback: '[image removed]',
    };
  }
  return null;
};

const countImages = (entries: NativeEntry[]): number => {
  let count = 0;
  for (const entry of entries) {
    const slot = getImageSlot(entry);
    if (!slot) continue;
    for (const block of slot.blocks) {
      if (isRecord(block) && block.type === 'input_image') count++;
    }
  }
  return count;
};

const trimImages = (entries: NativeEntry[], maxImages: number): NativeEntry[] => {
  let toDrop = countImages(entries) - maxImages;
  if (toDrop <= 0) return entries;

  return entries.map(entry => {
    if (toDrop <= 0) return entry;
    const slot = getImageSlot(entry);
    if (!slot) return entry;

    const kept: unknown[] = [];
    for (const block of slot.blocks) {
      if (isRecord(block) && block.type === 'input_image' && toDrop > 0) {
        toDrop--;
      } else {
        kept.push(block);
      }
    }
    if (kept.length === slot.blocks.length) return entry;
    return {
      ...entry,
      [slot.field]: kept.length > 0 ? kept : slot.emptyFallback,
    };
  });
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

  stripReasoning: (entry: NativeEntry): NativeEntry | null =>
    entry.type === 'reasoning' ? null : entry,

  call: async (params: LlmProtocolCallParams): Promise<LlmCallResult> => {
    const { endpoint, entries, system, tools, forceToolChoice: requestedForce, signal, log, label, dumpId } = params;
    const forcing = resolveForcing(endpoint, requestedForce, tools);
    const prepared = endpoint.maxImagesAllowed != null
      ? trimImages(entries, endpoint.maxImagesAllowed)
      : entries;
    const wireTools = forcing.tools?.map(toResponsesToolSchema);
    const rawExtraReasoning = endpoint.extraBody?.reasoning;
    if (endpoint.reasoningEffort && rawExtraReasoning !== undefined && !isRecord(rawExtraReasoning))
      throw new Error('Responses API extraBody.reasoning must be an object when reasoningEffort is set');
    const extraReasoning = isRecord(rawExtraReasoning) ? rawExtraReasoning : undefined;

    const requestBody: Record<string, unknown> = {
      model: endpoint.model,
      input: prepared,
      ...(system ? { instructions: system } : {}),
      ...(wireTools ? { tools: wireTools } : {}),
      ...(forcing.forceToolChoice && wireTools
        ? {
            tool_choice: forcing.forceToolChoice === 'any'
              ? 'required'
              : { type: 'function' as const, name: forcing.forceToolChoice.name },
          }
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
      } else if (
        item.type === 'function_call'
        && typeof item.call_id === 'string'
        && typeof item.name === 'string'
        && typeof item.arguments === 'string'
      ) {
        toolCalls.push({
          callId: item.call_id,
          name: item.name,
          args: item.arguments,
        });
        let args: unknown = item.arguments;
        try { args = JSON.parse(item.arguments); } catch { /* keep raw string */ }
        log.withFields({ label, tool: item.name, args }).log('tool call');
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
