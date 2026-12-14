import { afterEach, describe, expect, it, vi } from 'vitest';

import { isContextOverflowError, LlmHttpError, postJson } from './http';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('isContextOverflowError', () => {
  it('detects standard provider context-limit errors and HTTP 413 while excluding 429 rate limits', () => {
    expect(isContextOverflowError(new LlmHttpError('Messages API', 400, '{"error":{"message":"prompt is too long: 210000 tokens > 200000"}}'))).toBe(true);
    expect(isContextOverflowError(new LlmHttpError('Custom', 413, 'payload rejected'))).toBe(true);
    expect(isContextOverflowError(new Error('wrapped', { cause: new LlmHttpError('Messages API', 400, 'prompt is too long') }))).toBe(true);

    expect(isContextOverflowError(new LlmHttpError('Messages API', 429, 'rate limit: too many tokens per minute'))).toBe(false);
    expect(isContextOverflowError(new LlmHttpError('Messages API', 400, 'invalid tool schema'))).toBe(false);
  });
});

describe('postJson transient retry', () => {
  it('retries 408/429/5xx statuses and transient network errors up to maxRetries', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('rate limited', { status: 429, headers: { 'retry-after': '0' } }))
      .mockRejectedValueOnce(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const pending = postJson<{ ok: boolean }>({
      url: 'http://x/messages',
      headers: {},
      body: { ping: 1 },
      apiName: 'Messages API',
    });

    await vi.runAllTimersAsync();
    await expect(pending).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('respects Retry-After header capped at 15s and aborts cleanly during backoff sleep', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('slow down', { status: 429, headers: { 'retry-after': '60' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const pending = postJson<{ ok: boolean }>({
      url: 'http://x/messages',
      headers: {},
      body: {},
      apiName: 'Messages API',
    });

    await vi.advanceTimersByTimeAsync(14_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const ac = new AbortController();
    const fetchMock2 = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('server error', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock2);

    const abortedPending = postJson({
      url: 'http://x/messages',
      headers: {},
      body: {},
      apiName: 'Messages API',
      signal: ac.signal,
    });
    const assertion = expect(abortedPending).rejects.toThrow('stop backoff');
    await vi.advanceTimersByTimeAsync(100);
    ac.abort(new Error('stop backoff'));
    await assertion;
    expect(fetchMock2).toHaveBeenCalledTimes(1);
  });

  it('does not retry non-retriable 4xx errors or context overflow errors', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('client error', { status: 400 }))
      .mockResolvedValueOnce(new Response('prompt is too long', { status: 500 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(postJson({
      url: 'http://x/messages',
      headers: {},
      body: {},
      apiName: 'Messages API',
    })).rejects.toBeInstanceOf(LlmHttpError);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await expect(postJson({
      url: 'http://x/messages',
      headers: {},
      body: {},
      apiName: 'Messages API',
    })).rejects.toBeInstanceOf(LlmHttpError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('retries UND_ERR_* socket errors and throws the final error after exhausting retries', async () => {
    vi.useFakeTimers();
    const err = Object.assign(new Error('upstream drop'), { code: 'UND_ERR_SOCKET' });
    const fetchMock = vi.fn<typeof fetch>().mockRejectedValue(err);
    vi.stubGlobal('fetch', fetchMock);

    const pending = postJson({
      url: 'http://x/messages',
      headers: {},
      body: {},
      apiName: 'Messages API',
    });
    const assertion = expect(pending).rejects.toBe(err);
    await vi.runAllTimersAsync();
    await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
