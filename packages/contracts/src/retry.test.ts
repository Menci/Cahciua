import { describe, expect, it, vi } from 'vitest';

import { NonRetriableEnrichmentError } from './enrich';
import { ProviderError } from './errors';
import { isProgrammerError, isTransientError, retryTransient } from './retry';

describe('retryTransient and isTransientError', () => {
  it('classifies transient vs permanent and programmer errors accurately', () => {
    expect(isTransientError(new ProviderError('transient', 'boom'))).toBe(true);
    expect(isTransientError(new ProviderError('rate_limited', '429', { retryAfterMs: 250 }))).toBe(true);
    expect(isTransientError(new ProviderError('auth', '401'))).toBe(false);
    expect(isTransientError(new NonRetriableEnrichmentError('corrupt'))).toBe(false);
    expect(isTransientError(new DOMException('timed out', 'TimeoutError'))).toBe(true);
    expect(isTransientError(new TypeError('fetch failed'))).toBe(true);
    expect(isTransientError(new TypeError('cannot read properties of undefined'))).toBe(false);
    expect(isProgrammerError(new TypeError('cannot read properties of undefined'))).toBe(true);
    expect(isProgrammerError(new TypeError('fetch failed'))).toBe(false);

    const connReset = Object.assign(new Error('socket hung up'), { code: 'ECONNRESET' });
    expect(isTransientError(new Error('wrapper', { cause: connReset }))).toBe(true);
    expect(isTransientError(Object.assign(new Error('HTTP 503'), { status: 503 }))).toBe(true);
    expect(isTransientError(Object.assign(new Error('HTTP 404'), { status: 404 }))).toBe(false);
  });

  it('retries transient failures up to maxRetries, stops on caller abort, and propagates non-transient errors', async () => {
    let calls = 0;
    const onRetry = vi.fn();
    const res = await retryTransient(async () => {
      calls++;
      if (calls < 3) throw new DOMException('timed out', 'TimeoutError');
      return 'ok';
    }, { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 5, onRetry });
    expect(res).toBe('ok');
    expect(calls).toBe(3);
    expect(onRetry).toHaveBeenCalledTimes(2);

    let permanentCalls = 0;
    await expect(retryTransient(async () => {
      permanentCalls++;
      throw new ProviderError('auth', 'bad key');
    }, { maxRetries: 3, baseDelayMs: 1 })).rejects.toThrow('bad key');
    expect(permanentCalls).toBe(1);

    const ac = new AbortController();
    ac.abort(new Error('cancelled'));
    await expect(retryTransient(async () => 'never', { signal: ac.signal })).rejects.toThrow('cancelled');
  });
});
