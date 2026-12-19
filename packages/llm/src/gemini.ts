import { buildCustomToolInputSchema, flattenPromptEnvelope, formatToolNotification, ProviderError, unwrapCustomToolInput } from '@cahciua/contracts';
import type {
  ContentPart,
  HostToolNotification,
  PromptEnvelope,
  TokenUsage,
  ToolCall,
  ToolSchema,
} from '@cahciua/contracts';
import {
  FinishReason,
  GoogleGenAI,
  HarmBlockThreshold,
  HarmCategory,
  ThinkingLevel,
} from '@google/genai';
import type {
  Content,
  FunctionResponsePart,
  GenerateContentConfig,
  GenerateContentResponse,
  Part,
  SafetySetting,
  ThinkingConfig,
  Tool,
} from '@google/genai';

import {
  classifyLlmError,
  createDumpingFetch,
  DEFAULT_TIMEOUT_SEC,
  logLlmResponse,
  makeTokenUsage,
} from './shared';
import type { DumpContext } from './shared';
import type {
  CreateLlmConversationParams,
  GeminiGenerateContentEndpoint,
  GeminiThinkingLevel,
  LlmCallParams,
  LlmCallResult,
  LlmConversation,
  LlmStepParams,
  LlmStepResult,
  ToolResult,
} from './types';

const SUPPORTED_MEDIA_TYPES = new Set<string>([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/heic',
  'image/heif',
]);

const THINKING_LEVEL_MAP: Record<GeminiThinkingLevel, ThinkingLevel> = {
  minimal: ThinkingLevel.MINIMAL,
  low: ThinkingLevel.LOW,
  medium: ThinkingLevel.MEDIUM,
  high: ThinkingLevel.HIGH,
  xhigh: ThinkingLevel.XHIGH,
};

const BLOCK_NONE_SAFETY_SETTINGS: SafetySetting[] = [
  { category: HarmCategory.HARM_CATEGORY_HARASSMENT, threshold: HarmBlockThreshold.BLOCK_NONE },
  { category: HarmCategory.HARM_CATEGORY_HATE_SPEECH, threshold: HarmBlockThreshold.BLOCK_NONE },
  { category: HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT, threshold: HarmBlockThreshold.BLOCK_NONE },
  { category: HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT, threshold: HarmBlockThreshold.BLOCK_NONE },
];

const BLOCKED_FINISH_REASONS = new Set<string>([
  FinishReason.SAFETY,
  FinishReason.RECITATION,
  FinishReason.PROHIBITED_CONTENT,
  FinishReason.BLOCKLIST,
  FinishReason.SPII,
  FinishReason.IMAGE_SAFETY,
]);

const normalizeGeminiBaseUrl = (
  apiBaseUrl: string,
  explicitApiVersion?: string,
): { readonly baseUrl: string; readonly apiVersion?: string } => {
  const trimmed = apiBaseUrl.replace(/\/+$/, '');
  const versionMatch = /^(.*)\/(v1beta|v1)$/.exec(trimmed);
  const baseUrl = versionMatch ? versionMatch[1]! : trimmed;
  const apiVersion = explicitApiVersion ?? versionMatch?.[2];
  return {
    baseUrl,
    ...(apiVersion ? { apiVersion } : {}),
  };
};

const assertGeminiMimeType = (mimeType: string): string => {
  if (!SUPPORTED_MEDIA_TYPES.has(mimeType))
    throw new ProviderError('payload_rejected', `Unsupported Gemini image MIME type: ${mimeType}`);
  return mimeType;
};

const partToGeminiPart = (part: ContentPart): Part | null => {
  if (part.kind === 'text')
    return part.text.length > 0 ? { text: part.text } : null;
  return {
    inlineData: {
      mimeType: assertGeminiMimeType(part.mimeType),
      data: part.data.toString('base64'),
    },
  };
};

const envelopeToGeminiParts = (envelope: PromptEnvelope): Part[] => {
  const parts: Part[] = [];
  for (const part of flattenPromptEnvelope(envelope)) {
    const mapped = partToGeminiPart(part);
    if (mapped) parts.push(mapped);
  }
  return parts.length > 0 ? parts : [{ text: '(empty)' }];
};

const mapThinkingConfig = (endpoint: GeminiGenerateContentEndpoint): ThinkingConfig | undefined => {
  const t = endpoint.thinking;
  if (!t) return undefined;
  return {
    ...(t.includeThoughts !== undefined ? { includeThoughts: t.includeThoughts } : {}),
    ...(t.thinkingLevel !== undefined ? { thinkingLevel: THINKING_LEVEL_MAP[t.thinkingLevel] } : {}),
    ...(t.thinkingBudget !== undefined ? { thinkingBudget: t.thinkingBudget } : {}),
  };
};

const mapTools = (tools?: readonly ToolSchema[]): Tool[] | undefined => {
  if (!tools || tools.length === 0) return undefined;
  return [{
    functionDeclarations: tools.map(tool => ({
      name: tool.name,
      description: tool.description,
      parametersJsonSchema: tool.kind === 'freeform'
        ? buildCustomToolInputSchema(tool.format)
        : tool.parameters,
    })),
  }];
};

const buildClient = (endpoint: GeminiGenerateContentEndpoint, dumpCtx: DumpContext): GoogleGenAI => {
  const { baseUrl, apiVersion } = normalizeGeminiBaseUrl(endpoint.apiBaseUrl, endpoint.apiVersion);
  const customFetch = createDumpingFetch(dumpCtx);
  return new GoogleGenAI({
    apiKey: endpoint.apiKey,
    ...(apiVersion ? { apiVersion } : {}),
    httpOptions: {
      baseUrl,
      ...(apiVersion ? { apiVersion } : {}),
      timeout: (endpoint.timeoutSec ?? DEFAULT_TIMEOUT_SEC) * 1000,
      // Disable SDK retries so `@cahciua/agent` retryProviderCall is the sole retry authority.
      retryOptions: { attempts: 1 },
      fetch: customFetch as unknown as NonNullable<NonNullable<ConstructorParameters<typeof GoogleGenAI>[0]>['httpOptions']>['fetch'],
    },
  });
};

const buildConfig = (
  endpoint: GeminiGenerateContentEndpoint,
  system: string,
  tools?: readonly ToolSchema[],
  signal?: AbortSignal,
): GenerateContentConfig => {
  const thinkingConfig = mapThinkingConfig(endpoint);
  const mappedTools = mapTools(tools);
  return {
    ...(system.length > 0 ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    ...(endpoint.maxOutputTokens !== undefined ? { maxOutputTokens: endpoint.maxOutputTokens } : {}),
    ...(thinkingConfig ? { thinkingConfig } : {}),
    ...(mappedTools ? { tools: mappedTools } : {}),
    safetySettings: BLOCK_NONE_SAFETY_SETTINGS,
    ...(signal ? { abortSignal: signal } : {}),
  };
};

const extractUsage = (response: GenerateContentResponse): TokenUsage => {
  const u = response.usageMetadata;
  if (!u) return makeTokenUsage(0, 0, 0, 0);
  // Per Gemini GenerateContent spec, `promptTokenCount` includes `cachedContentTokenCount`
  // while `candidatesTokenCount` excludes `thoughtsTokenCount`.
  const inputTokens = (u.promptTokenCount ?? 0) + (u.toolUsePromptTokenCount ?? 0);
  const outputTokens = (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0);
  const cacheRead = u.cachedContentTokenCount ?? 0;
  return makeTokenUsage(inputTokens, outputTokens, cacheRead, 0);
};

interface StoredGeminiContent {
  role: 'user' | 'model';
  parts: Part[];
}

interface CallRef {
  readonly id?: string;
  readonly name: string;
}

const syntheticCallId = (turnIndex: number, partIndex: number): string =>
  `gemini_call_${turnIndex}_${partIndex}`;

const registerModelTurnCalls = (
  parts: readonly Part[],
  turnIndex: number,
  callLookup: Map<string, CallRef>,
): void => {
  for (let partIndex = 0; partIndex < parts.length; partIndex++) {
    const fc = parts[partIndex]?.functionCall;
    if (!fc?.name) continue;
    const callId = fc.id && fc.id.length > 0 ? fc.id : syntheticCallId(turnIndex, partIndex);
    callLookup.set(callId, {
      ...(fc.id && fc.id.length > 0 ? { id: fc.id } : {}),
      name: fc.name,
    });
  }
};

const extractResponse = (
  response: GenerateContentResponse,
  turnIndex: number,
  freeformTools?: ReadonlySet<string>,
): { text: string; reasoning: string; toolCalls: ToolCall[]; rawParts: Part[] } => {
  const candidate = response.candidates?.[0];
  if (!candidate) {
    const blockReason = response.promptFeedback?.blockReason;
    if (blockReason) {
      const detail = response.promptFeedback?.blockReasonMessage;
      throw new ProviderError(
        'payload_rejected',
        `Gemini prompt blocked (${blockReason}${detail ? `: ${detail}` : ''})`,
      );
    }
    return { text: '', reasoning: '', toolCalls: [], rawParts: [] };
  }

  const rawParts = candidate.content?.parts ?? [];
  if (rawParts.length === 0 && candidate.finishReason && BLOCKED_FINISH_REASONS.has(candidate.finishReason)) {
    throw new ProviderError(
      'payload_rejected',
      `Gemini response blocked (${candidate.finishReason}${candidate.finishMessage ? `: ${candidate.finishMessage}` : ''})`,
    );
  }

  const textParts: string[] = [];
  const reasoningParts: string[] = [];
  const toolCalls: ToolCall[] = [];

  for (let partIndex = 0; partIndex < rawParts.length; partIndex++) {
    const part = rawParts[partIndex]!;
    if (part.thought === true && typeof part.text === 'string') {
      reasoningParts.push(part.text);
    } else if (typeof part.text === 'string') {
      textParts.push(part.text);
    }
    if (part.functionCall) {
      const name = part.functionCall.name;
      if (!name) {
        throw new ProviderError('fatal', 'Gemini returned a functionCall part without a function name');
      }
      const callId = part.functionCall.id && part.functionCall.id.length > 0
        ? part.functionCall.id
        : syntheticCallId(turnIndex, partIndex);
      const isFreeform = freeformTools?.has(name) ?? false;
      const rawArgs = (part.functionCall.args ?? {}) as Record<string, unknown>;
      toolCalls.push({
        callId,
        name,
        args: isFreeform ? unwrapCustomToolInput(rawArgs) : JSON.stringify(rawArgs),
        ...(isFreeform ? { kind: 'freeform' as const } : {}),
      });
    }
  }

  return {
    text: textParts.join(''),
    reasoning: reasoningParts.join('\n'),
    toolCalls,
    rawParts,
  };
};

const toFunctionResponsePart = (result: ToolResult, ref: CallRef): Part => {
  const textParts: string[] = [];
  const mediaParts: FunctionResponsePart[] = [];
  for (const part of result.content) {
    if (part.kind === 'text') {
      textParts.push(part.text);
    } else {
      mediaParts.push({
        inlineData: {
          mimeType: assertGeminiMimeType(part.mimeType),
          data: part.data.toString('base64'),
        },
      });
    }
  }
  return {
    functionResponse: {
      ...(ref.id ? { id: ref.id } : {}),
      name: ref.name,
      response: { output: textParts.join('') },
      ...(mediaParts.length > 0 ? { parts: mediaParts } : {}),
    },
  };
};

// Coalesce consecutive same-role entries (e.g. incremental tool results plus a
// mid-turn user steer) so GenerateContent receives strictly alternating turns.
const prepareWireContents = (history: readonly StoredGeminiContent[]): Content[] => {
  const merged: StoredGeminiContent[] = [];
  for (const entry of history) {
    const prev = merged.at(-1);
    if (prev?.role === entry.role) {
      prev.parts.push(...entry.parts);
    } else {
      merged.push({ role: entry.role, parts: [...entry.parts] });
    }
  }
  return merged;
};

export const callGemini = async (
  endpoint: GeminiGenerateContentEndpoint,
  params: LlmCallParams,
): Promise<LlmCallResult> => {
  const dumpCtx: DumpContext = { dumpId: params.dumpId };
  const client = buildClient(endpoint, dumpCtx);
  const contents: Content[] = [{ role: 'user', parts: envelopeToGeminiParts(params.prompt) }];
  const config = buildConfig(endpoint, params.system, undefined, params.signal);

  const log = params.logger.withContext('llm:gemini');
  const startedAt = Date.now();
  log.withFields({ label: params.label, model: endpoint.model }).debug('Calling Gemini GenerateContent');

  try {
    const response = await client.models.generateContent({
      model: endpoint.model,
      contents,
      config,
    });
    const { text, reasoning } = extractResponse(response, 0);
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
    return classifyLlmError(error, params.signal, dumpCtx.lastRetryAfterMs);
  }
};

export const createGeminiConversation = (
  endpoint: GeminiGenerateContentEndpoint,
  params: CreateLlmConversationParams,
): LlmConversation => {
  const dumpCtx: DumpContext = {};
  const client = buildClient(endpoint, dumpCtx);
  const log = params.logger.withContext('llm:gemini');

  const history: StoredGeminiContent[] = (params.initialChunks ?? []).map(raw => JSON.parse(raw) as StoredGeminiContent);
  const pendingChunks: string[] = [];
  const callLookup = new Map<string, CallRef>();

  for (let i = 0; i < history.length; i++) {
    const entry = history[i]!;
    if (entry.role === 'model') registerModelTurnCalls(entry.parts, i, callLookup);
  }

  const pushChunk = (content: StoredGeminiContent): void => {
    const index = history.length;
    history.push(content);
    pendingChunks.push(JSON.stringify(content));
    if (content.role === 'model') registerModelTurnCalls(content.parts, index, callLookup);
  };

  return {
    async recordToolResults(results: readonly ToolResult[]): Promise<void> {
      if (results.length === 0) return;
      const parts = results.map(result => {
        const ref = callLookup.get(result.callId);
        if (!ref) {
          throw new Error(`Gemini recordToolResults: unknown function callId "${result.callId}"`);
        }
        return toFunctionResponsePart(result, ref);
      });
      pushChunk({ role: 'user', parts });
    },

    async recordToolNotifications(notifications: readonly HostToolNotification[]): Promise<void> {
      if (notifications.length === 0) return;
      pushChunk({
        role: 'user',
        parts: notifications.map(notification => ({ text: formatToolNotification(notification) })),
      });
    },

    async step(stepParams: LlmStepParams): Promise<LlmStepResult> {
      const userContentToPersist: StoredGeminiContent | undefined = stepParams.userPrompt
        ? { role: 'user', parts: envelopeToGeminiParts(stepParams.userPrompt) }
        : undefined;

      const candidateHistory = userContentToPersist ? [...history, userContentToPersist] : history;
      const wireContents = prepareWireContents(candidateHistory);
      const config = buildConfig(endpoint, params.system, stepParams.tools, stepParams.signal);

      dumpCtx.dumpId = stepParams.dumpId;
      dumpCtx.lastRetryAfterMs = undefined;
      const startedAt = Date.now();
      log.withFields({ label: stepParams.label, model: endpoint.model, contents: wireContents.length }).debug('Stepping Gemini conversation');

      let response: GenerateContentResponse;
      try {
        response = await client.models.generateContent({
          model: endpoint.model,
          contents: wireContents,
          config,
        });
      } catch (error) {
        return classifyLlmError(error, stepParams.signal, dumpCtx.lastRetryAfterMs);
      } finally {
        dumpCtx.dumpId = undefined;
      }

      const modelTurnIndex = candidateHistory.length;
      const freeformTools = new Set(
        (stepParams.tools ?? []).filter(t => t.kind === 'freeform').map(t => t.name),
      );
      const { text, reasoning, toolCalls, rawParts } = extractResponse(response, modelTurnIndex, freeformTools);
      const usage = extractUsage(response);

      if (userContentToPersist) pushChunk(userContentToPersist);
      // Persist raw model parts verbatim so `thought` and `thoughtSignature` echo faithfully across turns.
      pushChunk({ role: 'model', parts: rawParts.length > 0 ? rawParts : [{ text: '' }] });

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
