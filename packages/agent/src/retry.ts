import { isProviderError } from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';

export interface RetryPolicy {
  readonly maxRetries?: number;
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
}

export interface RetryProviderCallOptions extends RetryPolicy {
  readonly signal?: AbortSignal;
  readonly logger?: Logger;
  readonly label?: string;
  /** Optional predicate to gate retries (e.g. block retry once a remote ACP prompt entered the wire). */
  readonly canRetry?: (error: unknown) => boolean;
}

export const DEFAULT_MAX_RETRIES = 2;
export const DEFAULT_RETRY_BASE_DELAY_MS = 1_000;
export const DEFAULT_RETRY_MAX_DELAY_MS = 15_000;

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

const computeDelayMs = (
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

/**
 * Single bounded, abortable retry helper honoring `ProviderError.retryable`
 * and server `Retry-After` hints across LLM and ACP pre-send operations.
 */
export const retryProviderCall = async <T>(
  fn: (attempt: number) => Promise<T>,
  options: RetryProviderCallOptions = {},
): Promise<T> => {
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS;

  for (let attempt = 0; ; attempt++) {
    options.signal?.throwIfAborted();
    try {
      return await fn(attempt);
    } catch (error) {
      if (options.signal?.aborted) throw error;
      const retryable = isProviderError(error) && error.retryable;
      const allowed = options.canRetry ? options.canRetry(error) : true;
      if (!retryable || !allowed || attempt >= maxRetries) throw error;

      const delayMs = computeDelayMs(attempt, baseDelayMs, maxDelayMs, error.retryAfterMs);
      options.logger?.withError(error).withFields({
        ...(options.label ? { label: options.label } : {}),
        attempt: attempt + 1,
        maxRetries,
        delayMs,
        category: error.category,
      }).warn('Retryable provider error; backing off before retry');

      await abortableSleep(delayMs, options.signal);
    }
  }
};
