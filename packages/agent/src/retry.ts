import {
  DEFAULT_MAX_RETRIES,
  DEFAULT_RETRY_BASE_DELAY_MS,
  DEFAULT_RETRY_MAX_DELAY_MS,
  isProviderError,
  retryTransient,
} from '@cahciua/contracts';
import type { RetryPolicy } from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';

export {
  DEFAULT_MAX_RETRIES,
  DEFAULT_RETRY_BASE_DELAY_MS,
  DEFAULT_RETRY_MAX_DELAY_MS,
};
export type { RetryPolicy };

export interface RetryProviderCallOptions extends RetryPolicy {
  readonly signal?: AbortSignal;
  readonly logger?: Logger;
  readonly label?: string;
  /** Optional predicate to gate retries (e.g. block retry once a remote ACP prompt entered the wire). */
  readonly canRetry?: (error: unknown) => boolean;
}

/**
 * Bounded, abortable provider retry wrapper built on `@cahciua/contracts`
 * `retryTransient`, restricting retries strictly to retryable `ProviderError`s.
 */
export const retryProviderCall = async <T>(
  fn: (attempt: number) => Promise<T>,
  options: RetryProviderCallOptions = {},
): Promise<T> =>
  await retryTransient(fn, {
    maxRetries: options.maxRetries,
    baseDelayMs: options.baseDelayMs,
    maxDelayMs: options.maxDelayMs,
    maxRetryTimeMs: options.maxRetryTimeMs,
    signal: options.signal,
    shouldRetry: error =>
      isProviderError(error)
      && error.retryable
      && (options.canRetry ? options.canRetry(error) : true),
    onRetry: ({ error, attempt, maxRetries, delayMs }) => {
      options.logger?.withError(error).withFields({
        ...(options.label ? { label: options.label } : {}),
        attempt,
        maxRetries,
        delayMs,
        ...(isProviderError(error) ? { category: error.category } : {}),
      }).warn('Retryable provider error; backing off before retry');
    },
  });
