import { postJson } from '../http';
import { resolveForcing } from '../tool-choice';
import { isRecord } from '../transcript';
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
// cacheable block before the trailing message (Anthropic rejects cache_control
// on thinking blocks; the trailing message holds volatile content).
export const applyAnthropicCachePointsForTesting = (
  system: string | undefined,
  messages: NativeEntry[],
) => {
  const taggedSystem = system
    ? [{ type: 'text' as const, text: system, cache_control: CACHE_1H }]
    : undefined;

  if (messages.length === 0) return { system: taggedSystem, messages };

  // Single-message requests (such as an initial session seed or Probe, where
  // history block(s) precede a volatile trailing late-binding block) place the
  // cache breakpoint on the second-to-last content block to exclude the volatile
  // tail from the cached prefix.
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

  for (let targetIdx = messages.length - 2; targetIdx >= 0; targetIdx--) {
    const target = messages[targetIdx]!;
    if (!Array.isArray(target.content) || target.content.length === 0)
      continue;

    const blockIdx = findCacheableBlockIndex(target.role, target.content, target.content.length - 1);
    if (blockIdx < 0) continue;

    const newContent = [...target.content];
    newContent[blockIdx] = { ...(newContent[blockIdx] as Record<string, unknown>), cache_control: CACHE_1H };

    const newMessages = [...messages];
    newMessages[targetIdx] = { ...target, content: newContent };
    return { system: taggedSystem, messages: newMessages };
  }

  return { system: taggedSystem, messages };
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

const isToolResultBlock = (block: unknown): boolean =>
  isRecord(block) && block.type === 'tool_result';

const isPureToolResultMessage = (blocks: unknown[]): boolean =>
  blocks.length > 0 && blocks.every(isToolResultBlock);

const hasToolResultBlock = (blocks: unknown[]): boolean =>
  blocks.some(isToolResultBlock);

/**
 * Per-tool append-only persistence and follow-up turns can leave adjacent `user`
 * entries in the ledger. Coalesce consecutive `tool_result` entries into one
 * `user` turn (required by Anthropic Messages after `tool_use`) and coalesce
 * consecutive non-tool `user` entries, while keeping non-`tool_result` content
 * in a separate `user` turn after `tool_result` so Gemini-over-Messages
 * upstreams never receive mixed blocks in one turn.
 */
const canCoalesceUserBlocks = (left: unknown[], right: unknown[]): boolean =>
  (isPureToolResultMessage(left) && isPureToolResultMessage(right))
  || (!hasToolResultBlock(left) && !hasToolResultBlock(right));

const coalesceAdjacentUserEntries = (entries: NativeEntry[]): NativeEntry[] => {
  const out: NativeEntry[] = [];
  for (const entry of entries) {
    const prev = out.at(-1);
    if (prev?.role === 'user' && entry.role === 'user') {
      const left = requireContentBlocks(prev.content);
      const right = requireContentBlocks(entry.content);
      if (canCoalesceUserBlocks(left, right)) {
        out[out.length - 1] = {
          ...prev,
          content: [...left, ...right],
        };
        continue;
      }
    }
    out.push(entry);
  }
  return out;
};

const decodeAnthropicImageSource = (source: unknown): InputPart => {
  if (
    !isRecord(source)
    || source.type !== 'base64'
    || typeof source.media_type !== 'string'
    || typeof source.data !== 'string'
  ) {
    throw new Error('Persisted Anthropic image block missing valid base64 source');
  }
  return {
    kind: 'image',
    mimeType: source.media_type,
    data: Buffer.from(source.data, 'base64'),
  };
};

const parseAnthropicToolUse = (block: Record<string, unknown>): ToolCall => {
  if (typeof block.id !== 'string' || typeof block.name !== 'string')
    throw new Error('Persisted Anthropic tool_use block missing string id or name');
  return {
    callId: block.id,
    name: block.name,
    args: JSON.stringify(block.input ?? {}),
  };
};

const decodeAnthropicPart = (block: Record<string, unknown>): InputPart | null => {
  if (block.type === 'text') {
    if (typeof block.text !== 'string')
      throw new Error('Persisted Anthropic text block missing string text');
    return block.text.length > 0 ? { kind: 'text', text: block.text } : null;
  }
  if (block.type === 'image')
    return decodeAnthropicImageSource(block.source);
  return null;
};

const extractAnthropicToolResultParts = (content: unknown): InputPart[] => {
  if (typeof content === 'string')
    return content.length > 0 ? [{ kind: 'text', text: content }] : [];
  if (!Array.isArray(content))
    throw new Error('Expected Anthropic tool_result content to be a string or array');
  const parts: InputPart[] = [];
  for (const block of content) {
    if (!isRecord(block))
      throw new Error('Expected Anthropic content block to be an object');
    const part = decodeAnthropicPart(block);
    if (part) parts.push(part);
  }
  return parts;
};

const extractAnthropicTranscript = (entries: readonly NativeEntry[]): TranscriptItem[] => {
  const items: TranscriptItem[] = [];
  for (const entry of entries) {
    if (entry.role !== 'assistant' && entry.role !== 'user')
      throw new Error(`Unexpected Anthropic persisted entry role: ${String(entry.role)}`);
    if (!Array.isArray(entry.content))
      throw new Error(`Expected Anthropic ${entry.role} message content to be an array`);
    const role = entry.role;

    let pendingParts: InputPart[] = [];
    const flushParts = (): void => {
      if (pendingParts.length > 0) {
        items.push({ kind: 'message', role, parts: pendingParts });
        pendingParts = [];
      }
    };

    for (const block of entry.content) {
      if (!isRecord(block))
        throw new Error('Expected Anthropic content block to be an object');
      if (block.type === 'tool_use') {
        flushParts();
        const tc = parseAnthropicToolUse(block);
        items.push({ kind: 'tool_call', callId: tc.callId, name: tc.name, args: tc.args });
      } else if (block.type === 'tool_result') {
        if (typeof block.tool_use_id !== 'string')
          throw new Error('Persisted Anthropic tool_result block missing string tool_use_id');
        flushParts();
        items.push({
          kind: 'tool_result',
          callId: block.tool_use_id,
          parts: extractAnthropicToolResultParts(block.content),
        });
      } else {
        const part = decodeAnthropicPart(block);
        if (part) pendingParts.push(part);
      }
    }
    flushParts();
  }
  return items;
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
    const msgBlocks = requireContentBlocks(msg.content);
    if (!canCoalesceUserBlocks(lastBlocks, msgBlocks))
      return [...entries, msg];
    return [
      ...entries.slice(0, -1),
      { ...last, content: [...lastBlocks, ...msgBlocks] },
    ];
  },

  findPendingToolCalls: (entries: NativeEntry[]): ToolCall[] => {
    const pending = new Map<string, ToolCall>();
    for (const entry of entries) {
      if (entry.role === 'assistant') {
        if (!Array.isArray(entry.content))
          throw new Error('Expected Anthropic assistant message content to be an array');
        for (const block of entry.content) {
          if (!isRecord(block))
            throw new Error('Expected Anthropic content block to be an object');
          if (block.type === 'tool_use') {
            const tc = parseAnthropicToolUse(block);
            pending.set(tc.callId, tc);
          }
        }
      } else if (entry.role === 'user') {
        for (const block of requireContentBlocks(entry.content)) {
          if (!isRecord(block))
            throw new Error('Expected Anthropic content block to be an object');
          if (block.type === 'tool_result') {
            if (typeof block.tool_use_id !== 'string')
              throw new Error('Persisted Anthropic tool_result block missing string tool_use_id');
            pending.delete(block.tool_use_id);
          }
        }
      } else {
        throw new Error(`Unexpected Anthropic persisted entry role: ${String(entry.role)}`);
      }
    }
    return [...pending.values()];
  },

  stripReasoning: (entry: NativeEntry): NativeEntry | null => {
    if (entry.role !== 'assistant' || !Array.isArray(entry.content)) return entry;
    const filtered = entry.content.filter(block => !isThinkingBlock(block));
    if (filtered.length === 0) return null;
    return { ...entry, content: filtered };
  },

  countEntryImages: (entries: readonly NativeEntry[]): number => {
    let count = 0;
    for (const entry of entries) {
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
  },

  extractTranscript: extractAnthropicTranscript,

  call: async (params: LlmProtocolCallParams): Promise<LlmCallResult> => {
    const { endpoint, entries, system, tools, forceToolChoice: requestedForce, signal, log, label, dumpId } = params;
    const forcing = resolveForcing(endpoint, requestedForce, tools);
    const prepared = coalesceAdjacentUserEntries(entries);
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
