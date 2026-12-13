import type { Logger } from '@guiiai/logg';

import type {
  MessagesAssistantContentBlock,
  MessagesMessage,
  MessagesResponse,
} from '../unified-api/anthropic-types';

interface AnthropicTool {
  name: string;
  description?: string;
  input_schema: Record<string, unknown>;
}

const DEFAULT_MAX_TOKENS = 8192;

// Anthropic prompt cache TTL. We pick 1h over 5min for both breakpoints:
// chat history is append-only and reused across many turns, so 1h's 2× write
// cost is amortized after ~7 reads, and a single 5min refresh (1.25 + 1.25 =
// 2.5×) already costs more than one 1h write that survives the gap.
const CACHE_1H = { type: 'ephemeral' as const, ttl: '1h' as const };

export interface AnthropicCacheTagged {
  system: { type: 'text'; text: string; cache_control: typeof CACHE_1H }[] | undefined;
  messages: MessagesMessage[];
}

// Tag a cache breakpoint on `system` (covers system + tools) and on the last
// block of the second-to-last message. The last message holds late-binding
// (primary turns) or the compaction instruction — content that mutates every
// turn — so we exclude it from the cache prefix.
//
// We shallow-clone only what we mutate so the caller's input stays untouched.
export const applyAnthropicCachePoints = (
  system: string | undefined,
  messages: MessagesMessage[],
): AnthropicCacheTagged => {
  const taggedSystem = system
    ? [{ type: 'text' as const, text: system, cache_control: CACHE_1H }]
    : undefined;

  if (messages.length === 0) return { system: taggedSystem, messages };

  // Single-message requests (such as Probe, where all immutable chat history
  // blocks precede a volatile trailing late-binding block) place the cache
  // breakpoint on the second-to-last content block so history hits cache.
  if (messages.length === 1) {
    const only = messages[0]!;
    if (!Array.isArray(only.content) || only.content.length < 2)
      return { system: taggedSystem, messages };
    const newContent = [...only.content];
    const targetBlockIdx = newContent.length - 2;
    newContent[targetBlockIdx] = { ...newContent[targetBlockIdx]!, cache_control: CACHE_1H };
    return { system: taggedSystem, messages: [{ ...only, content: newContent } as MessagesMessage] };
  }

  const targetIdx = messages.length - 2;
  const target = messages[targetIdx]!;
  if (!Array.isArray(target.content) || target.content.length === 0)
    return { system: taggedSystem, messages };

  const newContent = [...target.content];
  const lastIdx = newContent.length - 1;
  newContent[lastIdx] = { ...newContent[lastIdx]!, cache_control: CACHE_1H };

  const newMessages = [...messages];
  newMessages[targetIdx] = { ...target, content: newContent } as MessagesMessage;
  return { system: taggedSystem, messages: newMessages };
};

export interface MessagesApiParams {
  baseURL: string;
  apiKey: string;
  model: string;
  system?: { type: 'text'; text: string; cache_control?: unknown }[];
  messages: MessagesMessage[];
  tools?: AnthropicTool[];
  timeoutSec?: number;
  extraBody?: Record<string, unknown>;
  anthropicBetas?: string[];
  forceToolChoice?: 'any' | { name: string };
  /** Provider-neutral reasoning level; rendered as adaptive thinking + effort. */
  reasoningEffort?: string;
  /** Last-resort forced calls give up reasoning to obtain a tool call. */
  disableReasoning?: boolean;
  onRequestBody: (body: unknown) => void;
  log: Logger;
  label: string;
}

export interface MessagesApiResult {
  content: MessagesAssistantContentBlock[];
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
  };
}

export const messagesApi = async (params: MessagesApiParams): Promise<MessagesApiResult> => {
  const { log, label } = params;
  const abortController = new AbortController();
  const timeout = params.timeoutSec
    ? setTimeout(() => abortController.abort(new Error(`messages request timed out after ${params.timeoutSec}s`)), params.timeoutSec * 1000)
    : undefined;

  try {
    const requestBody = {
      model: params.model,
      max_tokens: DEFAULT_MAX_TOKENS,
      ...(params.system ? { system: params.system } : {}),
      messages: params.messages,
      ...(params.tools && params.tools.length > 0 ? { tools: params.tools } : {}),
      ...(params.disableReasoning
        ? { thinking: { type: 'disabled' as const } }
        : params.reasoningEffort
          // Adaptive lets the model decide how deeply to think; effort steers it.
          ? { thinking: { type: 'adaptive' as const }, output_config: { effort: params.reasoningEffort } }
          : {}),
      ...(params.forceToolChoice && params.tools && params.tools.length > 0
        ? {
            tool_choice: params.forceToolChoice === 'any'
              ? { type: 'any' as const }
              : { type: 'tool' as const, name: params.forceToolChoice.name },
          }
        : {}),
      ...params.extraBody,
    };
    params.onRequestBody(requestBody);
    const body = JSON.stringify(requestBody);

    const url = `${params.baseURL.replace(/\/$/, '')}/messages`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': params.apiKey,
        'anthropic-version': '2023-06-01',
        ...(params.anthropicBetas?.length ? { 'anthropic-beta': params.anthropicBetas.join(',') } : {}),
      },
      body,
      signal: abortController.signal,
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Messages API ${res.status}: ${text}`);
    }

    const json = await res.json() as MessagesResponse;

    for (const block of json.content) {
      if (block.type === 'text')
        log.withFields({ label, text: block.text }).log('content');
      else if (block.type === 'thinking')
        log.withFields({ label, reasoning: block.thinking }).log('reasoning');
      else if (block.type === 'tool_use')
        log.withFields({ label, tool: block.name, args: block.input }).log('tool call');
    }

    if (json.usage.cache_creation_input_tokens || json.usage.cache_read_input_tokens) {
      log.withFields({
        label,
        cacheWrite: json.usage.cache_creation_input_tokens ?? 0,
        cacheRead: json.usage.cache_read_input_tokens ?? 0,
        input: json.usage.input_tokens,
      }).log('cache');
    }

    const cacheReadTokens = json.usage.cache_read_input_tokens ?? 0;
    const cacheWriteTokens = json.usage.cache_creation_input_tokens ?? 0;

    return {
      content: json.content,
      usage: {
        // Anthropic's input_tokens is the uncached remainder. Add cache reads
        // and writes so inputTokens is the full billable input total —
        // matches OpenAI's prompt_tokens / Responses' input_tokens semantics.
        inputTokens: json.usage.input_tokens + cacheReadTokens + cacheWriteTokens,
        outputTokens: json.usage.output_tokens,
        cacheReadTokens,
        cacheWriteTokens,
      },
    };
  } finally {
    if (timeout) clearTimeout(timeout);
  }
};
