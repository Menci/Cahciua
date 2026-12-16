import Anthropic from '@anthropic-ai/sdk';
import type {
  ContentBlock,
  ContentBlockParam,
  ImageBlockParam,
  Message,
  MessageCreateParamsNonStreaming,
  MessageParam,
  OutputConfig,
  TextBlockParam,
  ThinkingConfigParam,
  Tool,
  ToolResultBlockParam,
} from '@anthropic-ai/sdk/resources/messages/messages';
import { ProviderError } from '@cahciua/contracts';
import type {
  ContentPart,
  ModelImagesConfig,
  PromptEnvelope,
  TokenUsage,
  ToolCall,
  ToolSchema,
} from '@cahciua/contracts';

import { encodeOutboundImage } from './image-encode';
import {
  classifyLlmError,
  createDumpingFetch,
  DEFAULT_TIMEOUT_SEC,
  logLlmResponse,
  makeTokenUsage,
  normalizeAnthropicBaseUrl,
} from './shared';
import type { DumpContext } from './shared';
import type {
  AnthropicMessagesEndpoint,
  CreateLlmConversationParams,
  LlmCallParams,
  LlmCallResult,
  LlmConversation,
  LlmStepParams,
  LlmStepResult,
  ToolResult,
} from './types';

const DEFAULT_ANTHROPIC_MAX_TOKENS = 16_384;
const EPHEMERAL_CACHE = { type: 'ephemeral' } as const;
// Anthropic enforces a hard limit of 4 cache_control blocks per request (1 on system -> up to 3 on messages).
const MAX_MESSAGE_CACHE_BREAKPOINTS = 3;

type AnthropicImageMediaType = ImageBlockParam['source'] extends { media_type: infer M } ? M : never;

const SUPPORTED_MEDIA_TYPES = new Set<string>([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
]);

const toAnthropicMediaType = (mimeType: string): AnthropicImageMediaType => {
  if (!SUPPORTED_MEDIA_TYPES.has(mimeType))
    throw new ProviderError('payload_rejected', `Unsupported Anthropic image MIME type: ${mimeType}`);
  return mimeType as AnthropicImageMediaType;
};

const partToBlock = async (
  part: ContentPart,
  images?: ModelImagesConfig,
): Promise<TextBlockParam | ImageBlockParam | null> => {
  if (part.kind === 'text')
    return part.text.length > 0 ? { type: 'text', text: part.text } : null;
  const encoded = await encodeOutboundImage(part.data, part.mimeType, images);
  return {
    type: 'image',
    source: {
      type: 'base64',
      media_type: toAnthropicMediaType(encoded?.mimeType ?? part.mimeType),
      data: (encoded?.data ?? part.data).toString('base64'),
    },
  };
};

interface BuiltPromptBlocks {
  readonly blocks: ContentBlockParam[];
  readonly stableBreakpointIndices: number[];
}

const buildPromptBlocks = async (
  envelope: PromptEnvelope,
  images?: ModelImagesConfig,
): Promise<BuiltPromptBlocks> => {
  const blocks: ContentBlockParam[] = [];
  const stableBreakpointIndices: number[] = [];

  for (const group of envelope.stableGroups) {
    const before = blocks.length;
    for (const part of group) {
      const block = await partToBlock(part, images);
      if (block) blocks.push(block);
    }
    if (blocks.length > before)
      stableBreakpointIndices.push(blocks.length - 1);
  }
  if (envelope.volatileTail) {
    for (const part of envelope.volatileTail) {
      const block = await partToBlock(part, images);
      if (block) blocks.push(block);
    }
  }
  if (blocks.length === 0)
    blocks.push({ type: 'text', text: '(empty)' });

  return { blocks, stableBreakpointIndices };
};

const applyCacheBreakpoint = (block: ContentBlockParam): ContentBlockParam => {
  if (block.type === 'text' || block.type === 'image' || block.type === 'tool_result')
    return { ...block, cache_control: EPHEMERAL_CACHE };
  return block;
};

const stripCacheControl = (block: ContentBlockParam): ContentBlockParam => {
  if (!('cache_control' in block) || block.cache_control === undefined) return block;
  const copy = { ...block };
  delete (copy as { cache_control?: unknown }).cache_control;
  return copy;
};

const mapThinking = (endpoint: AnthropicMessagesEndpoint): ThinkingConfigParam | undefined => {
  if (!endpoint.thinking) return undefined;
  switch (endpoint.thinking.type) {
  case 'adaptive':
    return { type: 'adaptive' };
  case 'enabled':
    return { type: 'enabled', budget_tokens: endpoint.thinking.budgetTokens };
  case 'disabled':
    return { type: 'disabled' };
  }
};

const mapOutputConfig = (endpoint: AnthropicMessagesEndpoint): OutputConfig | undefined => {
  if (!endpoint.effort) return undefined;
  return { effort: endpoint.effort as OutputConfig['effort'] };
};

const mapTools = (tools?: readonly ToolSchema[]): Tool[] | undefined => {
  if (!tools || tools.length === 0) return undefined;
  return tools.map(tool => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.parameters as Tool['input_schema'],
  }));
};

const extractUsage = (message: Message): TokenUsage => {
  const cacheRead = message.usage.cache_read_input_tokens ?? 0;
  const cacheWrite = message.usage.cache_creation_input_tokens ?? 0;
  // Anthropic reports `input_tokens` excluding cached tokens; expose total prompt input tokens uniformly.
  return makeTokenUsage(
    message.usage.input_tokens + cacheRead + cacheWrite,
    message.usage.output_tokens,
    cacheRead,
    cacheWrite,
  );
};

const extractResponse = (message: Message): { text: string; reasoning: string; toolCalls: ToolCall[] } => {
  const textParts: string[] = [];
  const reasoningParts: string[] = [];
  const toolCalls: ToolCall[] = [];
  for (const block of message.content) {
    if (block.type === 'text') {
      textParts.push(block.text);
    } else if (block.type === 'thinking') {
      reasoningParts.push(block.thinking);
    } else if (block.type === 'tool_use') {
      toolCalls.push({
        callId: block.id,
        name: block.name,
        args: JSON.stringify(block.input ?? {}),
      });
    }
  }
  return { text: textParts.join(''), reasoning: reasoningParts.join('\n'), toolCalls };
};

const buildClient = (endpoint: AnthropicMessagesEndpoint, dumpCtx: DumpContext): Anthropic =>
  new Anthropic({
    apiKey: endpoint.apiKey,
    baseURL: normalizeAnthropicBaseUrl(endpoint.apiBaseUrl),
    maxRetries: 0,
    timeout: (endpoint.timeoutSec ?? DEFAULT_TIMEOUT_SEC) * 1000,
    fetch: createDumpingFetch(dumpCtx),
    ...(endpoint.betas && endpoint.betas.length > 0
      ? { defaultHeaders: { 'anthropic-beta': endpoint.betas.join(',') } }
      : {}),
  });

const buildRequestParams = (
  endpoint: AnthropicMessagesEndpoint,
  system: string,
  messages: MessageParam[],
  tools?: readonly ToolSchema[],
): MessageCreateParamsNonStreaming => {
  const thinking = mapThinking(endpoint);
  const outputConfig = mapOutputConfig(endpoint);
  const mappedTools = mapTools(tools);
  return {
    model: endpoint.model,
    max_tokens: endpoint.maxTokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS,
    ...(system.length > 0 ? { system: [{ type: 'text', text: system, cache_control: EPHEMERAL_CACHE }] } : {}),
    messages,
    ...(mappedTools ? { tools: mappedTools } : {}),
    ...(thinking ? { thinking } : {}),
    ...(outputConfig ? { output_config: outputConfig } : {}),
  };
};

const toToolResultBlock = async (
  result: ToolResult,
  images?: ModelImagesConfig,
): Promise<ToolResultBlockParam> => {
  const hasImage = result.content.some(part => part.kind === 'image');
  if (!hasImage) {
    const text = result.content
      .filter((p): p is Extract<ContentPart, { kind: 'text' }> => p.kind === 'text')
      .map(p => p.text)
      .join('');
    return {
      type: 'tool_result',
      tool_use_id: result.callId,
      content: text,
    };
  }
  const blocks = (await Promise.all(result.content.map(part => partToBlock(part, images))))
    .filter((b): b is TextBlockParam | ImageBlockParam => b !== null);
  return {
    type: 'tool_result',
    tool_use_id: result.callId,
    content: blocks,
  };
};

interface StoredAnthropicMessage {
  role: 'user' | 'assistant';
  content: ContentBlockParam[];
}

const prepareWireMessages = (
  history: readonly StoredAnthropicMessage[],
  latestStableIndices?: readonly number[],
): MessageParam[] => {
  const merged: StoredAnthropicMessage[] = [];
  for (const msg of history) {
    const blocks = msg.content.map(stripCacheControl);
    const prev = merged.at(-1);
    if (msg.role === 'user' && prev?.role === 'user') {
      prev.content.push(...blocks);
    } else {
      merged.push({ role: msg.role, content: blocks });
    }
  }

  let budget = MAX_MESSAGE_CACHE_BREAKPOINTS;

  // Prefer explicit stable-group boundaries on the latest user message (never caching volatileTail).
  const lastMsg = merged.at(-1);
  if (lastMsg?.role === 'user' && latestStableIndices !== undefined) {
    const chosen = latestStableIndices.slice(-budget);
    for (const idx of chosen) {
      if (idx >= 0 && idx < lastMsg.content.length) {
        lastMsg.content[idx] = applyCacheBreakpoint(lastMsg.content[idx]!);
        budget--;
      }
    }
  } else if (lastMsg?.role === 'user' && lastMsg.content.length > 0 && budget > 0) {
    lastMsg.content[lastMsg.content.length - 1] = applyCacheBreakpoint(lastMsg.content.at(-1)!);
    budget--;
  }

  // Place remaining breakpoints on earlier user turns from newest to oldest.
  for (let i = merged.length - 2; i >= 0 && budget > 0; i--) {
    const msg = merged[i]!;
    if (msg.role !== 'user' || msg.content.length === 0) continue;
    msg.content[msg.content.length - 1] = applyCacheBreakpoint(msg.content.at(-1)!);
    budget--;
  }

  return merged;
};

export const callAnthropic = async (
  endpoint: AnthropicMessagesEndpoint,
  params: LlmCallParams,
): Promise<LlmCallResult> => {
  const dumpCtx: DumpContext = { dumpId: params.dumpId };
  const client = buildClient(endpoint, dumpCtx);
  const { blocks, stableBreakpointIndices } = await buildPromptBlocks(params.prompt, endpoint.images);
  const messages = prepareWireMessages([{ role: 'user', content: blocks }], stableBreakpointIndices);
  const request = buildRequestParams(endpoint, params.system, messages);

  const log = params.logger.withContext('llm:anthropic');
  const startedAt = Date.now();
  log.withFields({ label: params.label, model: endpoint.model }).debug('Calling Anthropic Messages');

  try {
    const response = await client.messages.create(request, { signal: params.signal });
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

export const createAnthropicConversation = (
  endpoint: AnthropicMessagesEndpoint,
  params: CreateLlmConversationParams,
): LlmConversation => {
  const dumpCtx: DumpContext = {};
  const client = buildClient(endpoint, dumpCtx);
  const log = params.logger.withContext('llm:anthropic');

  const history: StoredAnthropicMessage[] = (params.initialChunks ?? []).map(raw => JSON.parse(raw) as StoredAnthropicMessage);
  const pendingChunks: string[] = [];

  const pushChunk = (msg: StoredAnthropicMessage): void => {
    history.push(msg);
    pendingChunks.push(JSON.stringify(msg));
  };

  return {
    async recordToolResults(results: readonly ToolResult[]): Promise<void> {
      if (results.length === 0) return;
      const blocks = await Promise.all(results.map(result => toToolResultBlock(result, endpoint.images)));
      pushChunk({ role: 'user', content: blocks });
    },

    async step(stepParams: LlmStepParams): Promise<LlmStepResult> {
      let latestStableIndices: number[] | undefined;
      let userMessageToPersist: StoredAnthropicMessage | undefined;

      if (stepParams.userPrompt) {
        const built = await buildPromptBlocks(stepParams.userPrompt, endpoint.images);
        userMessageToPersist = { role: 'user', content: built.blocks };
        // Sum all contiguous trailing `user` chunks coalesced into the final wire message.
        let offset = 0;
        for (let i = history.length - 1; i >= 0 && history[i]!.role === 'user'; i--)
          offset += history[i]!.content.length;
        latestStableIndices = built.stableBreakpointIndices.length > 0
          ? built.stableBreakpointIndices.map(i => i + offset)
          : (offset > 0 ? [offset - 1] : []);
      }

      const candidateHistory = userMessageToPersist ? [...history, userMessageToPersist] : history;
      const wireMessages = prepareWireMessages(candidateHistory, latestStableIndices);
      const request = buildRequestParams(endpoint, params.system, wireMessages, stepParams.tools);

      dumpCtx.dumpId = stepParams.dumpId;
      const startedAt = Date.now();
      log.withFields({ label: stepParams.label, model: endpoint.model, messages: wireMessages.length }).debug('Stepping Anthropic conversation');

      let response: Message;
      try {
        response = await client.messages.create(request, { signal: stepParams.signal });
      } catch (error) {
        return classifyLlmError(error, stepParams.signal);
      } finally {
        dumpCtx.dumpId = undefined;
      }

      if (userMessageToPersist) pushChunk(userMessageToPersist);
      // Persist raw assistant blocks verbatim so thinking/redacted_thinking signatures echo faithfully.
      pushChunk({ role: 'assistant', content: response.content as ContentBlock[] as ContentBlockParam[] });

      const { text, reasoning, toolCalls } = extractResponse(response);
      const usage = extractUsage(response);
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
