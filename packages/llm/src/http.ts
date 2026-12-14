import { dumpLlmPayload } from './request-dump';

const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [500, 1_500];
const MAX_RETRY_AFTER_MS = 15_000;
const RETRIABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const RETRIABLE_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ECONNABORTED',
  'ESOCKETTIMEDOUT',
]);
const RETRIABLE_NETWORK_MESSAGE_PATTERN =
  /fetch failed|socket closed|socket hang up|other side closed|econnreset|etimedout|epipe|econnrefused|terminated/i;
const CONTEXT_OVERFLOW_PATTERN =
  /prompt is too long|context_length_exceeded|maximum context length|exceeds the context window|too many tokens|input is too long|request_too_large|request too large|context window exceeded|exceeds maximum context/i;
const HTTP_413_PATTERN =
  /(?:(?:Messages|Responses|Chat Completions) API|(?:HTTP|status(?:\s*code)?)\s*:?)\s*413\b/i;

export class LlmHttpError extends Error {
  readonly status: number;
  readonly apiName: string;
  readonly responseBody: string;

  constructor(apiName: string, status: number, responseBody: string) {
    super(`${apiName} ${status}: ${responseBody}`);
    this.name = 'LlmHttpError';
    this.status = status;
    this.apiName = apiName;
    this.responseBody = responseBody;
  }
}

export const isContextOverflowError = (error: unknown): boolean => {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth++) {
    const obj = current as {
      status?: unknown;
      message?: unknown;
      data?: unknown;
      cause?: unknown;
    };
    const status = typeof obj.status === 'number' ? obj.status : undefined;
    if (status === 429) return false;
    if (status === 413) return true;
    if (typeof obj.message === 'string') {
      if (CONTEXT_OVERFLOW_PATTERN.test(obj.message) || HTTP_413_PATTERN.test(obj.message))
        return true;
    }
    if (typeof obj.data === 'string' && CONTEXT_OVERFLOW_PATTERN.test(obj.data))
      return true;
    if (obj.data && typeof obj.data === 'object') {
      try {
        if (CONTEXT_OVERFLOW_PATTERN.test(JSON.stringify(obj.data)))
          return true;
      } catch {}
    }
    current = obj.cause;
  }
  return false;
};

const parseRetryAfterMs = (header: string | null): number | undefined => {
  const trimmed = header?.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds)) return undefined;
    return Math.min(Math.ceil(seconds * 1000), MAX_RETRY_AFTER_MS);
  }
  const timestampMs = Date.parse(trimmed);
  if (!Number.isFinite(timestampMs)) return undefined;
  return Math.min(Math.max(0, timestampMs - Date.now()), MAX_RETRY_AFTER_MS);
};

const isRetriableNetworkError = (error: unknown): boolean => {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth++) {
    const obj = current as { code?: unknown; message?: unknown; cause?: unknown };
    if (typeof obj.code === 'string') {
      if (RETRIABLE_NETWORK_CODES.has(obj.code) || obj.code.startsWith('UND_ERR_'))
        return true;
    }
    if (typeof obj.message === 'string' && RETRIABLE_NETWORK_MESSAGE_PATTERN.test(obj.message))
      return true;
    current = obj.cause;
  }
  return false;
};

const sleepWithAbort = (delayMs: number, signal?: AbortSignal): Promise<void> => {
  if (signal?.aborted) return Promise.reject(signal.reason);
  if (delayMs <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
};

const computeRetryDelayMs = (attempt: number, retryAfterMs?: number): number => {
  if (retryAfterMs !== undefined) return retryAfterMs;
  const base = DEFAULT_RETRY_DELAYS_MS[attempt]!;
  return Math.round(base * (0.8 + Math.random() * 0.4));
};

export interface PostJsonParams {
  url: string;
  headers: Record<string, string>;
  body: unknown;
  timeoutSec?: number;
  signal?: AbortSignal;
  apiName: string;
  dumpId?: string;
}

export const postJson = async <T>(params: PostJsonParams): Promise<T> => {
  const { url, headers, body, timeoutSec, signal, apiName, dumpId } = params;

  const timeoutController = timeoutSec ? new AbortController() : undefined;
  const timeout = timeoutSec && timeoutController
    ? setTimeout(
        () => timeoutController.abort(new Error(`${apiName} request timed out after ${timeoutSec}s`)),
        timeoutSec * 1000,
      )
    : undefined;
  const requestSignal = signal && timeoutController
    ? AbortSignal.any([signal, timeoutController.signal])
    : signal ?? timeoutController?.signal;

  try {
    dumpLlmPayload(dumpId, 'request', body);
    const serialized = JSON.stringify(body);
    const requestHeaders = {
      'Content-Type': 'application/json',
      ...headers,
    };

    for (let attempt = 0; ; attempt++) {
      let retryAfterMs: number | undefined;
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: requestHeaders,
          body: serialized,
          ...(requestSignal ? { signal: requestSignal } : {}),
        });

        if (!res.ok) {
          const text = await res.text();
          retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'));
          throw new LlmHttpError(apiName, res.status, text);
        }

        const json = await res.json() as T;
        dumpLlmPayload(dumpId, 'response', json);
        return json;
      } catch (error) {
        if (requestSignal?.aborted || attempt >= DEFAULT_RETRY_DELAYS_MS.length)
          throw error;

        const retriable = error instanceof LlmHttpError
          ? RETRIABLE_HTTP_STATUSES.has(error.status) && !isContextOverflowError(error)
          : isRetriableNetworkError(error);
        if (!retriable) throw error;

        const delayMs = computeRetryDelayMs(attempt, retryAfterMs);
        await sleepWithAbort(delayMs, requestSignal);
      }
    }
  } finally {
    if (timeout) clearTimeout(timeout);
  }
};
