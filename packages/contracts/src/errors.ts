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

export const isAbortError = (error: unknown): boolean =>
  isProviderError(error, 'aborted')
  || (error instanceof Error && error.name === 'AbortError');

const SESSION_NOT_FOUND_PATTERNS = [
  /previous_response_id/i,
  /previous response\b.*\bnot found/i,
  /response\b.*\bnot found/i,
  /response[_ ]not[_ ]found/i,
  /no such response/i,
];

const CONTEXT_OVERFLOW_PATTERNS = [
  /context[_ -]?length/i,
  /maximum context/i,
  /prompt.*too long/i,
  /too many tokens/i,
  /input[_ -]?too[_ -]?long/i,
  /exceeds the model's maximum/i,
  /exceeds the maximum number of tokens/i,
  /token count.*exceeds/i,
  /tokens? > \d+/i,
  /context window/i,
];

const RATE_LIMIT_PATTERNS = [
  /\bquota\b/i,
  /rate[_ -]?limit/i,
  /too many requests/i,
  /\b429\b/,
  /\bhigh traffic\b/i,
  /\bcapacity\b.*\bexhausted\b|\bexhausted\b.*\bcapacity\b/i,
];

const AUTH_ERROR_PATTERNS = [
  /\bunauthenticated\b/i,
  /\bunauthorized\b/i,
  /login required/i,
  /invalid[_ ]api[_ ]key/i,
  /\bsign in\b/i,
];

const PAYLOAD_REJECTED_PATTERNS = [
  /could not process image/i,
  /invalid image/i,
  /unsupported image/i,
  /image.*too large/i,
  /content[_ ]?policy/i,
  /\bsafety\b/i,
  /\bmoderation\b/i,
  /\bblocked\b/i,
];

const matchesAny = (text: string, patterns: readonly RegExp[]): boolean =>
  patterns.some(pattern => pattern.test(text));

export type MessageClassifiedCategory =
  | 'session_not_found'
  | 'context_overflow'
  | 'rate_limited'
  | 'auth'
  | 'payload_rejected';

/**
 * Shared provider error-message classifier used by both `@cahciua/llm` and
 * `@cahciua/acp` so text-based error taxonomy never drifts across transports.
 * Protocol-specific HTTP status codes and JSON-RPC error codes are checked by
 * each transport ahead of (or alongside) this fallback.
 */
export const classifyProviderErrorMessage = (
  message: string,
  options?: { readonly includePayloadRejected?: boolean; readonly includeAuthAndRateLimit?: boolean },
): MessageClassifiedCategory | null => {
  if (matchesAny(message, SESSION_NOT_FOUND_PATTERNS)) return 'session_not_found';
  if (matchesAny(message, CONTEXT_OVERFLOW_PATTERNS)) return 'context_overflow';
  if (options?.includeAuthAndRateLimit !== false) {
    if (matchesAny(message, RATE_LIMIT_PATTERNS)) return 'rate_limited';
    if (matchesAny(message, AUTH_ERROR_PATTERNS)) return 'auth';
  }
  if (options?.includePayloadRejected && matchesAny(message, PAYLOAD_REJECTED_PATTERNS))
    return 'payload_rejected';
  return null;
};
