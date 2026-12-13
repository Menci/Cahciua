import { dumpLlmPayload } from './request-dump';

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
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...headers,
      },
      body: serialized,
      ...(requestSignal ? { signal: requestSignal } : {}),
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`${apiName} ${res.status}: ${text}`);
    }

    const json = await res.json() as T;
    dumpLlmPayload(dumpId, 'response', json);
    return json;
  } finally {
    if (timeout) clearTimeout(timeout);
  }
};
