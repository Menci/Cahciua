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
  }
}

export const isProviderError = (
  error: unknown,
  category?: ProviderErrorCategory,
): error is ProviderError =>
  error instanceof ProviderError && (category === undefined || error.category === category);
