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

const extractAssistantText = (content: unknown): string => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block): block is Record<string, unknown> & { text: string } =>
      isRecord(block) && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('');
};

const coalesceUserEntries = (entries: NativeEntry[]): NativeEntry[] => {
  const out: NativeEntry[] = [];
  for (const entry of entries) {
    const prev = out.at(-1);
    if (prev?.role === 'user' && entry.role === 'user') {
      out[out.length - 1] = {
        ...prev,
        content: [...requireContentBlocks(prev.content), ...requireContentBlocks(entry.content)],
      };
      continue;
    }
    out.push(entry);
  }
  return out;
};

const parseChatToolCall = (tc: unknown): ToolCall => {
  if (
    !isRecord(tc)
    || typeof tc.id !== 'string'
    || !isRecord(tc.function)
    || typeof tc.function.name !== 'string'
    || typeof tc.function.arguments !== 'string'
  ) {
    throw new Error('Invalid Chat Completions tool_calls item: missing string id, function.name, or function.arguments');
  }
  return {
    callId: tc.id,
    name: tc.function.name,
    args: tc.function.arguments,
  };
};

/**
 * Chat Completions requires all `role: 'tool'` responses contiguously after
 * their `assistant` `tool_calls` message; per-tool persistence can interleave
 * hoisted image `role: 'user'` entries between sibling tool calls.
 */
const normalizeChatEntries = (entries: NativeEntry[]): NativeEntry[] => {
  const out: NativeEntry[] = [];
  let i = 0;
  while (i < entries.length) {
    const entry = entries[i]!;
    if (entry.role === 'assistant' && Array.isArray(entry.tool_calls) && entry.tool_calls.length > 0) {
      out.push(entry);
      const toolEntries: NativeEntry[] = [];
      const userEntries: NativeEntry[] = [];
      let j = i + 1;
      while (j < entries.length) {
        const next = entries[j]!;
        if (next.role === 'tool') {
          toolEntries.push(next);
        } else if (next.role === 'user') {
          userEntries.push(next);
        } else {
          break;
        }
        j++;
      }
      out.push(...toolEntries, ...coalesceUserEntries(userEntries));
      i = j;
      continue;
    }
    out.push(entry);
    i++;
  }
  return out;
};

const HOISTED_TOOL_IMAGE_HEADER_RE = /^\(Images from tool result ([^)]+):\)$/;
const formatHoistedToolImageHeader = (callId: string): string =>
  `(Images from tool result ${callId}:)`;
const parseHoistedToolImageHeader = (text: string): string | null =>
  HOISTED_TOOL_IMAGE_HEADER_RE.exec(text)?.[1] ?? null;
const formatHoistedToolImagePlaceholder = (callId: string): string =>
  `[Refer to the image below for tool result ${callId}]`;

const decodeChatPart = (block: Record<string, unknown>): InputPart | null => {
  if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0)
    return { kind: 'text', text: block.text };
  if (block.type === 'image_url') {
    if (!isRecord(block.image_url) || typeof block.image_url.url !== 'string')
      throw new Error('Persisted Chat Completions image_url block missing string url');
    return decodeDataUrlImage(block.image_url.url, block.image_url.detail);
  }
  return null;
};

const extractChatParts = (content: unknown): InputPart[] =>
  extractContentParts(content, decodeChatPart);

const extractChatTranscript = (entries: readonly NativeEntry[]): TranscriptItem[] => {
  const items: TranscriptItem[] = [];
  const toolResultByCallId = new Map<string, Extract<TranscriptItem, { kind: 'tool_result' }>>();

  for (const entry of entries) {
    if (entry.role === 'assistant') {
      const parts = extractChatParts(entry.content);
      if (parts.length > 0) items.push({ kind: 'message', role: 'assistant', parts });
      if (entry.tool_calls != null) {
        if (!Array.isArray(entry.tool_calls))
          throw new Error('Persisted Chat Completions assistant tool_calls must be an array');
        for (const tc of entry.tool_calls) {
          const parsed = parseChatToolCall(tc);
          items.push({ kind: 'tool_call', callId: parsed.callId, name: parsed.name, args: parsed.args });
        }
      }
      continue;
    }

    if (entry.role === 'tool') {
      if (typeof entry.tool_call_id !== 'string')
        throw new Error('Persisted Chat Completions tool entry missing string tool_call_id');
      const item: Extract<TranscriptItem, { kind: 'tool_result' }> = {
        kind: 'tool_result',
        callId: entry.tool_call_id,
        parts: extractChatParts(entry.content),
      };
      items.push(item);
      toolResultByCallId.set(entry.tool_call_id, item);
      continue;
    }

    if (entry.role === 'user') {
      const parts = extractChatParts(entry.content);
      const remaining: InputPart[] = [];
      let i = 0;
      while (i < parts.length) {
        const part = parts[i]!;
        const hoistedCallId = part.kind === 'text' ? parseHoistedToolImageHeader(part.text) : null;
        const targetResult = hoistedCallId ? toolResultByCallId.get(hoistedCallId) : undefined;
        if (targetResult) {
          let j = i + 1;
          while (j < parts.length && parts[j]!.kind === 'image') j++;
          if (j > i + 1) {
            const placeholder = formatHoistedToolImagePlaceholder(targetResult.callId);
            targetResult.parts = [
              ...targetResult.parts.filter(p => !(p.kind === 'text' && p.text === placeholder)),
              ...parts.slice(i + 1, j),
            ];
            i = j;
            continue;
          }
        }
        remaining.push(part);
        i++;
      }
      if (remaining.length > 0) items.push({ kind: 'message', role: 'user', parts: remaining });
      continue;
    }

    if (entry.role !== 'system' && entry.role !== 'developer')
      throw new Error(`Unexpected Chat Completions persisted entry role: ${String(entry.role)}`);
  }

  return items;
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
    // Emit all `role: 'tool'` messages in this batch before hoisted image
    // `role: 'user'` messages so batched parallel tool calls stay paired with
    // their responses (per-tool calls are regrouped on the wire by `normalizeChatEntries`).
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
        ? formatHoistedToolImagePlaceholder(r.callId)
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
            { type: 'text', text: formatHoistedToolImageHeader(r.callId) },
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

  findPendingToolCalls: (entries: NativeEntry[]): ToolCall[] => {
    const pending = new Map<string, ToolCall>();
    for (const entry of entries) {
      if (entry.role === 'assistant') {
        if (entry.tool_calls != null) {
          if (!Array.isArray(entry.tool_calls))
            throw new Error('Persisted Chat Completions assistant tool_calls must be an array');
          for (const tc of entry.tool_calls) {
            const parsed = parseChatToolCall(tc);
            pending.set(parsed.callId, parsed);
          }
        }
      } else if (entry.role === 'tool') {
        if (typeof entry.tool_call_id !== 'string')
          throw new Error('Persisted Chat Completions tool entry missing string tool_call_id');
        pending.delete(entry.tool_call_id);
      } else if (entry.role !== 'user' && entry.role !== 'system' && entry.role !== 'developer') {
        throw new Error(`Unexpected Chat Completions persisted entry role: ${String(entry.role)}`);
      }
    }
    return [...pending.values()];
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

  countEntryImages: (entries: readonly NativeEntry[]): number => {
    let count = 0;
    for (const entry of entries) {
      if (entry.role !== 'user' || !Array.isArray(entry.content)) continue;
      for (const block of entry.content) {
        if (isRecord(block) && block.type === 'image_url') count++;
      }
    }
    return count;
  },

  extractTranscript: extractChatTranscript,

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
    const prepared = normalizeChatEntries(entries);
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
      ...(promptCacheKey && !endpoint.disablePromptCacheKey
        ? { prompt_cache_key: promptCacheKey }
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
    if (msg.tool_calls != null) {
      if (!Array.isArray(msg.tool_calls))
        throw new Error('Chat Completions assistant tool_calls must be an array');
      for (const tc of msg.tool_calls) {
        const parsed = parseChatToolCall(tc);
        toolCalls.push(parsed);
        let args: unknown = parsed.args;
        try { args = JSON.parse(parsed.args); } catch { /* keep raw string */ }
        log.withFields({ label, tool: parsed.name, args }).log('tool call');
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
