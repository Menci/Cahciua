import { isNonRetriableEnrichmentError } from './enrich';
import { isProviderError } from './errors';

export const DEFAULT_MAX_RETRIES = 2;
export const DEFAULT_RETRY_BASE_DELAY_MS = 1_000;
export const DEFAULT_RETRY_MAX_DELAY_MS = 15_000;

const TRANSIENT_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
]);

const TIMEOUT_MESSAGE_RE = /timed?\s*out/i;

export const isProgrammerError = (error: unknown): boolean =>
  error instanceof ReferenceError
  || error instanceof RangeError
  || error instanceof SyntaxError
  || (error instanceof TypeError && !/fetch failed/i.test(error.message));

const hasTransientHttpStatus = (status: unknown): boolean =>
  typeof status === 'number' && (status === 408 || status === 429 || (status >= 500 && status <= 599));

/**
 * Classifies whether an error represents a transient network, timeout, rate-limit,
 * or upstream availability failure that is safe to retry with backoff.
 */
export const isTransientError = (error: unknown): boolean => {
  if (isProviderError(error)) return error.retryable;
  if (isNonRetriableEnrichmentError(error)) return false;
  if (isProgrammerError(error)) return false;

  let current: unknown = error;
  for (let depth = 0; depth < 5 && typeof current === 'object' && current !== null; depth++) {
    const rec = current as {
      name?: unknown;
      message?: unknown;
      code?: unknown;
      status?: unknown;
      cause?: unknown;
    };
    if (isProviderError(current)) return current.retryable;
    if (isNonRetriableEnrichmentError(current)) return false;
    if (rec.name === 'TimeoutError') return true;
    if (typeof rec.code === 'string' && TRANSIENT_ERROR_CODES.has(rec.code)) return true;
    if (hasTransientHttpStatus(rec.status)) return true;
    if (current instanceof TypeError && /fetch failed/i.test(current.message)) return true;
    if (typeof rec.message === 'string' && TIMEOUT_MESSAGE_RE.test(rec.message)) return true;
    current = rec.cause;
  }
  return false;
};

export interface RetryPolicy {
  readonly maxRetries?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  readonly maxRetryTimeMs?: number;
}

export interface RetryAttemptInfo {
  readonly error: unknown;
  /** 1-based retry index (1 for the first retry after the initial attempt fails). */
  readonly attempt: number;
  readonly maxRetries: number;
  readonly delayMs: number;
}

export interface RetryTransientOptions extends RetryPolicy {
  readonly signal?: AbortSignal;
  readonly shouldRetry?: (error: unknown, attempt: number) => boolean;
  readonly getRetryAfterMs?: (error: unknown) => number | undefined;
  readonly onRetry?: (info: RetryAttemptInfo) => void;
}

const abortableSleep = (ms: number, signal?: AbortSignal): Promise<void> => {
  if (ms <= 0) {
    signal?.throwIfAborted();
    return Promise.resolve();
  }
  if (signal?.aborted)
    return Promise.reject(signal.reason ?? new Error('Aborted'));

  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('Aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
};

const computeBackoffDelayMs = (
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  retryAfterMs?: number,
): number => {
  if (retryAfterMs !== undefined)
    return Math.min(maxDelayMs, Math.max(0, retryAfterMs));
  const exp = Math.min(maxDelayMs, baseDelayMs * (2 ** attempt));
  const jitter = 0.8 + Math.random() * 0.4;
  return Math.min(maxDelayMs, Math.round(exp * jitter));
};

const defaultRetryAfterMs = (error: unknown): number | undefined =>
  isProviderError(error) ? error.retryAfterMs : undefined;

/**
 * Single workspace-wide transient retry primitive supporting bounded or unbounded
 * retries, exponential backoff with jitter, `Retry-After` hints, total wall-clock
 * budgets, and immediate `AbortSignal` cancellation.
 */
export const retryTransient = async <T>(
  fn: (attempt: number) => Promise<T>,
  options: RetryTransientOptions = {},
): Promise<T> => {
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS;
  const shouldRetry = options.shouldRetry ?? isTransientError;
  const getRetryAfterMs = options.getRetryAfterMs ?? defaultRetryAfterMs;
  const deadlineMs = options.maxRetryTimeMs !== undefined
    ? Date.now() + options.maxRetryTimeMs
    : undefined;

  for (let attempt = 0; ; attempt++) {
    options.signal?.throwIfAborted();
    try {
      return await fn(attempt);
    } catch (error) {
      if (options.signal?.aborted) throw error;
      if (attempt >= maxRetries || !shouldRetry(error, attempt)) throw error;

      let delayMs = computeBackoffDelayMs(attempt, baseDelayMs, maxDelayMs, getRetryAfterMs(error));
      if (deadlineMs !== undefined) {
        const remainingMs = deadlineMs - Date.now();
        if (remainingMs <= 0) throw error;
        delayMs = Math.min(delayMs, remainingMs);
      }

      options.onRetry?.({
        error,
        attempt: attempt + 1,
        maxRetries,
        delayMs,
      });

      await abortableSleep(delayMs, options.signal);
    }
  }
};

/**
 * Races an operation promise against an optional `AbortSignal`, suppressing
 * unhandled rejections if the underlying promise settles after cancellation.
 */
export const raceWithAbort = <T>(
  promise: Promise<T>,
  signal?: AbortSignal,
  mapAbortError?: (reason: unknown) => unknown,
): Promise<T> => {
  if (!signal) return promise;
  const toAbortError = (): unknown => (mapAbortError ? mapAbortError(signal.reason) : signal.reason);
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(toAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(toAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      error => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
};
