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

const DEFAULT_MAX_TOKENS = 8192;

// Anthropic prompt cache TTL. We pick 1h over 5min for both breakpoints:
// chat history is append-only and reused across many turns, so 1h's 2× write
// cost is amortized after ~7 reads, and a single 5min refresh (1.25 + 1.25 =
// 2.5×) already costs more than one 1h write that survives the gap.
const CACHE_1H = { type: 'ephemeral' as const, ttl: '1h' as const };

interface AnthropicResponse {
  content: Record<string, unknown>[];
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
  };
}

const isThinkingBlock = (block: unknown): boolean =>
  isRecord(block) && (block.type === 'thinking' || block.type === 'redacted_thinking');

const findCacheableBlockIndex = (role: unknown, content: unknown[], maxIdx: number): number => {
  if (role === 'assistant') {
    for (let i = maxIdx; i >= 0; i--) {
      const block = content[i];
      if (isRecord(block) && !isThinkingBlock(block)) return i;
    }
    return -1;
  }
  return isRecord(content[maxIdx]) ? maxIdx : -1;
};

// Place cache breakpoints on `system` (covers tools + system) and the last
// non-thinking block of the second-to-last message (Anthropic rejects
// cache_control on thinking blocks; the last message holds volatile content).
export const applyAnthropicCachePointsForTesting = (
  system: string | undefined,
  messages: NativeEntry[],
) => {
  const taggedSystem = system
    ? [{ type: 'text' as const, text: system, cache_control: CACHE_1H }]
    : undefined;

  if (messages.length === 0) return { system: taggedSystem, messages };

  // Single-message requests (such as Probe, where immutable history blocks
  // precede a volatile trailing late-binding block) place the cache breakpoint
  // on the second-to-last content block so history hits cache.
  if (messages.length === 1) {
    const only = messages[0]!;
    if (!Array.isArray(only.content) || only.content.length < 2)
      return { system: taggedSystem, messages };
    const blockIdx = findCacheableBlockIndex(only.role, only.content, only.content.length - 2);
    if (blockIdx < 0) return { system: taggedSystem, messages };
    const newContent = [...only.content];
    newContent[blockIdx] = { ...(newContent[blockIdx] as Record<string, unknown>), cache_control: CACHE_1H };
    return { system: taggedSystem, messages: [{ ...only, content: newContent }] };
  }

  const targetIdx = messages.length - 2;
  const target = messages[targetIdx]!;
  if (!Array.isArray(target.content) || target.content.length === 0)
    return { system: taggedSystem, messages };

  const blockIdx = findCacheableBlockIndex(target.role, target.content, target.content.length - 1);
  if (blockIdx < 0) return { system: taggedSystem, messages };

  const newContent = [...target.content];
  newContent[blockIdx] = { ...(newContent[blockIdx] as Record<string, unknown>), cache_control: CACHE_1H };

  const newMessages = [...messages];
  newMessages[targetIdx] = { ...target, content: newContent };
  return { system: taggedSystem, messages: newMessages };
};

const toAnthropicBlock = (part: InputPart): Record<string, unknown> => {
  if (part.kind === 'text') return { type: 'text', text: part.text };
  return {
    type: 'image',
    source: {
      type: 'base64',
      media_type: part.mimeType,
      data: part.data.toString('base64'),
    },
  };
};

const requireContentBlocks = (content: unknown): unknown[] => {
  if (!Array.isArray(content)) throw new Error('Expected user message content to be an array');
  return content;
};

const toAnthropicToolSchema = (tool: ToolSchema) => ({
  name: tool.name,
  description: tool.description,
  input_schema: tool.parameters,
});

const countImages = (messages: NativeEntry[]): number => {
  let count = 0;
  for (const entry of messages) {
    if (entry.role !== 'user' || !Array.isArray(entry.content)) continue;
    for (const block of entry.content) {
      if (!isRecord(block)) continue;
      if (block.type === 'image') {
        count++;
      } else if (block.type === 'tool_result' && Array.isArray(block.content)) {
        for (const inner of block.content) {
          if (isRecord(inner) && inner.type === 'image') count++;
        }
      }
    }
  }
  return count;
};

const trimImages = (messages: NativeEntry[], maxImages: number): NativeEntry[] => {
  let toDrop = countImages(messages) - maxImages;
  if (toDrop <= 0) return messages;

  return messages.map(entry => {
    if (toDrop <= 0 || entry.role !== 'user' || !Array.isArray(entry.content)) return entry;

    let entryChanged = false;
    const keptBlocks: unknown[] = [];

    for (const block of entry.content) {
      if (isRecord(block) && block.type === 'image' && toDrop > 0) {
        toDrop--;
        entryChanged = true;
        continue;
      }

      if (isRecord(block) && block.type === 'tool_result' && Array.isArray(block.content) && toDrop > 0) {
        let innerChanged = false;
        const keptInner: unknown[] = [];
        for (const inner of block.content) {
          if (isRecord(inner) && inner.type === 'image' && toDrop > 0) {
            toDrop--;
            innerChanged = true;
          } else {
            keptInner.push(inner);
          }
        }
        if (innerChanged) {
          entryChanged = true;
          keptBlocks.push({
            ...block,
            content: keptInner.length > 0 ? keptInner : '[image removed]',
          });
        } else {
          keptBlocks.push(block);
        }
        continue;
      }

      keptBlocks.push(block);
    }

    if (!entryChanged) return entry;
    return {
      ...entry,
      content: keptBlocks.length > 0 ? keptBlocks : [{ type: 'text', text: '[image removed]' }],
    };
  });
};

export const anthropicMessagesProtocol: LlmProtocol = {
  makeUserMessage: (parts: InputPart[]): NativeEntry => ({
    role: 'user',
    content: parts.map(toAnthropicBlock),
  }),

  makeToolResultEntries: (results: ToolResult[]): NativeEntry[] => {
    if (results.length === 0) return [];
    return [{
      role: 'user',
      content: results.map(r => ({
        type: 'tool_result',
        tool_use_id: r.callId,
        content: typeof r.payload === 'string' ? r.payload : r.payload.map(toAnthropicBlock),
      })),
    }];
  },

  appendUserMessage: (entries: NativeEntry[], msg: NativeEntry): NativeEntry[] => {
    const last = entries.at(-1);
    if (last?.role !== 'user') return [...entries, msg];

    const lastBlocks = requireContentBlocks(last.content);
    const lastBlock = lastBlocks.at(-1);
    // Keep non-tool_result content in a separate user message after tool_result:
    // Gemini models over the Messages API reject mixed blocks in the same user turn.
    if (isRecord(lastBlock) && lastBlock.type === 'tool_result')
      return [...entries, msg];

    const msgBlocks = requireContentBlocks(msg.content);
    return [
      ...entries.slice(0, -1),
      { ...last, content: [...lastBlocks, ...msgBlocks] },
    ];
  },

  stripReasoning: (entry: NativeEntry): NativeEntry | null => {
    if (entry.role !== 'assistant' || !Array.isArray(entry.content)) return entry;
    const filtered = entry.content.filter(block => !isThinkingBlock(block));
    if (filtered.length === 0) return null;
    return { ...entry, content: filtered };
  },

  call: async (params: LlmProtocolCallParams): Promise<LlmCallResult> => {
    const { endpoint, entries, system, tools, forceToolChoice: requestedForce, signal, log, label, dumpId } = params;
    const forcing = resolveForcing(endpoint, requestedForce, tools);
    const prepared = endpoint.maxImagesAllowed != null
      ? trimImages(entries, endpoint.maxImagesAllowed)
      : entries;
    const wireTools = forcing.tools?.map(toAnthropicToolSchema);
    const tagged = applyAnthropicCachePointsForTesting(system || undefined, prepared);

    const requestBody: Record<string, unknown> = {
      model: endpoint.model,
      max_tokens: DEFAULT_MAX_TOKENS,
      ...(tagged.system ? { system: tagged.system } : {}),
      messages: tagged.messages,
      ...(wireTools ? { tools: wireTools } : {}),
      ...(endpoint.reasoningEffort
        ? { thinking: { type: 'adaptive' as const }, output_config: { effort: endpoint.reasoningEffort } }
        : {}),
      ...(forcing.forceToolChoice && wireTools
        ? {
            tool_choice: forcing.forceToolChoice === 'any'
              ? { type: 'any' as const }
              : { type: 'tool' as const, name: forcing.forceToolChoice.name },
          }
        : {}),
      ...endpoint.extraBody,
    };

    const url = `${endpoint.apiBaseUrl.replace(/\/$/, '')}/messages`;
    const json = await postJson<AnthropicResponse>({
      url,
      headers: {
        'x-api-key': endpoint.apiKey,
        'anthropic-version': '2023-06-01',
        ...(endpoint.anthropicBetas?.length ? { 'anthropic-beta': endpoint.anthropicBetas.join(',') } : {}),
      },
      body: requestBody,
      timeoutSec: endpoint.timeoutSec,
      signal,
      apiName: 'Messages API',
      dumpId,
    });

    const textParts: string[] = [];
    const toolCalls: ToolCall[] = [];

    for (const block of json.content) {
      if (block.type === 'text') {
        if (typeof block.text !== 'string')
          throw new Error('Messages API text block missing string text');
        textParts.push(block.text);
        log.withFields({ label, text: block.text }).log('content');
      } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
        log.withFields({ label, reasoning: block.thinking }).log('reasoning');
      } else if (block.type === 'tool_use') {
        if (typeof block.id !== 'string' || typeof block.name !== 'string')
          throw new Error('Messages API tool_use block missing string id or name');
        toolCalls.push({
          callId: block.id,
          name: block.name,
          args: JSON.stringify(block.input ?? {}),
        });
        log.withFields({ label, tool: block.name, args: block.input }).log('tool call');
      }
    }

    const cacheReadTokens = json.usage.cache_read_input_tokens ?? 0;
    const cacheWriteTokens = json.usage.cache_creation_input_tokens ?? 0;

    if (cacheWriteTokens || cacheReadTokens) {
      log.withFields({
        label,
        cacheWrite: cacheWriteTokens,
        cacheRead: cacheReadTokens,
        input: json.usage.input_tokens,
      }).log('cache');
    }

    return {
      entries: [{ role: 'assistant', content: json.content }],
      text: textParts.join(''),
      toolCalls,
      usage: {
        // Anthropic's input_tokens is the uncached remainder; sum all input buckets
        // so inputTokens matches OpenAI's full-billable-input semantics.
        inputTokens: json.usage.input_tokens + cacheReadTokens + cacheWriteTokens,
        outputTokens: json.usage.output_tokens,
        cacheReadTokens,
        cacheWriteTokens,
      },
      forceApplied: forcing.forceToolChoice != null,
    };
  },
};
