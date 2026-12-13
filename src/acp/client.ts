import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';

import type { Logger } from '@guiiai/logg';

import { createStdioJsonRpcTransport } from './json-rpc';
import type { StdioJsonRpcTransport } from './json-rpc';
import { addAcpUsage, createEmptyAcpUsage } from './types';
import type {
  AcpContentBlock,
  AcpMcpServerConfig,
  AcpPromptResult,
  AcpProviderAdapter,
  AcpSessionUpdate,
  AcpSpawnSpec,
  AcpUsage,
} from './types';
import type { AcpEndpoint } from '../config/config';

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

interface RawPromptResponse {
  stopReason?: string;
  usage?: Partial<AcpUsage>;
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

const extractChunkText = (update: Record<string, unknown>): string | undefined => {
  const content = update.content;
  if (!content || typeof content !== 'object') return undefined;
  const block = content as { type?: unknown; text?: unknown };
  return block.type === 'text' && typeof block.text === 'string' ? block.text : undefined;
};

export const createAcpClient = (deps: AcpClientDeps) => {
  const log = deps.logger.withContext(`acp:${deps.endpoint.name}`);
  const spawnFn = deps.spawnProcess ?? defaultSpawn;

  let child: ChildProcessWithoutNullStreams | null = null;
  let transport: StdioJsonRpcTransport | null = null;
  let startPromise: Promise<StdioJsonRpcTransport> | null = null;
  let resolvedWorkspaceCwd: string | null = null;
  let disposed = false;

  const activeTurns = new Map<string, ActiveTurnState>();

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

  const resetWatchdog = (state: ActiveTurnState): void => {
    if (state.settled || state.timedOut) return;
    if (state.watchdog) clearTimeout(state.watchdog);
    state.watchdog = setTimeout(() => {
      if (state.settled) return;
      state.timedOut = true;
      log.withFields({ sessionId: state.sessionId, timeoutMs: state.timeoutMs }).warn('ACP turn idle timeout reached; sending session/cancel');
      transport?.notify('session/cancel', { sessionId: state.sessionId });
      state.cancelGraceTimer = setTimeout(() => {
        if (state.settled) return;
        state.settled = true;
        clearTimers(state);
        activeTurns.delete(state.sessionId);
        state.rejectTurn(new Error(`ACP turn timed out after ${state.timeoutMs}ms`));
      }, CANCEL_GRACE_MS);
    }, state.timeoutMs);
  };

  const handleNotification = (method: string, params: unknown): void => {
    if (method !== 'session/update' || !params || typeof params !== 'object') return;
    const record = params as { sessionId?: unknown; update?: unknown };
    if (typeof record.sessionId !== 'string' || !record.update || typeof record.update !== 'object') return;

    const state = activeTurns.get(record.sessionId);
    if (!state || state.settled) return;

    resetWatchdog(state);
    const update = record.update as Record<string, unknown>;
    const kind = update.sessionUpdate;
    if (kind === 'agent_message_chunk') {
      const text = extractChunkText(update);
      if (text) state.textChunks.push(text);
    } else if (kind === 'agent_thought_chunk') {
      const text = extractChunkText(update);
      if (text) state.thoughtChunks.push(text);
    }
    state.onUpdate?.({ sessionId: record.sessionId, update });
  };

  const handleServerRequest = (method: string): unknown => {
    // Cahciua exposes its own tools strictly via MCP; never grant ACP built-in
    // host filesystem/command permission prompts.
    if (method === 'session/request_permission') {
      log.warn('Cancelled unexpected ACP session/request_permission');
      return { outcome: { outcome: 'cancelled' } };
    }
    throw new Error(`Unsupported ACP client request: ${method}`);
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

  const ensureStarted = (): Promise<StdioJsonRpcTransport> => {
    if (disposed) return Promise.reject(new Error(`ACP client ${deps.endpoint.name} has been disposed`));
    if (transport && !transport.isClosed()) return Promise.resolve(transport);

    startPromise ??= (async () => {
      const cwd = await ensureWorkspace();
      const spec = deps.provider.buildSpawnSpec(deps.endpoint, cwd);
      log.withFields({ command: spec.command, args: spec.args, cwd }).log('Starting ACP subprocess');

      const proc = spawnFn(spec, cwd);
      const rpc = createStdioJsonRpcTransport(proc, {
        onNotification: handleNotification,
        onRequest: handleServerRequest,
        onClose: info => {
          if (transport === rpc) {
            transport = null;
            child = null;
            startPromise = null;
          }
          failActiveTurns(info.error ?? new Error(`ACP subprocess exited unexpectedly (code=${info.code}, signal=${info.signal})`));
        },
      }, log);

      child = proc;
      transport = rpc;

      try {
        await rpc.request('initialize', {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: 'cahciua', version: '1.0.0' },
        });
        log.log('ACP subprocess initialized');
        return rpc;
      } catch (error) {
        transport = null;
        startPromise = null;
        try { proc.kill('SIGTERM'); } catch {}
        child = null;
        throw error;
      }
    })();

    return startPromise;
  };

  const dispatchPrompt = (state: ActiveTurnState, rpc: StdioJsonRpcTransport, prompt: AcpContentBlock[]): void => {
    const seq = ++state.latestPromptSeq;
    state.inFlightPrompts++;
    resetWatchdog(state);

    void rpc.request<RawPromptResponse>('session/prompt', {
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
    const rpc = await ensureStarted();
    const response = await rpc.request<{ sessionId?: string }>('session/new', {
      cwd: params.cwd,
      mcpServers: params.mcpServers,
      ...(params.meta ? { _meta: params.meta } : {}),
    });
    if (!response?.sessionId) throw new Error('ACP session/new returned no sessionId');
    return response.sessionId;
  };

  const resumeSession = async (sessionId: string, params: AcpSessionParams): Promise<void> => {
    const rpc = await ensureStarted();
    await rpc.request('session/resume', {
      sessionId,
      cwd: params.cwd,
      mcpServers: params.mcpServers,
      ...(params.meta ? { _meta: params.meta } : {}),
    });
  };

  const closeSession = async (sessionId: string): Promise<void> => {
    if (!transport || transport.isClosed()) return;
    try {
      await transport.request('session/close', { sessionId });
    } catch (error) {
      log.withError(error).withFields({ sessionId }).debug('Ignoring error while closing ACP session');
    }
  };

  const setConfigOption = async (sessionId: string, configId: string, value: string): Promise<void> => {
    const rpc = await ensureStarted();
    await rpc.request('session/set_config_option', { sessionId, configId, value });
  };

  const cancelSession = (sessionId: string): void => {
    if (!transport || transport.isClosed()) return;
    transport.notify('session/cancel', { sessionId });
  };

  const runTurn = async (
    sessionId: string,
    prompt: AcpContentBlock[],
    options: AcpRunTurnOptions,
  ): Promise<AcpPromptResult> => {
    if (activeTurns.has(sessionId))
      throw new Error(`ACP session ${sessionId} already has an active turn`);
    const rpc = await ensureStarted();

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
      dispatchPrompt(state, rpc, prompt);
    });
  };

  const steerTurn = (sessionId: string, prompt: AcpContentBlock[]): boolean => {
    const state = activeTurns.get(sessionId);
    if (!state || state.settled || state.timedOut) return false;
    if (!transport || transport.isClosed()) return false;
    dispatchPrompt(state, transport, prompt);
    return true;
  };

  const touchTurnActivity = (sessionId: string): void => {
    const state = activeTurns.get(sessionId);
    if (state) resetWatchdog(state);
  };

  const dispose = async (): Promise<void> => {
    if (disposed) return;
    disposed = true;

    for (const sessionId of activeTurns.keys()) cancelSession(sessionId);
    failActiveTurns(new Error(`ACP client ${deps.endpoint.name} disposed`));

    const proc = child;
    const rpc = transport;
    child = null;
    transport = null;
    startPromise = null;

    if (!proc) return;
    if (rpc && !rpc.isClosed()) {
      try { proc.stdin.end(); } catch {}
    }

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
    dispose,
  };
};

export type AcpClient = ReturnType<typeof createAcpClient>;
