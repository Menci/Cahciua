import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { Readable, Writable } from 'node:stream';

import {
  client as createSdkClientApp,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
} from '@agentclientprotocol/sdk/unstable';
import type {
  AgentRequestMethod,
  AgentRequestParamsByMethod,
  AgentRequestResponsesByMethod,
  ClientConnection,
  RequestPermissionResponse,
  SessionNotification,
  Usage as SdkUsage,
} from '@agentclientprotocol/sdk/unstable';
import { emptyTokenUsage, ProviderError } from '@cahciua/contracts';
import type { TokenUsage } from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';

import type { AcpProviderAdapter, AcpSpawnSpec } from './agy-provider';
import type { AcpContentBlock } from './encode-image';
import type { AcpEndpoint } from './index';

const CANCEL_GRACE_MS = 5_000;
const SHUTDOWN_GRACE_MS = 3_000;

const CONTEXT_OVERFLOW_PATTERN = /context[_ -]?length|prompt.*too long|too many tokens|context window|input[_ -]?too[_ -]?long/i;

export interface AcpMcpServerConfig {
  type: 'http';
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
}

export interface AcpSessionParams {
  cwd: string;
  mcpServers: AcpMcpServerConfig[];
  meta?: Record<string, unknown>;
}

export interface AcpClientDeps {
  endpoint: AcpEndpoint;
  provider: AcpProviderAdapter;
  logger: Logger;
  spawnProcess?: (spec: AcpSpawnSpec, cwd: string) => ChildProcessWithoutNullStreams;
}

export interface AcpRawTurnResult {
  readonly stopReason: string;
  readonly text: string;
  readonly thoughts: string;
  readonly usage: TokenUsage;
}

interface ActiveTurnState {
  sessionId: string;
  latestPromptSeq: number;
  inFlightPrompts: number;
  textChunks: string[];
  thoughtChunks: string[];
  usage: TokenUsage;
  timeoutMs: number;
  watchdog?: ReturnType<typeof setTimeout>;
  cancelGraceTimer?: ReturnType<typeof setTimeout>;
  timedOut: boolean;
  cancelled: boolean;
  cancelReason?: unknown;
  settled: boolean;
  resolveTurn: (result: AcpRawTurnResult) => void;
  rejectTurn: (error: Error) => void;
}

const defaultSpawn = (spec: AcpSpawnSpec, cwd: string): ChildProcessWithoutNullStreams =>
  spawn(spec.command, spec.args, {
    cwd,
    env: spec.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

const addSdkUsage = (target: TokenUsage, raw?: SdkUsage | null): void => {
  if (!raw) return;
  target.inputTokens += raw.inputTokens ?? 0;
  target.outputTokens += raw.outputTokens ?? 0;
  target.cacheReadTokens += raw.cachedReadTokens ?? 0;
  target.cacheWriteTokens += raw.cachedWriteTokens ?? 0;
};

const formatErrorData = (data: unknown): string => {
  if (data === undefined || data === null) return '';
  if (typeof data === 'string') return data;
  try {
    return JSON.stringify(data);
  } catch {
    return String(data);
  }
};

const mapAcpError = (error: unknown): Error => {
  if (error instanceof ProviderError) return error;
  if (error instanceof RequestError) {
    const dataText = formatErrorData(error.data);
    const fullText = dataText ? `${error.message} (${dataText})` : error.message;
    if (error.code === -32002)
      return new ProviderError('session_not_found', fullText, { cause: error });
    if (CONTEXT_OVERFLOW_PATTERN.test(fullText))
      return new ProviderError('context_overflow', fullText, { cause: error });
    return new ProviderError('fatal', `ACP RPC ${error.code}: ${fullText}`, { cause: error });
  }
  const message = error instanceof Error ? error.message : String(error);
  if (CONTEXT_OVERFLOW_PATTERN.test(message))
    return new ProviderError('context_overflow', message, { cause: error });
  return new ProviderError('transient', message, { cause: error });
};

const isConnectionOpen = (conn: ClientConnection | null): conn is ClientConnection =>
  conn !== null && !conn.signal.aborted;

// Filter stray non-JSON stdout lines so ndJsonStream never writes JSON-RPC parse
// error responses back onto the ACP subprocess stdin stream.
const createJsonLineFilter = (log: Logger): TransformStream<Uint8Array, Uint8Array> => {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let pending = '';

  const forwardLine = (line: string, controller: TransformStreamDefaultController<Uint8Array>): void => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      log.withFields({ line: trimmed.slice(0, 300) }).warn('Ignoring non-JSON line from ACP stdout');
      return;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      log.withFields({ line: trimmed.slice(0, 300) }).warn('Ignoring non-JSON-RPC line from ACP stdout');
      return;
    }
    controller.enqueue(encoder.encode(`${trimmed}\n`));
  };

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      pending += decoder.decode(chunk, { stream: true });
      let newlineIndex = pending.indexOf('\n');
      while (newlineIndex !== -1) {
        const line = pending.slice(0, newlineIndex);
        pending = pending.slice(newlineIndex + 1);
        forwardLine(line, controller);
        newlineIndex = pending.indexOf('\n');
      }
    },
    flush(controller) {
      pending += decoder.decode();
      if (pending) forwardLine(pending, controller);
    },
  });
};

const requestAgent = async <Method extends AgentRequestMethod>(
  conn: ClientConnection,
  method: Method,
  params: AgentRequestParamsByMethod[Method],
): Promise<AgentRequestResponsesByMethod[Method]> => {
  try {
    return await conn.agent.request(method, params);
  } catch (error) {
    throw mapAcpError(error);
  }
};

export const createAcpClient = (deps: AcpClientDeps) => {
  const log = deps.logger.withContext(`acp:${deps.endpoint.name}`);
  const spawnFn = deps.spawnProcess ?? defaultSpawn;

  let child: ChildProcessWithoutNullStreams | null = null;
  let connection: ClientConnection | null = null;
  let connectingChild: ChildProcessWithoutNullStreams | null = null;
  let connectingConn: ClientConnection | null = null;
  let startPromise: Promise<ClientConnection> | null = null;
  let resolvedWorkspaceCwd: string | null = null;
  let disposed = false;

  const activeTurns = new Map<string, ActiveTurnState>();
  const exitListeners = new Set<() => void>();

  const onProcessExit = (listener: () => void): (() => void) => {
    exitListeners.add(listener);
    return () => {
      exitListeners.delete(listener);
    };
  };

  const clearTimers = (state: ActiveTurnState): void => {
    if (state.watchdog) {
      clearTimeout(state.watchdog);
      state.watchdog = undefined;
    }
    if (state.cancelGraceTimer) {
      clearTimeout(state.cancelGraceTimer);
      state.cancelGraceTimer = undefined;
    }
  };

  const sendCancelNotification = (conn: ClientConnection, sessionId: string): Promise<void> =>
    conn.agent.notify(methods.agent.session.cancel, { sessionId }).catch(error => {
      if (!conn.signal.aborted && !disposed)
        log.withError(error).withFields({ sessionId }).debug('Failed to send ACP session/cancel');
    });

  const resetWatchdog = (state: ActiveTurnState): void => {
    if (state.settled || state.timedOut || state.cancelled) return;
    if (state.watchdog) clearTimeout(state.watchdog);
    state.watchdog = setTimeout(() => {
      if (state.settled || state.cancelled) return;
      state.timedOut = true;
      log.withFields({ sessionId: state.sessionId, timeoutMs: state.timeoutMs }).warn('ACP turn idle timeout reached; sending session/cancel');
      if (isConnectionOpen(connection)) void sendCancelNotification(connection, state.sessionId);
      state.cancelGraceTimer = setTimeout(() => {
        if (state.settled) return;
        state.settled = true;
        clearTimers(state);
        activeTurns.delete(state.sessionId);
        state.rejectTurn(new ProviderError('transient', `ACP turn timed out after ${state.timeoutMs}ms`));
      }, CANCEL_GRACE_MS);
    }, state.timeoutMs);
  };

  const handleSessionUpdate = (notification: SessionNotification): void => {
    const state = activeTurns.get(notification.sessionId);
    if (!state || state.settled) return;

    resetWatchdog(state);
    const { update } = notification;
    if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
      state.textChunks.push(update.content.text);
    } else if (update.sessionUpdate === 'agent_thought_chunk' && update.content.type === 'text') {
      state.thoughtChunks.push(update.content.text);
    }
  };

  const failActiveTurns = (error: Error): void => {
    for (const [sessionId, state] of activeTurns) {
      if (state.settled) continue;
      state.settled = true;
      clearTimers(state);
      activeTurns.delete(sessionId);
      state.rejectTurn(error);
    }
  };

  const ensureWorkspace = async (): Promise<string> => {
    resolvedWorkspaceCwd ??= await deps.provider.prepareWorkspace(deps.endpoint);
    return resolvedWorkspaceCwd;
  };

  const ensureStarted = (): Promise<ClientConnection> => {
    if (disposed) return Promise.reject(new ProviderError('fatal', `ACP client ${deps.endpoint.name} has been disposed`));
    if (connection) {
      if (!connection.signal.aborted) return Promise.resolve(connection);
      connection = null;
      child = null;
      startPromise = null;
    }

    startPromise ??= (async () => {
      let proc: ChildProcessWithoutNullStreams | null = null;
      let conn: ClientConnection | null = null;

      try {
        const cwd = await ensureWorkspace();
        if (disposed) throw new ProviderError('fatal', `ACP client ${deps.endpoint.name} has been disposed`);

        const spec = deps.provider.buildSpawnSpec(deps.endpoint, cwd);
        log.withFields({ command: spec.command, args: spec.args, cwd }).log('Starting ACP subprocess');

        const spawned = spawnFn(spec, cwd);
        proc = spawned;
        spawned.stderr.on('data', (chunk: Buffer) => {
          const text = chunk.toString('utf8').trim();
          if (text) log.withFields({ stderr: text.slice(0, 1000) }).debug('ACP stderr');
        });

        const sdkApp = createSdkClientApp({ name: `cahciua:${deps.endpoint.name}` })
          .onNotification(methods.client.session.update, ({ params }) => {
            handleSessionUpdate(params);
          })
          // Tools are exposed exclusively via loopback MCP; cancel any host permission prompt.
          .onRequest<unknown, RequestPermissionResponse>(
            methods.client.session.requestPermission,
            params => params,
            () => {
              log.warn('Cancelled unexpected ACP session/request_permission');
              return { outcome: { outcome: 'cancelled' } };
            },
          );

        const input = (Readable.toWeb(spawned.stdout) as ReadableStream<Uint8Array>)
          .pipeThrough(createJsonLineFilter(log));
        const output = Writable.toWeb(spawned.stdin) as WritableStream<Uint8Array>;
        const activeConn = sdkApp.connect(ndJsonStream(output, input));
        conn = activeConn;

        spawned.stdin.on('error', error => {
          if (activeConn.signal.aborted || disposed) return;
          log.withError(error).debug('ACP stdin error');
        });
        spawned.stdout.on('error', error => {
          if (activeConn.signal.aborted || disposed) return;
          log.withError(error).debug('ACP stdout error');
        });

        let teardownHandled = false;
        const handleTeardown = (reason: Error): void => {
          if (teardownHandled) return;
          teardownHandled = true;
          if (connection === activeConn) {
            connection = null;
            child = null;
            startPromise = null;
          }
          if (connectingConn === activeConn) {
            connectingConn = null;
            connectingChild = null;
          }
          if (!activeConn.signal.aborted) activeConn.close(reason);
          failActiveTurns(new ProviderError('transient', reason.message, { cause: reason }));
          for (const listener of exitListeners) listener();
        };

        spawned.once('error', error => {
          log.withError(error).error('ACP subprocess error');
          handleTeardown(error);
        });

        spawned.once('exit', (code, signal) => {
          log.withFields({ code, signal }).log('ACP subprocess exited');
          handleTeardown(new Error(`ACP subprocess exited unexpectedly (code=${code}, signal=${signal})`));
        });

        void activeConn.closed.then(() => {
          const reason = activeConn.signal.reason instanceof Error
            ? activeConn.signal.reason
            : new Error('ACP connection closed');
          handleTeardown(reason);
        });

        connectingChild = spawned;
        connectingConn = activeConn;

        await requestAgent(activeConn, methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {},
          clientInfo: { name: 'cahciua', version: '1.0.0' },
        });
        if (disposed) throw new ProviderError('fatal', `ACP client ${deps.endpoint.name} has been disposed`);

        // Publish `connection` only after `initialize` succeeds so concurrent callers never skip handshake.
        connectingChild = null;
        connectingConn = null;
        child = spawned;
        connection = activeConn;
        startPromise = null;

        log.log('ACP subprocess initialized');
        return activeConn;
      } catch (error) {
        if (connectingConn === conn) connectingConn = null;
        if (connectingChild === proc) connectingChild = null;
        if (connection === conn) connection = null;
        if (child === proc) child = null;
        startPromise = null;
        conn?.close(error);
        if (proc) {
          try { proc.kill('SIGTERM'); } catch {}
        }
        throw error;
      }
    })();

    return startPromise;
  };

  const dispatchPrompt = (state: ActiveTurnState, conn: ClientConnection, prompt: AcpContentBlock[]): void => {
    const seq = ++state.latestPromptSeq;
    state.inFlightPrompts++;
    resetWatchdog(state);

    void requestAgent(conn, methods.agent.session.prompt, {
      sessionId: state.sessionId,
      prompt,
    }).then(raw => {
      state.inFlightPrompts--;
      addSdkUsage(state.usage, raw?.usage);
      if (state.settled) return;

      // Under AGY mid-turn steering, a newer prompt takes ownership of continuation.
      if (seq < state.latestPromptSeq) return;

      state.settled = true;
      clearTimers(state);
      activeTurns.delete(state.sessionId);
      if (state.timedOut) {
        state.rejectTurn(new ProviderError('transient', `ACP turn timed out after ${state.timeoutMs}ms`));
        return;
      }
      if (state.cancelled) {
        state.rejectTurn(new ProviderError('aborted', 'ACP turn cancelled', { cause: state.cancelReason }));
        return;
      }
      state.resolveTurn({
        stopReason: raw?.stopReason ?? 'end_turn',
        text: state.textChunks.join(''),
        thoughts: state.thoughtChunks.join(''),
        usage: { ...state.usage },
      });
    }).catch(error => {
      state.inFlightPrompts--;
      if (state.settled) return;

      if (seq < state.latestPromptSeq && state.inFlightPrompts > 0) {
        log.withError(error).withFields({ sessionId: state.sessionId, seq }).warn('Superseded ACP prompt rejected while steering continues');
        return;
      }

      state.settled = true;
      clearTimers(state);
      activeTurns.delete(state.sessionId);
      state.rejectTurn(mapAcpError(error));
    });
  };

  const createSession = async (params: AcpSessionParams): Promise<string> => {
    const conn = await ensureStarted();
    const response = await requestAgent(conn, methods.agent.session.new, {
      cwd: params.cwd,
      mcpServers: params.mcpServers,
      ...(params.meta ? { _meta: params.meta } : {}),
    });
    if (!response?.sessionId) throw new ProviderError('fatal', 'ACP session/new returned no sessionId');
    return response.sessionId;
  };

  const resumeSession = async (sessionId: string, params: AcpSessionParams): Promise<void> => {
    const conn = await ensureStarted();
    await requestAgent(conn, methods.agent.session.resume, {
      sessionId,
      cwd: params.cwd,
      mcpServers: params.mcpServers,
      ...(params.meta ? { _meta: params.meta } : {}),
    });
  };

  const closeSession = async (sessionId: string): Promise<void> => {
    if (!isConnectionOpen(connection)) return;
    try {
      await requestAgent(connection, methods.agent.session.close, { sessionId });
    } catch (error) {
      log.withError(error).withFields({ sessionId }).debug('Ignoring error while closing ACP session');
    }
  };

  const setConfigOption = async (sessionId: string, configId: string, value: string): Promise<void> => {
    const conn = await ensureStarted();
    await requestAgent(conn, methods.agent.session.setConfigOption, { sessionId, configId, value });
  };

  const cancelTurn = (sessionId: string, reason?: unknown): void => {
    const state = activeTurns.get(sessionId);
    if (state && !state.settled) {
      if (!state.cancelled) {
        state.cancelled = true;
        state.cancelReason = reason;
        if (state.watchdog) {
          clearTimeout(state.watchdog);
          state.watchdog = undefined;
        }
        state.cancelGraceTimer ??= setTimeout(() => {
          if (state.settled) return;
          state.settled = true;
          clearTimers(state);
          activeTurns.delete(state.sessionId);
          state.rejectTurn(new ProviderError('aborted', 'ACP turn cancel grace period elapsed', { cause: state.cancelReason }));
        }, CANCEL_GRACE_MS);
      }
    }
    if (isConnectionOpen(connection))
      void sendCancelNotification(connection, sessionId);
  };

  const runTurn = async (
    sessionId: string,
    prompt: AcpContentBlock[],
    timeoutMs: number,
  ): Promise<AcpRawTurnResult> => {
    if (activeTurns.has(sessionId))
      throw new ProviderError('fatal', `ACP session ${sessionId} already has an active turn`);
    const conn = await ensureStarted();

    return await new Promise<AcpRawTurnResult>((resolveTurn, rejectTurn) => {
      const state: ActiveTurnState = {
        sessionId,
        latestPromptSeq: 0,
        inFlightPrompts: 0,
        textChunks: [],
        thoughtChunks: [],
        usage: emptyTokenUsage(),
        timeoutMs,
        timedOut: false,
        cancelled: false,
        settled: false,
        resolveTurn,
        rejectTurn,
      };
      activeTurns.set(sessionId, state);
      dispatchPrompt(state, conn, prompt);
    });
  };

  const steerTurn = (sessionId: string, prompt: AcpContentBlock[]): boolean => {
    const state = activeTurns.get(sessionId);
    if (!state || state.settled || state.timedOut || state.cancelled) return false;
    if (!isConnectionOpen(connection)) return false;
    dispatchPrompt(state, connection, prompt);
    return true;
  };

  const touchTurnActivity = (sessionId: string): void => {
    const state = activeTurns.get(sessionId);
    if (state) resetWatchdog(state);
  };

  const dispose = async (): Promise<void> => {
    if (disposed) return;
    disposed = true;
    exitListeners.clear();

    const proc = child ?? connectingChild;
    const conn = connection ?? connectingConn;
    const cancelPromises = isConnectionOpen(conn)
      ? [...activeTurns.keys()].map(sessionId => sendCancelNotification(conn, sessionId))
      : [];

    failActiveTurns(new ProviderError('aborted', `ACP client ${deps.endpoint.name} disposed`));

    child = null;
    connection = null;
    connectingChild = null;
    connectingConn = null;
    startPromise = null;

    if (cancelPromises.length > 0) await Promise.allSettled(cancelPromises);
    conn?.close(new Error(`ACP client ${deps.endpoint.name} disposed`));

    if (!proc) return;
    try { proc.stdin.end(); } catch {}

    if (proc.exitCode !== null || proc.signalCode !== null) return;

    await new Promise<void>(resolve => {
      const killTimer = setTimeout(() => {
        try { proc.kill('SIGKILL'); } catch {}
        resolve();
      }, SHUTDOWN_GRACE_MS);

      proc.once('exit', () => {
        clearTimeout(killTimer);
        resolve();
      });

      try {
        proc.kill('SIGTERM');
      } catch {
        clearTimeout(killTimer);
        resolve();
      }
    });
  };

  return {
    provider: deps.provider,
    endpoint: deps.endpoint,
    ensureWorkspace,
    createSession,
    resumeSession,
    closeSession,
    setConfigOption,
    cancelTurn,
    runTurn,
    steerTurn,
    touchTurnActivity,
    onProcessExit,
    dispose,
  };
};

export type AcpClient = ReturnType<typeof createAcpClient>;
