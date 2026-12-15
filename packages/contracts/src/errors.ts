export type ProviderErrorCategory =
  | 'context_overflow'
  | 'payload_rejected'
  | 'session_not_found'
  | 'rate_limited'
  | 'transient'
  | 'auth'
  | 'aborted'
  | 'fatal';

export interface ProviderErrorOptions {
  status?: number;
  retryable?: boolean;
  /** Optional server-suggested retry delay in milliseconds (e.g. from `Retry-After`). */
  retryAfterMs?: number;
  cause?: unknown;
}

/**
 * Protocol-neutral error raised at LLM and ACP boundaries so upper layers
 * branch on `category` and `retryable` without inspecting HTTP status codes,
 * JSON-RPC error numbers, or provider error strings.
 */
export class ProviderError extends Error {
  readonly category: ProviderErrorCategory;
  readonly status?: number;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;

  constructor(
    category: ProviderErrorCategory,
    message: string,
    options: ProviderErrorOptions = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'ProviderError';
    this.category = category;
    if (options.status !== undefined) this.status = options.status;
    this.retryable = options.retryable ?? (category === 'rate_limited' || category === 'transient');
    if (options.retryAfterMs !== undefined && Number.isFinite(options.retryAfterMs) && options.retryAfterMs >= 0)
      this.retryAfterMs = options.retryAfterMs;
  }
}

export const isProviderError = (
  error: unknown,
  category?: ProviderErrorCategory,
): error is ProviderError =>
  error instanceof ProviderError && (category === undefined || error.category === category);
