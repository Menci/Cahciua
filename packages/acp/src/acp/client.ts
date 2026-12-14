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
} from '@agentclientprotocol/sdk/unstable';
import type { Logger } from '@guiiai/logg';

import {
  AcpRpcError,
  AcpSessionNotFoundError,
  addAcpUsage,
  createEmptyAcpUsage,
} from './types';
import type {
  AcpContentBlock,
  AcpEndpoint,
  AcpMcpServerConfig,
  AcpPromptResult,
  AcpProviderAdapter,
  AcpSessionUpdate,
  AcpSpawnSpec,
  AcpUsage,
} from './types';

const CANCEL_GRACE_MS = 5_000;
const SHUTDOWN_GRACE_MS = 3_000;

export interface AcpClientDeps {
  endpoint: AcpEndpoint;
  provider: AcpProviderAdapter;
  logger: Logger;
  spawnProcess?: (spec: AcpSpawnSpec, cwd: string) => ChildProcessWithoutNullStreams;
}

export interface AcpSessionParams {
  cwd: string;
  mcpServers: AcpMcpServerConfig[];
  meta?: Record<string, unknown>;
}

export interface AcpRunTurnOptions {
  timeoutMs: number;
  onUpdate?: (update: AcpSessionUpdate) => void;
}

interface ActiveTurnState {
  sessionId: string;
  latestPromptSeq: number;
  inFlightPrompts: number;
  textChunks: string[];
  thoughtChunks: string[];
  usage: AcpUsage;
  onUpdate?: (update: AcpSessionUpdate) => void;
  timeoutMs: number;
  watchdog?: ReturnType<typeof setTimeout>;
  cancelGraceTimer?: ReturnType<typeof setTimeout>;
  timedOut: boolean;
  settled: boolean;
  resolveTurn: (result: AcpPromptResult) => void;
  rejectTurn: (error: Error) => void;
}

const defaultSpawn = (spec: AcpSpawnSpec, cwd: string): ChildProcessWithoutNullStreams =>
  spawn(spec.command, spec.args, {
    cwd,
    env: spec.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

const mapAcpError = (error: unknown): Error => {
  if (error instanceof RequestError) {
    if (error.code === -32002) return new AcpSessionNotFoundError(error.message, error.data);
    return new AcpRpcError(error.code, error.message, error.data);
  }
  return error instanceof Error ? error : new Error(String(error));
};

const isConnectionOpen = (conn: ClientConnection | null): conn is ClientConnection =>
  conn !== null && !conn.signal.aborted;

// The ACP SDK's ndJsonStream writes a JSON-RPC -32700/-32600 error response back
// to agent stdin on non-JSON or non-object stdout lines. Filter stdout noise
// first so stray subprocess output is logged and ignored instead of corrupting
// the agent's stdin stream.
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
  let startPromise: Promise<ClientConnection> | null = null;
  let resolvedWorkspaceCwd: string | null = null;
  let disposed = false;

  const activeTurns = new Map<string, ActiveTurnState>();
  const processExitListeners = new Set<() => void>();

  const onProcessExit = (listener: () => void): (() => void) => {
    processExitListeners.add(listener);
    return () => {
      processExitListeners.delete(listener);
    };
  };

  const notifyProcessExit = (): void => {
    for (const listener of processExitListeners) listener();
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
    if (state.settled || state.timedOut) return;
    if (state.watchdog) clearTimeout(state.watchdog);
    state.watchdog = setTimeout(() => {
      if (state.settled) return;
      state.timedOut = true;
      log.withFields({ sessionId: state.sessionId, timeoutMs: state.timeoutMs }).warn('ACP turn idle timeout reached; sending session/cancel');
      if (isConnectionOpen(connection)) void sendCancelNotification(connection, state.sessionId);
      state.cancelGraceTimer = setTimeout(() => {
        if (state.settled) return;
        state.settled = true;
        clearTimers(state);
        activeTurns.delete(state.sessionId);
        state.rejectTurn(new Error(`ACP turn timed out after ${state.timeoutMs}ms`));
      }, CANCEL_GRACE_MS);
    }, state.timeoutMs);
  };

  const handleSessionUpdate = (notification: AcpSessionUpdate): void => {
    const state = activeTurns.get(notification.sessionId);
    if (!state || state.settled) return;

    resetWatchdog(state);
    const { update } = notification;
    if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
      state.textChunks.push(update.content.text);
    } else if (update.sessionUpdate === 'agent_thought_chunk' && update.content.type === 'text') {
      state.thoughtChunks.push(update.content.text);
    }
    state.onUpdate?.(notification);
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
    if (disposed) return Promise.reject(new Error(`ACP client ${deps.endpoint.name} has been disposed`));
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
        if (disposed) throw new Error(`ACP client ${deps.endpoint.name} has been disposed`);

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
          // Cahciua exposes its own tools strictly via MCP; never grant ACP
          // built-in host filesystem/command permission prompts. An identity
          // parser cancels unconditionally regardless of permission payload shape.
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

        // Guard child stdio pipes against expected teardown/broken-pipe errors
        // (e.g., EPIPE on crash or stdout.destroy(closeError) when cancelling the reader).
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
          if (!activeConn.signal.aborted) activeConn.close(reason);
          failActiveTurns(reason);
          notifyProcessExit();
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

        child = spawned;
        connection = activeConn;

        await requestAgent(activeConn, methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {},
          clientInfo: { name: 'cahciua', version: '1.0.0' },
        });
        if (disposed) throw new Error(`ACP client ${deps.endpoint.name} has been disposed`);

        log.log('ACP subprocess initialized');
        return activeConn;
      } catch (error) {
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
      addAcpUsage(state.usage, raw?.usage);
      if (state.settled) return;

      // In AGY mid-turn steering, sending a second session/prompt immediately
      // resolves the earlier prompt with partial usage and transfers ownership
      // of in-flight tool calls and continuation to the newer prompt.
      if (seq < state.latestPromptSeq) return;

      state.settled = true;
      clearTimers(state);
      activeTurns.delete(state.sessionId);
      state.resolveTurn({
        stopReason: raw?.stopReason ?? 'end_turn',
        text: state.textChunks.join(''),
        thoughts: state.thoughtChunks.join(''),
        usage: state.usage,
      });
    }).catch(error => {
      state.inFlightPrompts--;
      if (state.settled) return;

      // If an older prompt rejected after a newer steering prompt took over,
      // wait for the newer prompt unless nothing remains in flight.
      if (seq < state.latestPromptSeq && state.inFlightPrompts > 0) {
        log.withError(error).withFields({ sessionId: state.sessionId, seq }).warn('Superseded ACP prompt rejected while steering continues');
        return;
      }

      state.settled = true;
      clearTimers(state);
      activeTurns.delete(state.sessionId);
      state.rejectTurn(error instanceof Error ? error : new Error(String(error)));
    });
  };

  const createSession = async (params: AcpSessionParams): Promise<string> => {
    const conn = await ensureStarted();
    const response = await requestAgent(conn, methods.agent.session.new, {
      cwd: params.cwd,
      mcpServers: params.mcpServers,
      ...(params.meta ? { _meta: params.meta } : {}),
    });
    if (!response?.sessionId) throw new Error('ACP session/new returned no sessionId');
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

  const cancelSession = (sessionId: string): void => {
    if (!isConnectionOpen(connection)) return;
    void sendCancelNotification(connection, sessionId);
  };

  const runTurn = async (
    sessionId: string,
    prompt: AcpContentBlock[],
    options: AcpRunTurnOptions,
  ): Promise<AcpPromptResult> => {
    if (activeTurns.has(sessionId))
      throw new Error(`ACP session ${sessionId} already has an active turn`);
    const conn = await ensureStarted();

    return await new Promise<AcpPromptResult>((resolveTurn, rejectTurn) => {
      const state: ActiveTurnState = {
        sessionId,
        latestPromptSeq: 0,
        inFlightPrompts: 0,
        textChunks: [],
        thoughtChunks: [],
        usage: createEmptyAcpUsage(),
        onUpdate: options.onUpdate,
        timeoutMs: options.timeoutMs,
        timedOut: false,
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
    if (!state || state.settled || state.timedOut) return false;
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
    processExitListeners.clear();

    const proc = child;
    const conn = connection;
    const cancelPromises = isConnectionOpen(conn)
      ? [...activeTurns.keys()].map(sessionId => sendCancelNotification(conn, sessionId))
      : [];

    failActiveTurns(new Error(`ACP client ${deps.endpoint.name} disposed`));

    child = null;
    connection = null;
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
    ensureStarted,
    createSession,
    resumeSession,
    closeSession,
    setConfigOption,
    cancelSession,
    runTurn,
    steerTurn,
    touchTurnActivity,
    onProcessExit,
    dispose,
  };
};

export type AcpClient = ReturnType<typeof createAcpClient>;
