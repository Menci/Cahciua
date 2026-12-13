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

interface ChatCompletionsResponse {
  choices: Array<{ finish_reason: string; message: Record<string, unknown> }>;
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    // OpenAI nests cached_tokens under prompt_tokens_details; DeepSeek uses prompt_cache_hit_tokens.
    prompt_tokens_details?: { cached_tokens?: number };
    prompt_cache_hit_tokens?: number;
  };
}

const REASONING_KEYS = new Set([
  'reasoning',
  'reasoning_content',
  'reasoning_text',
  'reasoning_details',
  'reasoning_opaque',
]);

const isThinkingBlock = (block: unknown): boolean =>
  isRecord(block) && (block.type === 'thinking' || block.type === 'redacted_thinking');

const toChatContent = (part: InputPart): Record<string, unknown> => {
  if (part.kind === 'text') return { type: 'text', text: part.text };
  return {
    type: 'image_url',
    image_url: {
      url: `data:${part.mimeType};base64,${part.data.toString('base64')}`,
      ...(part.detail ? { detail: part.detail } : {}),
    },
  };
};

const requireContentBlocks = (content: unknown): unknown[] => {
  if (!Array.isArray(content)) throw new Error('Expected user message content to be an array');
  return content;
};

const toChatToolSchema = (tool: ToolSchema) => ({
  type: 'function' as const,
  function: {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  },
});

const countImages = (entries: NativeEntry[]): number => {
  let count = 0;
  for (const entry of entries) {
    if (entry.role !== 'user' || !Array.isArray(entry.content)) continue;
    for (const block of entry.content) {
      if (isRecord(block) && block.type === 'image_url') count++;
    }
  }
  return count;
};

const trimImages = (entries: NativeEntry[], maxImages: number): NativeEntry[] => {
  let toDrop = countImages(entries) - maxImages;
  if (toDrop <= 0) return entries;

  return entries.map(entry => {
    if (toDrop <= 0 || entry.role !== 'user' || !Array.isArray(entry.content)) return entry;

    const kept: unknown[] = [];
    for (const block of entry.content) {
      if (isRecord(block) && block.type === 'image_url' && toDrop > 0) {
        toDrop--;
      } else {
        kept.push(block);
      }
    }
    if (kept.length === entry.content.length) return entry;
    return {
      ...entry,
      content: kept.length > 0 ? kept : [{ type: 'text', text: '[image removed]' }],
    };
  });
};

const extractAssistantText = (content: unknown): string => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block): block is Record<string, unknown> & { text: string } =>
      isRecord(block) && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('');
};

export const openaiChatProtocol: LlmProtocol = {
  makeUserMessage: (parts: InputPart[]): NativeEntry => ({
    role: 'user',
    content: parts.map(toChatContent),
  }),

  makeToolResultEntries: (results: ToolResult[]): NativeEntry[] => {
    const toolMessages: NativeEntry[] = [];
    const hoistedMessages: NativeEntry[] = [];

    // OpenAI Chat Completions rejects images inside `role: 'tool'` messages.
    // Emit all tool messages first and hoist images into trailing user messages
    // so turn-based gateways keep parallel tool calls paired with their responses.
    for (const r of results) {
      if (typeof r.payload === 'string') {
        toolMessages.push({
          role: 'tool',
          tool_call_id: r.callId,
          content: r.payload,
        });
        continue;
      }

      const textParts = r.payload.filter((p): p is Extract<InputPart, { kind: 'text' }> => p.kind === 'text');
      const imageParts = r.payload.filter((p): p is Extract<InputPart, { kind: 'image' }> => p.kind === 'image');
      const hoistedImages = imageParts.map(toChatContent);
      const text = textParts.map(p => p.text).join('\n');
      const content = hoistedImages.length > 0 && text.length === 0
        ? `[Refer to the image below for tool result ${r.callId}]`
        : text;

      toolMessages.push({
        role: 'tool',
        tool_call_id: r.callId,
        content,
      });

      if (hoistedImages.length > 0) {
        hoistedMessages.push({
          role: 'user',
          content: [
            { type: 'text', text: `(Images from tool result ${r.callId}:)` },
            ...hoistedImages,
          ],
        });
      }
    }

    return [...toolMessages, ...hoistedMessages];
  },

  appendUserMessage: (entries: NativeEntry[], msg: NativeEntry): NativeEntry[] => {
    const last = entries.at(-1);
    if (last?.role === 'user') {
      return [
        ...entries.slice(0, -1),
        { ...last, content: [...requireContentBlocks(last.content), ...requireContentBlocks(msg.content)] },
      ];
    }
    return [...entries, msg];
  },

  stripReasoning: (entry: NativeEntry): NativeEntry | null => {
    if (entry.role !== 'assistant') return entry;

    const cleaned: NativeEntry = {};
    for (const [key, value] of Object.entries(entry)) {
      if (!REASONING_KEYS.has(key)) cleaned[key] = value;
    }

    if (Array.isArray(cleaned.content)) {
      const filtered = cleaned.content.filter(block => !isThinkingBlock(block));
      cleaned.content = filtered.length > 0 ? filtered : null;
    }

    const hasContent = (typeof cleaned.content === 'string' && cleaned.content.length > 0)
      || (Array.isArray(cleaned.content) && cleaned.content.length > 0);
    const hasToolCalls = Array.isArray(cleaned.tool_calls) && cleaned.tool_calls.length > 0;

    if (!hasContent && !hasToolCalls) return null;
    return cleaned;
  },

  call: async (params: LlmProtocolCallParams): Promise<LlmCallResult> => {
    const { endpoint, entries, system, tools, forceToolChoice: requestedForce, signal, log, label, dumpId } = params;
    const forcing = resolveForcing(endpoint, requestedForce, tools);
    const prepared = endpoint.maxImagesAllowed != null
      ? trimImages(entries, endpoint.maxImagesAllowed)
      : entries;
    const wireTools = forcing.tools?.map(toChatToolSchema);

    const requestBody: Record<string, unknown> = {
      model: endpoint.model,
      messages: [
        ...(system ? [{ role: 'system', content: system }] : []),
        ...prepared,
      ],
      ...(wireTools ? { tools: wireTools } : {}),
      ...(endpoint.reasoningEffort ? { reasoning_effort: endpoint.reasoningEffort } : {}),
      ...(forcing.forceToolChoice && wireTools
        ? {
            tool_choice: forcing.forceToolChoice === 'any'
              ? 'required'
              : { type: 'function' as const, function: { name: forcing.forceToolChoice.name } },
          }
        : {}),
      ...endpoint.extraBody,
    };

    const url = `${endpoint.apiBaseUrl.replace(/\/$/, '')}/chat/completions`;
    const json = await postJson<ChatCompletionsResponse>({
      url,
      headers: {
        Authorization: `Bearer ${endpoint.apiKey}`,
      },
      body: requestBody,
      timeoutSec: endpoint.timeoutSec,
      signal,
      apiName: 'Chat Completions API',
      dumpId,
    });

    const choice = json.choices[0];
    if (!choice) throw new Error('Chat Completions response contained no choices');

    const msg = choice.message;
    const text = extractAssistantText(msg.content);
    if (text) log.withFields({ label, text }).log('content');

    const reasoning = [msg.reasoning_text, msg.reasoning_content, msg.reasoning].find(
      (v): v is string => typeof v === 'string' && v.length > 0,
    );
    if (reasoning) log.withFields({ label, reasoning }).log('reasoning');

    const toolCalls: ToolCall[] = [];
    if (Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        if (
          isRecord(tc)
          && typeof tc.id === 'string'
          && isRecord(tc.function)
          && typeof tc.function.name === 'string'
          && typeof tc.function.arguments === 'string'
        ) {
          toolCalls.push({
            callId: tc.id,
            name: tc.function.name,
            args: tc.function.arguments,
          });
          let args: unknown = tc.function.arguments;
          try { args = JSON.parse(tc.function.arguments); } catch { /* keep raw string */ }
          log.withFields({ label, tool: tc.function.name, args }).log('tool call');
        }
      }
    }

    const cacheReadTokens = json.usage.prompt_tokens_details?.cached_tokens
      ?? json.usage.prompt_cache_hit_tokens
      ?? 0;

    return {
      entries: [msg],
      text,
      toolCalls,
      usage: {
        // OpenAI's prompt_tokens already includes cache hits; cached_tokens is a subset.
        inputTokens: json.usage.prompt_tokens,
        outputTokens: json.usage.completion_tokens,
        cacheReadTokens,
        cacheWriteTokens: 0,
      },
      forceApplied: forcing.forceToolChoice != null,
    };
  },
};
