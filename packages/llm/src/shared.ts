import Anthropic from '@anthropic-ai/sdk';
import {
  classifyProviderErrorMessage,
  previewForLog,
  ProviderError,
} from '@cahciua/contracts';
import type { TokenUsage, ToolCall } from '@cahciua/contracts';
import { ApiError as GoogleGenAiApiError } from '@google/genai';
import type { Logger } from '@guiiai/logg';
import {
  APIConnectionError as TypeSafeConnectionError,
  APIError as TypeSafeApiError,
  APITimeoutError as TypeSafeTimeoutError,
  RateLimitError as TypeSafeRateLimitError,
} from '@typesafe-ai/sdk';
import OpenAI from 'openai';
import { Agent as UndiciAgent, fetch as undiciFetch } from 'undici';
import type { RequestInfo as UndiciRequestInfo, RequestInit as UndiciRequestInit } from 'undici';

import { dumpLlmPayload } from './request-dump';

export const DEFAULT_TIMEOUT_SEC = 300;

// Disable undici's built-in 300s headers/body timeouts so each SDK client's
// configured `timeoutSec` (plus caller AbortSignal) is the sole timeout authority.
const llmHttpAgent = new UndiciAgent({
  headersTimeout: 0,
  bodyTimeout: 0,
});

export const normalizeRootBaseUrl = (apiBaseUrl: string): string => {
  const trimmed = apiBaseUrl.replace(/\/+$/, '');
  return trimmed.endsWith('/v1') ? trimmed.slice(0, -3) : trimmed;
};

export const normalizeOpenAiBaseUrl = (apiBaseUrl: string): string =>
  apiBaseUrl.replace(/\/+$/, '');

export const normalizeOpenAiV1BaseUrl = (apiBaseUrl: string): string => {
  const trimmed = normalizeOpenAiBaseUrl(apiBaseUrl);
  return trimmed.endsWith('/v1') ? trimmed : `${trimmed}/v1`;
};

export const toDataUrl = (data: Buffer, mimeType: string): string =>
  `data:${mimeType};base64,${data.toString('base64')}`;

export interface DumpContext {
  dumpId?: string;
  lastRetryAfterMs?: number;
}

const tryParseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

const normalizeFetchInit = async (
  init?: RequestInit,
): Promise<UndiciRequestInit> => {
  if (!init) return { dispatcher: llmHttpAgent };
  if (init.body instanceof FormData) {
    // Node's global `FormData` belongs to a separate undici realm from the
    // workspace `undici` package; serialize via global `Response` so
    // `undiciFetch` sends valid multipart/form-data bytes with `llmHttpAgent`.
    const serialized = new Response(init.body);
    const body = Buffer.from(await serialized.arrayBuffer());
    const headers = new Headers(init.headers);
    const contentType = serialized.headers.get('content-type');
    if (contentType) headers.set('content-type', contentType);
    return {
      ...(init as UndiciRequestInit),
      headers: [...headers.entries()],
      body,
      dispatcher: llmHttpAgent,
    };
  }
  return { ...(init as UndiciRequestInit), dispatcher: llmHttpAgent };
};

/**
 * Injects transparent wire-level request/response dumping into 1st-party SDK
 * clients via their `fetch` option without modifying `request-dump.ts`.
 */
export const createDumpingFetch = (dumpCtx: DumpContext): typeof fetch => {
  const dumpingFetch = (async (input, init) => {
    const dumpId = dumpCtx.dumpId;
    if (dumpId && typeof init?.body === 'string')
      dumpLlmPayload(dumpId, 'req', tryParseJson(init.body));

    const response = await undiciFetch(
      input as UndiciRequestInfo,
      await normalizeFetchInit(init),
    ) as unknown as Response;
    dumpCtx.lastRetryAfterMs = response.ok ? undefined : parseRetryAfterMs(response.headers);
    if (!dumpId) return response;

    const rawText = await response.text();
    dumpLlmPayload(dumpId, 'res', tryParseJson(rawText));
    const headers = new Headers(response.headers);
    // `response.text()` already decoded the payload; strip transport encoding/length headers.
    headers.delete('content-encoding');
    headers.delete('content-length');
    return new Response(rawText, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }) as typeof fetch & { Response?: typeof Response };
  // Advertise global `Response` so SDK FormData probes (`openai` uploads) match
  // the global `FormData` serialized by `normalizeFetchInit`.
  dumpingFetch.Response = Response;
  return dumpingFetch;
};

const parseRetryAfterMs = (headers?: Headers): number | undefined => {
  if (!headers) return undefined;
  const msHeader = headers.get('retry-after-ms');
  if (msHeader !== null) {
    const parsedMs = Number(msHeader.trim());
    if (Number.isFinite(parsedMs) && parsedMs >= 0) return parsedMs;
  }
  const secHeader = headers.get('retry-after');
  if (secHeader === null) return undefined;
  const trimmed = secHeader.trim();
  const parsedSec = Number(trimmed);
  if (Number.isFinite(parsedSec) && parsedSec >= 0) return Math.round(parsedSec * 1000);
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) return Math.max(0, dateMs - Date.now());
  return undefined;
};

const extractErrorMetadata = (error: unknown): {
  status?: number;
  code?: string;
  param?: string;
  type?: string;
  retryAfterMs?: number;
  message: string;
  isTimeout: boolean;
  isConnection: boolean;
} => {
  if (
    error instanceof Anthropic.APIConnectionTimeoutError
    || error instanceof OpenAI.APIConnectionTimeoutError
    || error instanceof TypeSafeTimeoutError
  ) {
    return { message: error.message, isTimeout: true, isConnection: true };
  }
  if (
    error instanceof Anthropic.APIConnectionError
    || error instanceof OpenAI.APIConnectionError
    || error instanceof TypeSafeConnectionError
  ) {
    return { message: error.message, isTimeout: false, isConnection: true };
  }
  if (error instanceof OpenAI.APIError) {
    return {
      status: error.status,
      code: typeof error.code === 'string' ? error.code : undefined,
      param: typeof error.param === 'string' ? error.param : undefined,
      type: typeof error.type === 'string' ? error.type : undefined,
      retryAfterMs: parseRetryAfterMs(error.headers),
      message: error.message,
      isTimeout: false,
      isConnection: false,
    };
  }
  if (error instanceof Anthropic.APIError) {
    const body = error.error as { error?: { type?: unknown; message?: unknown }; type?: unknown } | undefined;
    const nestedType = typeof body?.error?.type === 'string'
      ? body.error.type
      : (typeof body?.type === 'string' ? body.type : undefined);
    return {
      status: error.status,
      type: nestedType,
      retryAfterMs: parseRetryAfterMs(error.headers),
      message: error.message,
      isTimeout: false,
      isConnection: false,
    };
  }
  if (error instanceof TypeSafeApiError) {
    const retryAfterMs = error instanceof TypeSafeRateLimitError
      ? (error.retryAfterMs ?? parseRetryAfterMs(error.headers))
      : parseRetryAfterMs(error.headers);
    return {
      status: error.status,
      retryAfterMs,
      message: error.message,
      isTimeout: false,
      isConnection: false,
    };
  }
  if (error instanceof GoogleGenAiApiError) {
    let type: string | undefined;
    let message = error.message;
    const parsed = tryParseJson(error.message);
    if (typeof parsed === 'object' && parsed !== null) {
      const nested = (parsed as { error?: { message?: unknown; status?: unknown } }).error;
      if (typeof nested?.status === 'string') type = nested.status;
      if (typeof nested?.message === 'string' && nested.message.length > 0) message = nested.message;
    }
    return {
      status: error.status,
      type,
      message,
      isTimeout: type === 'DEADLINE_EXCEEDED',
      isConnection: false,
    };
  }
  if (error instanceof Error) {
    const isTimeout = error.name === 'TimeoutError' || /timed?\s*out/i.test(error.message);
    const causeCode = typeof (error.cause as { code?: unknown } | undefined)?.code === 'string'
      ? (error.cause as { code: string }).code
      : '';
    const isConnection = (error instanceof TypeError && /fetch failed/i.test(error.message))
      || /^(?:ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|UND_ERR_)/i.test(causeCode);
    return { message: error.message, isTimeout, isConnection };
  }
  return { message: String(error), isTimeout: false, isConnection: false };
};

export const classifyLlmError = (error: unknown, signal?: AbortSignal, fallbackRetryAfterMs?: number): never => {
  if (signal?.aborted) throw signal.reason ?? error;
  if (error instanceof ProviderError) throw error;

  const { status, code, param, type, retryAfterMs, message, isTimeout, isConnection } = extractErrorMetadata(error);
  const resolvedRetryAfterMs = retryAfterMs ?? fallbackRetryAfterMs;
  const retryOpts = resolvedRetryAfterMs !== undefined ? { retryAfterMs: resolvedRetryAfterMs } : {};

  if (isTimeout || status === 408 || status === 504)
    throw new ProviderError('transient', message, { cause: error, status, retryable: true, ...retryOpts });

  const messageCategory = classifyProviderErrorMessage(message, {
    includePayloadRejected: status === 400 || status === 422,
    includeAuthAndRateLimit: false,
  });

  if (
    code === 'previous_response_not_found'
    || param === 'previous_response_id'
    || messageCategory === 'session_not_found'
  ) {
    throw new ProviderError('session_not_found', message, { cause: error, status });
  }

  if (
    code === 'context_length_exceeded'
    || type === 'request_too_large'
    || status === 413
    || messageCategory === 'context_overflow'
  ) {
    throw new ProviderError('context_overflow', message, { cause: error, status });
  }

  if (status === 401 || status === 403)
    throw new ProviderError('auth', message, { cause: error, status });

  if (status === 429)
    throw new ProviderError('rate_limited', message, { cause: error, status, ...retryOpts });

  if (status !== undefined && status >= 500)
    throw new ProviderError('transient', message, { cause: error, status, ...retryOpts });

  if (isConnection)
    throw new ProviderError('transient', message, { cause: error, status, ...retryOpts });

  if (messageCategory === 'payload_rejected')
    throw new ProviderError('payload_rejected', message, { cause: error, status });

  throw new ProviderError('fatal', message, { cause: error, status });
};

export const makeTokenUsage = (
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens = 0,
  cacheWriteTokens = 0,
): TokenUsage => ({
  inputTokens,
  outputTokens,
  cacheReadTokens,
  cacheWriteTokens,
});

export const logLlmResponse = (
  log: Logger,
  info: {
    readonly label: string;
    readonly model: string;
    readonly ms: number;
    readonly usage: TokenUsage;
    readonly text: string;
    readonly reasoning?: string;
    readonly toolCalls?: readonly ToolCall[];
  },
): void => {
  const reasoning = info.reasoning?.trim();
  const text = info.text.trim();
  const tools = info.toolCalls?.map(c => c.name);
  log.withFields({
    label: info.label,
    model: info.model,
    ms: info.ms,
    in: info.usage.inputTokens,
    out: info.usage.outputTokens,
    ...(info.usage.cacheReadTokens > 0 ? { cacheRead: info.usage.cacheReadTokens } : {}),
    ...(info.usage.cacheWriteTokens > 0 ? { cacheWrite: info.usage.cacheWriteTokens } : {}),
    ...(tools && tools.length > 0 ? { tools } : {}),
    ...(reasoning ? { reasoning: previewForLog(reasoning, 200) } : {}),
    ...(text ? { text: previewForLog(text, 240) } : {}),
  }).log('LLM response');
};
