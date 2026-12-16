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
  PermissionOption,
  RequestPermissionResponse,
  SessionNotification,
  Usage as SdkUsage,
} from '@agentclientprotocol/sdk/unstable';
import {
  classifyProviderErrorMessage,
  emptyTokenUsage,
  ProviderError,
  raceWithAbort,
} from '@cahciua/contracts';
import type { TokenUsage } from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';

import { buildAgySpawnSpec, evaluateAcpPermission, prepareAgyWorkspace } from './agy';
import type { AcpSpawnSpec } from './agy';
import type { AcpContentBlock } from './encode-image';
import type { AcpEndpoint } from './index';

const CANCEL_GRACE_MS = 5_000;
const SHUTDOWN_GRACE_MS = 3_000;

// Exact AGY CortexStepErrorMessage alert frame format (`"\n⚠ %s\n"`, U+26A0 with optional U+FE0F).
const AGY_ALERT_FRAME_PATTERN = /^\n?⚠\uFE0F?\s+([\s\S]+?)\n?$/;

export interface AcpMcpServerConfig {
  type: 'http';
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
  _meta?: Record<string, unknown>;
}

export interface AcpSessionParams {
  cwd: string;
  mcpServers: AcpMcpServerConfig[];
  meta?: Record<string, unknown>;
}

export interface AcpAgentCapabilities {
  readonly supportsSystemPromptAppend: boolean;
  readonly supportsResume: boolean;
  readonly supportsLoad: boolean;
}

export interface AcpSessionPermissionPolicy {
  readonly serverName: string;
  readonly allowedTools: ReadonlySet<string>;
  readonly refuseAll: () => boolean;
  readonly onRefusedTool?: (toolName: string) => void;
}

export interface AcpClientDeps {
  endpoint: AcpEndpoint;
  authSourceDir?: string;
  logger: Logger;
  spawnProcess?: (spec: AcpSpawnSpec, cwd: string) => ChildProcessWithoutNullStreams;
}

export interface AcpRawTurnResult {
  readonly stopReason: string;
  readonly text: string;
  readonly thoughts: string;
  readonly usage: TokenUsage;
}

export interface AcpClientRunTurnOptions {
  readonly signal?: AbortSignal;
  readonly onSendEntered?: () => void;
}

interface ActiveTurnState {
  readonly turnId: number;
  readonly sessionId: string;
  latestPromptSeq: number;
  readonly livePromptSeqs: Set<number>;
  readonly textChunks: string[];
  readonly thoughtChunks: string[];
  readonly alertMessages: string[];
  latestTurnUsage?: SdkUsage;
  finalUsage?: SdkUsage;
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

const DEFAULT_CAPABILITIES: AcpAgentCapabilities = {
  supportsSystemPromptAppend: true,
  supportsResume: true,
  supportsLoad: true,
};

const defaultSpawn = (spec: AcpSpawnSpec, cwd: string): ChildProcessWithoutNullStreams =>
  spawn(spec.command, spec.args, {
    cwd,
    env: spec.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const sdkUsageToTokenUsage = (raw?: SdkUsage | null): TokenUsage => {
  if (!raw) return emptyTokenUsage();
  return {
    inputTokens: raw.inputTokens ?? 0,
    outputTokens: raw.outputTokens ?? 0,
    cacheReadTokens: raw.cachedReadTokens ?? 0,
    cacheWriteTokens: raw.cachedWriteTokens ?? 0,
  };
};

const extractUsageUpdateTurnUsage = (update: unknown): SdkUsage | undefined => {
  if (!isRecord(update)) return undefined;
  const meta = isRecord(update._meta) ? update._meta : undefined;
  const agy = isRecord(meta?.antigravity) ? meta.antigravity : undefined;
  const turnUsage = isRecord(agy?.turnUsage) ? agy.turnUsage : undefined;
  if (!turnUsage) return undefined;
  const num = (key: string): number | undefined =>
    typeof turnUsage[key] === 'number' && Number.isFinite(turnUsage[key]) ? turnUsage[key] : undefined;
  const inputTokens = num('inputTokens');
  const outputTokens = num('outputTokens');
  if (inputTokens === undefined && outputTokens === undefined) return undefined;
  return {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    totalTokens: num('totalTokens') ?? ((inputTokens ?? 0) + (outputTokens ?? 0)),
    ...(num('cachedReadTokens') !== undefined ? { cachedReadTokens: num('cachedReadTokens') } : {}),
    ...(num('cachedWriteTokens') !== undefined ? { cachedWriteTokens: num('cachedWriteTokens') } : {}),
    ...(num('thoughtTokens') !== undefined ? { thoughtTokens: num('thoughtTokens') } : {}),
  };
};

const parseInitializeCapabilities = (raw: unknown): AcpAgentCapabilities => {
  if (!isRecord(raw) || !isRecord(raw.agentCapabilities)) return DEFAULT_CAPABILITIES;
  const caps = raw.agentCapabilities;
  const meta = isRecord(caps._meta) ? caps._meta : undefined;
  const agy = isRecord(meta?.antigravity) ? meta.antigravity : undefined;
  const sysPrompt = isRecord(agy?.systemPrompt) ? agy.systemPrompt : undefined;
  const supportsSystemPromptAppend = sysPrompt?.append !== false;

  const sessionCaps = isRecord(caps.sessionCapabilities)
    ? caps.sessionCapabilities
    : (isRecord(caps.session_capabilities) ? caps.session_capabilities : undefined);
  const supportsResume = sessionCaps ? 'resume' in sessionCaps : true;
  const supportsLoad = sessionCaps ? ('load' in sessionCaps || caps.loadSession === true) : true;
  return { supportsSystemPromptAppend, supportsResume, supportsLoad };
};

const pickPermissionOption = (
  options: readonly PermissionOption[],
  allow: boolean,
): RequestPermissionResponse => {
  if (allow) {
    const chosen = options.find(opt => opt.kind === 'allow_once')
      ?? options.find(opt => opt.optionId === 'allow');
    return {
      outcome: {
        outcome: 'selected',
        optionId: chosen?.optionId ?? 'allow',
      },
    };
  }
  const deny = options.find(opt => opt.kind === 'reject_once')
    ?? options.find(opt => opt.optionId === 'deny');
  if (deny) {
    return {
      outcome: {
        outcome: 'selected',
        optionId: deny.optionId,
      },
    };
  }
  return { outcome: { outcome: 'cancelled' } };
};

const classifyAlertError = (alerts: readonly string[]): ProviderError => {
  const message = alerts.join(' | ');
  const category = classifyProviderErrorMessage(message, { includePayloadRejected: true });
  if (category === 'context_overflow' || category === 'rate_limited' || category === 'auth' || category === 'payload_rejected')
    return new ProviderError(category, `ACP alert: ${message}`);
  return new ProviderError('transient', `ACP alert: ${message}`);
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
    if (error.code === -32000)
      return new ProviderError('auth', fullText, { cause: error });
    const category = classifyProviderErrorMessage(fullText, { includePayloadRejected: true });
    if (category)
      return new ProviderError(category, fullText, { cause: error });
    return new ProviderError('fatal', `ACP RPC ${error.code}: ${fullText}`, { cause: error });
  }
  const message = error instanceof Error ? error.message : String(error);
  const category = classifyProviderErrorMessage(message, { includePayloadRejected: true });
  if (category)
    return new ProviderError(category, message, { cause: error });
  return new ProviderError('transient', message, { cause: error });
};

const isMethodNotFoundError = (error: unknown): boolean =>
  error instanceof RequestError && error.code === -32601;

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
  let capabilities: AcpAgentCapabilities = DEFAULT_CAPABILITIES;
  let nextTurnId = 0;
  let disposed = false;

  const activeTurns = new Map<string, ActiveTurnState>();
  const sessionPermissions = new Map<string, AcpSessionPermissionPolicy>();
  const quarantinedSessions = new Set<string>();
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

  const closeSessionBestEffort = (sessionId: string): void => {
    if (!isConnectionOpen(connection)) return;
    void requestAgent(connection, methods.agent.session.close, { sessionId }).catch(error => {
      log.withError(error).withFields({ sessionId }).debug('Ignoring error while closing quarantined ACP session');
    });
  };

  const quarantineSession = (sessionId: string, reason: string): void => {
    if (quarantinedSessions.has(sessionId)) return;
    quarantinedSessions.add(sessionId);
    sessionPermissions.delete(sessionId);
    log.withFields({ sessionId, reason }).warn('Quarantined unfenced ACP session');
    closeSessionBestEffort(sessionId);
  };

  const settleActiveTurn = (state: ActiveTurnState): boolean => {
    if (state.settled) return false;
    state.settled = true;
    clearTimers(state);
    if (activeTurns.get(state.sessionId)?.turnId === state.turnId)
      activeTurns.delete(state.sessionId);
    return true;
  };

  const resetWatchdog = (state: ActiveTurnState): void => {
    if (state.settled || state.timedOut || state.cancelled) return;
    if (state.watchdog) clearTimeout(state.watchdog);
    state.watchdog = setTimeout(() => {
      if (state.settled || state.cancelled) return;
      state.timedOut = true;
      log.withFields({ sessionId: state.sessionId, timeoutMs: state.timeoutMs }).warn('ACP turn idle timeout reached; sending session/cancel');
      if (isConnectionOpen(connection)) void sendCancelNotification(connection, state.sessionId);
      state.cancelGraceTimer = setTimeout(() => {
        if (!settleActiveTurn(state)) return;
        quarantineSession(state.sessionId, 'idle_timeout_grace_elapsed');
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
      const alertMatch = AGY_ALERT_FRAME_PATTERN.exec(update.content.text);
      if (alertMatch) {
        const alertText = alertMatch[1]!.trim();
        state.alertMessages.push(alertText);
        log.withFields({ sessionId: notification.sessionId, alert: alertText }).warn('Received AGY alert frame');
      } else {
        state.textChunks.push(update.content.text);
      }
    } else if (update.sessionUpdate === 'agent_thought_chunk' && update.content.type === 'text') {
      state.thoughtChunks.push(update.content.text);
    } else if (update.sessionUpdate === 'usage_update') {
      const turnUsage = extractUsageUpdateTurnUsage(update);
      if (turnUsage) state.latestTurnUsage = turnUsage;
    }
  };

  const failActiveTurns = (error: Error): void => {
    for (const [sessionId, state] of [...activeTurns.entries()]) {
      if (!settleActiveTurn(state)) continue;
      quarantinedSessions.add(sessionId);
      state.rejectTurn(error);
    }
  };

  const ensureWorkspace = async (): Promise<string> => {
    resolvedWorkspaceCwd ??= await prepareAgyWorkspace(deps.endpoint, deps.authSourceDir);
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

        const spec = buildAgySpawnSpec(deps.endpoint, cwd);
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
          .onRequest<unknown, RequestPermissionResponse>(
            methods.client.session.requestPermission,
            params => params,
            ({ params }) => {
              const req = isRecord(params) ? params : {};
              const sessionId = typeof req.sessionId === 'string' ? req.sessionId : '';
              const options = Array.isArray(req.options) ? (req.options as PermissionOption[]) : [];
              const policy = sessionPermissions.get(sessionId);
              const decision = evaluateAcpPermission(req.toolCall, policy);
              if (decision.refusedByPolicy)
                policy?.onRefusedTool?.(decision.toolName);
              if (!decision.allow) {
                log.withFields({
                  sessionId,
                  tool: decision.toolName,
                  isOwnMcpTool: decision.isOwnMcpTool,
                  refusedByPolicy: decision.refusedByPolicy,
                }).warn('Denied ACP tool permission request');
              }
              return pickPermissionOption(options, decision.allow);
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

        const initRes = await requestAgent(activeConn, methods.agent.initialize, {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {},
          clientInfo: { name: 'cahciua', version: '1.0.0' },
        });
        if (disposed) throw new ProviderError('fatal', `ACP client ${deps.endpoint.name} has been disposed`);
        capabilities = parseInitializeCapabilities(initRes);

        // Publish `connection` only after `initialize` succeeds so concurrent callers never skip handshake.
        connectingChild = null;
        connectingConn = null;
        child = spawned;
        connection = activeConn;
        startPromise = null;

        log.withFields({
          systemPromptAppend: capabilities.supportsSystemPromptAppend,
          resume: capabilities.supportsResume,
          load: capabilities.supportsLoad,
        }).log('ACP subprocess initialized');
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

  const dispatchPrompt = (
    state: ActiveTurnState,
    conn: ClientConnection,
    prompt: AcpContentBlock[],
    hooks?: { readonly onSendEntered?: () => void; readonly onRejected?: (error: unknown) => void },
  ): void => {
    const seq = ++state.latestPromptSeq;
    state.livePromptSeqs.add(seq);
    resetWatchdog(state);
    hooks?.onSendEntered?.();

    void requestAgent(conn, methods.agent.session.prompt, {
      sessionId: state.sessionId,
      prompt,
    }).then(raw => {
      state.livePromptSeqs.delete(seq);
      if (raw?.usage) state.finalUsage = raw.usage;
      if (state.settled) return;

      // Under AGY mid-turn steering, superseded earlier prompts return `end_turn` while the newer prompt owns the turn.
      if (state.livePromptSeqs.size > 0) return;

      if (!settleActiveTurn(state)) return;
      if (state.timedOut) {
        quarantineSession(state.sessionId, 'idle_timeout');
        state.rejectTurn(new ProviderError('transient', `ACP turn timed out after ${state.timeoutMs}ms`));
        return;
      }
      if (state.cancelled) {
        if (raw?.stopReason !== 'cancelled')
          quarantineSession(state.sessionId, `cancel_stop_reason_${raw?.stopReason ?? 'unknown'}`);
        state.rejectTurn(new ProviderError('aborted', 'ACP turn cancelled', { cause: state.cancelReason }));
        return;
      }

      const text = state.textChunks.join('');
      if (state.alertMessages.length > 0) {
        quarantineSession(state.sessionId, 'agy_alert_frame');
        state.rejectTurn(classifyAlertError(state.alertMessages));
        return;
      }

      state.resolveTurn({
        stopReason: raw?.stopReason ?? 'end_turn',
        text,
        thoughts: state.thoughtChunks.join(''),
        usage: sdkUsageToTokenUsage(state.finalUsage ?? state.latestTurnUsage),
      });
    }).catch(error => {
      state.livePromptSeqs.delete(seq);
      if (state.settled) return;

      // Never abort an active prompt when a concurrent steer RPC is rejected (e.g. while awaiting permission).
      if (state.livePromptSeqs.size > 0) {
        log.withError(error).withFields({ sessionId: state.sessionId, seq }).warn('Concurrent ACP prompt rejected while another prompt remains active');
        hooks?.onRejected?.(error);
        return;
      }

      if (!settleActiveTurn(state)) return;
      if (state.timedOut) {
        quarantineSession(state.sessionId, 'idle_timeout');
        state.rejectTurn(new ProviderError('transient', `ACP turn timed out after ${state.timeoutMs}ms`, { cause: error }));
        return;
      }
      if (state.cancelled) {
        quarantineSession(state.sessionId, 'cancel_rpc_error');
        state.rejectTurn(new ProviderError('aborted', 'ACP turn cancelled', { cause: state.cancelReason ?? error }));
        return;
      }
      quarantineSession(state.sessionId, 'prompt_rpc_error');
      state.rejectTurn(mapAcpError(error));
    });
  };

  const getCapabilities = async (): Promise<AcpAgentCapabilities> => {
    await ensureStarted();
    return capabilities;
  };

  const createSession = async (params: AcpSessionParams): Promise<string> => {
    const conn = await ensureStarted();
    const response = await requestAgent(conn, methods.agent.session.new, {
      cwd: params.cwd,
      mcpServers: params.mcpServers,
      ...(params.meta ? { _meta: params.meta } : {}),
    });
    if (!response?.sessionId) throw new ProviderError('fatal', 'ACP session/new returned no sessionId');
    quarantinedSessions.delete(response.sessionId);
    return response.sessionId;
  };

  const resumeSession = async (sessionId: string, params: AcpSessionParams): Promise<void> => {
    if (quarantinedSessions.has(sessionId))
      throw new ProviderError('session_not_found', `ACP session ${sessionId} was quarantined`);
    const conn = await ensureStarted();
    const req = {
      sessionId,
      cwd: params.cwd,
      mcpServers: params.mcpServers,
      ...(params.meta ? { _meta: params.meta } : {}),
    };

    if (!capabilities.supportsResume && capabilities.supportsLoad) {
      await requestAgent(conn, methods.agent.session.load, req);
      return;
    }

    try {
      await conn.agent.request(methods.agent.session.resume, req);
    } catch (error) {
      if (isMethodNotFoundError(error) && capabilities.supportsLoad) {
        log.withFields({ sessionId }).warn('ACP session/resume unsupported; falling back to session/load');
        await requestAgent(conn, methods.agent.session.load, req);
        return;
      }
      throw mapAcpError(error);
    }
  };

  const closeSession = async (sessionId: string): Promise<void> => {
    sessionPermissions.delete(sessionId);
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
          if (!settleActiveTurn(state)) return;
          quarantineSession(state.sessionId, 'cancel_grace_elapsed');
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
    options?: AcpClientRunTurnOptions,
  ): Promise<AcpRawTurnResult> => {
    if (quarantinedSessions.has(sessionId))
      throw new ProviderError('session_not_found', `ACP session ${sessionId} was quarantined`);
    if (activeTurns.has(sessionId))
      throw new ProviderError('fatal', `ACP session ${sessionId} already has an active turn`);
    if (options?.signal?.aborted)
      throw new ProviderError('aborted', 'ACP turn cancelled', { cause: options.signal.reason });
    const conn = await raceWithAbort(ensureStarted(), options?.signal);
    if (options?.signal?.aborted)
      throw new ProviderError('aborted', 'ACP turn cancelled', { cause: options.signal.reason });

    return await new Promise<AcpRawTurnResult>((resolveTurn, rejectTurn) => {
      const state: ActiveTurnState = {
        turnId: ++nextTurnId,
        sessionId,
        latestPromptSeq: 0,
        livePromptSeqs: new Set<number>(),
        textChunks: [],
        thoughtChunks: [],
        alertMessages: [],
        timeoutMs,
        timedOut: false,
        cancelled: false,
        settled: false,
        resolveTurn,
        rejectTurn,
      };
      activeTurns.set(sessionId, state);
      dispatchPrompt(state, conn, prompt, { onSendEntered: options?.onSendEntered });
    });
  };

  const steerTurn = (
    sessionId: string,
    prompt: AcpContentBlock[],
    onRejected?: (error: unknown) => void,
  ): boolean => {
    if (quarantinedSessions.has(sessionId)) return false;
    const state = activeTurns.get(sessionId);
    if (!state || state.settled || state.timedOut || state.cancelled) return false;
    if (!isConnectionOpen(connection)) return false;
    dispatchPrompt(state, connection, prompt, { onRejected });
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
    sessionPermissions.clear();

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
    endpoint: deps.endpoint,
    ensureWorkspace,
    getCapabilities,
    createSession,
    resumeSession,
    closeSession,
    setConfigOption,
    setSessionPermissions: (sessionId: string, policy: AcpSessionPermissionPolicy): void => {
      sessionPermissions.set(sessionId, policy);
    },
    clearSessionPermissions: (sessionId: string): void => {
      sessionPermissions.delete(sessionId);
    },
    isSessionQuarantined: (sessionId: string): boolean => quarantinedSessions.has(sessionId),
    cancelTurn,
    runTurn,
    steerTurn,
    touchTurnActivity,
    onProcessExit,
    dispose,
  };
};

export type AcpClient = ReturnType<typeof createAcpClient>;
