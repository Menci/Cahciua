import type { ChildProcessWithoutNullStreams } from 'node:child_process';

import type { Logger } from '@guiiai/logg';

import { AcpRpcError, AcpSessionNotFoundError } from './types';

interface PendingRequest {
  method: string;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
}

interface IncomingRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

export interface JsonRpcTransportCallbacks {
  onNotification?: (method: string, params: unknown) => void;
  onRequest?: (method: string, params: unknown) => Promise<unknown> | unknown;
  onClose?: (info: { code: number | null; signal: NodeJS.Signals | null; error?: Error }) => void;
}

const toRpcError = (err: { code?: number; message?: string; data?: unknown }): AcpRpcError => {
  const code = typeof err.code === 'number' ? err.code : -32603;
  const message = typeof err.message === 'string' ? err.message : 'Unknown JSON-RPC error';
  if (code === -32002) return new AcpSessionNotFoundError(message, err.data);
  return new AcpRpcError(code, message, err.data);
};

export const createStdioJsonRpcTransport = (
  child: ChildProcessWithoutNullStreams,
  callbacks: JsonRpcTransportCallbacks,
  logger: Logger,
) => {
  const log = logger.withContext('acp-rpc');
  const pending = new Map<number, PendingRequest>();
  let nextId = 1;
  let closed = false;
  let stdoutBuffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);

  const writeLine = (payload: Record<string, unknown>): void => {
    if (closed || child.stdin.destroyed)
      throw new Error('ACP stdio transport is closed');
    child.stdin.write(`${JSON.stringify(payload)}\n`);
  };

  const handleMessage = (rawLine: string): void => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let msg: IncomingRpcMessage;
    try {
      msg = JSON.parse(trimmed) as IncomingRpcMessage;
    } catch {
      log.withFields({ line: trimmed.slice(0, 300) }).warn('Ignoring non-JSON line from ACP stdout');
      return;
    }

    // Response to an outgoing client request
    if (msg.method === undefined && (typeof msg.id === 'number' || typeof msg.id === 'string')) {
      const numericId = Number(msg.id);
      const entry = pending.get(numericId);
      if (!entry) return;
      pending.delete(numericId);
      if (msg.error) entry.reject(toRpcError(msg.error));
      else entry.resolve(msg.result);
      return;
    }

    // Server-to-client request (expects a JSON-RPC response)
    if (typeof msg.method === 'string' && msg.id !== undefined && msg.id !== null) {
      const requestId = msg.id;
      const method = msg.method;
      void Promise.resolve()
        .then(() => {
          if (!callbacks.onRequest)
            throw new AcpRpcError(-32601, `Unsupported client method: ${method}`);
          return callbacks.onRequest(method, msg.params);
        })
        .then(result => {
          if (!closed && !child.stdin.destroyed)
            writeLine({ jsonrpc: '2.0', id: requestId, result: result ?? null });
        })
        .catch(error => {
          if (closed || child.stdin.destroyed) return;
          const code = error instanceof AcpRpcError ? error.code : -32603;
          const message = error instanceof Error ? error.message : String(error);
          writeLine({ jsonrpc: '2.0', id: requestId, error: { code, message } });
        });
      return;
    }

    // Server notification
    if (typeof msg.method === 'string') {
      callbacks.onNotification?.(msg.method, msg.params);
    }
  };

  const failAllPending = (reason: Error): void => {
    for (const entry of pending.values()) entry.reject(reason);
    pending.clear();
  };

  const finalizeClose = (info: { code: number | null; signal: NodeJS.Signals | null; error?: Error }): void => {
    if (closed) return;
    closed = true;
    const reason = info.error ?? new Error(`ACP subprocess closed (code=${info.code}, signal=${info.signal})`);
    failAllPending(reason);
    callbacks.onClose?.(info);
  };

  child.stdout.on('data', (chunk: Buffer) => {
    stdoutBuffer = Buffer.concat([stdoutBuffer, chunk]);
    let newlineIndex = stdoutBuffer.indexOf(0x0a);
    while (newlineIndex !== -1) {
      const lineBuffer = stdoutBuffer.subarray(0, newlineIndex);
      stdoutBuffer = stdoutBuffer.subarray(newlineIndex + 1);
      handleMessage(lineBuffer.toString('utf8'));
      newlineIndex = stdoutBuffer.indexOf(0x0a);
    }
  });

  child.stderr.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8').trim();
    if (text) log.withFields({ stderr: text.slice(0, 1000) }).debug('ACP stderr');
  });

  child.once('error', error => {
    log.withError(error).error('ACP subprocess error');
    finalizeClose({ code: null, signal: null, error });
  });

  child.once('exit', (code, signal) => {
    log.withFields({ code, signal }).log('ACP subprocess exited');
    finalizeClose({ code, signal });
  });

  const request = <T = unknown>(method: string, params?: unknown): Promise<T> => new Promise<T>((resolve, reject) => {
    if (closed) {
      reject(new Error(`Cannot send ACP request ${method}: transport is closed`));
      return;
    }
    const id = nextId++;
    pending.set(id, {
      method,
      resolve: result => resolve(result as T),
      reject,
    });
    try {
      writeLine({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) });
    } catch (error) {
      pending.delete(id);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });

  const notify = (method: string, params?: unknown): void => {
    if (closed) return;
    writeLine({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) });
  };

  const isClosed = (): boolean => closed;

  return {
    request,
    notify,
    isClosed,
  };
};

export type StdioJsonRpcTransport = ReturnType<typeof createStdioJsonRpcTransport>;
