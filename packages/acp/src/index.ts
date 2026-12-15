import { ProviderError } from '@cahciua/contracts';
import type {
  ContentPart,
  PromptEnvelope,
  TokenUsage,
  ToolSchema,
} from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';

import { CAHCIUA_MCP_SERVER_NAME, createAgyProvider } from './agy-provider';
import { createAcpClient } from './client';
import type { AcpClient, AcpMcpServerConfig } from './client';
import { encodePromptForAcp } from './encode-image';
import { createLoopbackMcpServer } from './mcp-server';
import type { RegisteredMcpEndpoint } from './mcp-server';

export type AcpProviderKind = 'agy';

export interface AcpEndpoint {
  name: string;
  provider: AcpProviderKind;
  model?: string;
  thoughtLevel?: string;
  maxImagesAllowed?: number;
  command: string;
  args: string[];
  workspaceDir: string;
  turnTimeoutSec: number;
  processPerSession: boolean;
  env?: Record<string, string>;
}

export interface AcpPromptResult {
  readonly stopReason: string;
  readonly text: string;
  readonly thoughts: string;
  readonly usage: TokenUsage;
  /** Non-empty when the model attempted tool calls under `refuse_all` or `refuseAllTools: true`. */
  readonly refusedToolCalls: readonly string[];
}

export type AcpToolHandler = (
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<readonly ContentPart[]>;

/** Discriminated tool configuration preventing invalid `(tools, callTool)` combinations. */
export type AcpToolMode =
  | { readonly kind: 'interactive'; readonly tools: readonly ToolSchema[]; readonly callTool: AcpToolHandler }
  | { readonly kind: 'refuse_all'; readonly tools: readonly ToolSchema[] }
  | { readonly kind: 'none' };

export interface OpenAcpConversationParams {
  readonly endpoint: AcpEndpoint;
  readonly state?: string | null;
  readonly systemPrompt: string;
  readonly toolMode: AcpToolMode;
}

export interface AcpRunTurnOptions {
  readonly signal?: AbortSignal;
  /** Fires strictly right before `session/prompt` enters the stdio transport (send fence). */
  readonly onSendEntered?: () => void;
  /** Temporarily refuse all tool calls for this single turn (e.g. live compaction on a warm session). */
  readonly refuseAllTools?: boolean;
}

/**
 * Stateful remote ACP conversation symmetric with `LlmConversation`.
 * Seals loopback MCP registration, eager tool exposure, native-tool permission
 * enforcement, subprocess lifecycle/restarts, session quarantine, idle timeout
 * heartbeats, provider metadata, prompt byte limits, and PNG image encoding
 * inside `@cahciua/acp`.
 */
export interface AcpConversation {
  runTurn: (prompt: PromptEnvelope, options?: AcpRunTurnOptions) => Promise<AcpPromptResult>;
  steer: (prompt: PromptEnvelope) => Promise<boolean>;
  getState: () => string | null;
  /** False once closed, quarantined on unfenced cancel/timeout/error, or detached after process crash. */
  isHealthy: () => boolean;
  close: (options?: { closeRemote?: boolean }) => Promise<void>;
}

export interface AcpRuntime {
  openConversation: (params: OpenAcpConversationParams) => AcpConversation;
  terminateSession: (endpoint: AcpEndpoint, state: string | null) => Promise<void>;
  dispose: () => Promise<void>;
}

export interface CreateAcpRuntimeParams {
  readonly logger: Logger;
  /** Override host AGY app data dir for OAuth token symlinking (defaults to `~/.gemini/antigravity-cli`). */
  readonly agyAuthSourceDir?: string;
}

const REFUSE_ALL_MESSAGE = 'Tool calls are disabled during this operation. Respond directly in plain text without calling any tools.';

const parseRemoteSessionId = (state?: string | null): string | null => {
  if (state === undefined || state === null || state === '') return null;
  const parsed: unknown = JSON.parse(state);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    throw new Error('Malformed persisted ACP session state: expected object');
  const sessionId = (parsed as Record<string, unknown>).sessionId;
  if (typeof sessionId !== 'string' || sessionId.length === 0)
    throw new Error('Malformed persisted ACP session state: missing non-empty sessionId');
  return sessionId;
};

const raceWithAbort = async <T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> => {
  if (!signal) return await promise;
  if (signal.aborted)
    throw new ProviderError('aborted', 'ACP operation aborted', { cause: signal.reason });
  return await new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(new ProviderError('aborted', 'ACP operation aborted', { cause: signal.reason }));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      error => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
};

const serializeRemoteSessionId = (sessionId: string | null): string | null =>
  sessionId ? JSON.stringify({ sessionId }) : null;

export const createAcpRuntime = (params: CreateAcpRuntimeParams): AcpRuntime => {
  const log = params.logger.withContext('acp:runtime');
  const agyProvider = createAgyProvider(params.agyAuthSourceDir);
  const mcpServer = createLoopbackMcpServer({ logger: params.logger });
  const clients = new Map<string, AcpClient>();

  const getOrCreateClient = (endpoint: AcpEndpoint): AcpClient => {
    const existing = clients.get(endpoint.name);
    if (existing) return existing;
    const created = createAcpClient({
      endpoint,
      provider: agyProvider,
      logger: params.logger,
    });
    clients.set(endpoint.name, created);
    return created;
  };

  const openConversation = (openParams: OpenAcpConversationParams): AcpConversation => {
    const client = getOrCreateClient(openParams.endpoint);
    let remoteSessionId = parseRemoteSessionId(openParams.state);
    let sessionAttached = false;
    let quarantined = false;
    const unsubscribeExit = client.onProcessExit(() => {
      sessionAttached = false;
    });
    let registeredMcp: RegisteredMcpEndpoint | null = null;
    let activeTurnAbort: AbortController | null = null;
    let activeRefuseAllTools = openParams.toolMode.kind === 'refuse_all';
    let activeRefusedTools: string[] = [];
    const inFlightTools = new Set<Promise<void>>();
    let closed = false;

    const allowedTools = new Set(
      openParams.toolMode.kind === 'none' ? [] : openParams.toolMode.tools.map(t => t.name),
    );

    const registerPermissionPolicy = (sessionId: string): void => {
      client.setSessionPermissions(sessionId, {
        serverName: CAHCIUA_MCP_SERVER_NAME,
        allowedTools,
        refuseAll: () => activeRefuseAllTools,
        onRefusedTool: name => {
          activeRefusedTools.push(name);
        },
      });
    };

    const ensureSessionReady = async (signal?: AbortSignal): Promise<string> => {
      if (closed) throw new Error('ACP conversation has been closed');
      if (quarantined || (remoteSessionId && client.isSessionQuarantined(remoteSessionId))) {
        quarantined = true;
        throw new ProviderError('session_not_found', 'ACP session was quarantined');
      }
      if (sessionAttached && remoteSessionId) return remoteSessionId;

      const cwd = await raceWithAbort(client.ensureWorkspace(), signal);
      const capabilities = await raceWithAbort(client.getCapabilities(), signal);
      const tools = openParams.toolMode.kind === 'none' ? [] : openParams.toolMode.tools;
      const mcpServers: AcpMcpServerConfig[] = [];

      if (openParams.toolMode.kind !== 'none') {
        const mode = openParams.toolMode;
        registeredMcp ??= await raceWithAbort(mcpServer.register({
          tools: mode.tools,
          instructions: client.provider.buildMcpInstructions(mode.tools, CAHCIUA_MCP_SERVER_NAME),
          callTool: async (name, args) => {
            if (closed || !activeTurnAbort)
              throw new Error(`ACP conversation is not accepting tool calls ("${name}")`);
            if (remoteSessionId) client.touchTurnActivity(remoteSessionId);
            if (mode.kind === 'refuse_all' || activeRefuseAllTools) {
              activeRefusedTools.push(name);
              return [{ kind: 'text', text: REFUSE_ALL_MESSAGE }];
            }
            const callSignal = activeTurnAbort.signal;
            let resolveTracked!: () => void;
            const tracked = new Promise<void>(resolve => { resolveTracked = resolve; });
            inFlightTools.add(tracked);
            try {
              const result = await mode.callTool(name, args, callSignal);
              if (remoteSessionId) client.touchTurnActivity(remoteSessionId);
              return result;
            } finally {
              inFlightTools.delete(tracked);
              resolveTracked();
            }
          },
        }), signal);
        mcpServers.push({
          type: 'http',
          name: CAHCIUA_MCP_SERVER_NAME,
          url: registeredMcp.url,
          headers: [],
          _meta: client.provider.buildMcpServerMeta(),
        });
      }

      const meta = client.provider.buildSessionMeta(
        openParams.systemPrompt,
        tools,
        CAHCIUA_MCP_SERVER_NAME,
        capabilities,
      );

      if (remoteSessionId) {
        registerPermissionPolicy(remoteSessionId);
        try {
          await raceWithAbort(client.resumeSession(remoteSessionId, { cwd, mcpServers, meta }), signal);
        } catch (error) {
          client.clearSessionPermissions(remoteSessionId);
          throw error;
        }
      } else {
        const createdSessionId = await raceWithAbort(
          client.createSession({ cwd, mcpServers, meta }),
          signal,
        );
        registerPermissionPolicy(createdSessionId);
        try {
          for (const opt of client.provider.buildConfigOptions(openParams.endpoint))
            await raceWithAbort(client.setConfigOption(createdSessionId, opt.configId, opt.value), signal);
        } catch (error) {
          client.clearSessionPermissions(createdSessionId);
          await client.closeSession(createdSessionId);
          throw error;
        }
        remoteSessionId = createdSessionId;
      }

      sessionAttached = true;
      return remoteSessionId;
    };

    const isHealthy = (): boolean =>
      !closed
      && !quarantined
      && (!remoteSessionId || !client.isSessionQuarantined(remoteSessionId));

    return {
      async runTurn(prompt: PromptEnvelope, options?: AcpRunTurnOptions): Promise<AcpPromptResult> {
        options?.signal?.throwIfAborted();
        const blocks = await encodePromptForAcp(prompt, client.provider.maxPromptBytes);
        options?.signal?.throwIfAborted();
        const sessionId = await ensureSessionReady(options?.signal);
        options?.signal?.throwIfAborted();

        const turnAbort = new AbortController();
        activeTurnAbort = turnAbort;
        activeRefuseAllTools = openParams.toolMode.kind === 'refuse_all' || options?.refuseAllTools === true;
        activeRefusedTools = [];

        const onExternalAbort = (): void => {
          turnAbort.abort(options?.signal?.reason);
          client.cancelTurn(sessionId, options?.signal?.reason);
        };
        if (options?.signal) {
          if (options.signal.aborted) {
            onExternalAbort();
          } else {
            options.signal.addEventListener('abort', onExternalAbort, { once: true });
          }
        }

        try {
          const raw = await client.runTurn(
            sessionId,
            blocks,
            openParams.endpoint.turnTimeoutSec * 1000,
            { onSendEntered: options?.onSendEntered },
          );
          return {
            stopReason: raw.stopReason,
            text: raw.text,
            thoughts: raw.thoughts,
            usage: raw.usage,
            refusedToolCalls: [...activeRefusedTools],
          };
        } finally {
          if (client.isSessionQuarantined(sessionId)) {
            quarantined = true;
            sessionAttached = false;
          }
          options?.signal?.removeEventListener('abort', onExternalAbort);
          if (activeTurnAbort === turnAbort) activeTurnAbort = null;
          activeRefuseAllTools = openParams.toolMode.kind === 'refuse_all';
          if (inFlightTools.size > 0)
            await Promise.allSettled([...inFlightTools]);
        }
      },

      async steer(prompt: PromptEnvelope): Promise<boolean> {
        if (!isHealthy() || !sessionAttached || !remoteSessionId) return false;
        const blocks = await encodePromptForAcp(prompt, client.provider.maxPromptBytes);
        if (!isHealthy() || !sessionAttached || !remoteSessionId) return false;
        return client.steerTurn(remoteSessionId, blocks);
      },

      getState(): string | null {
        if (quarantined) return null;
        return serializeRemoteSessionId(remoteSessionId);
      },

      isHealthy,

      async close(options?: { closeRemote?: boolean }): Promise<void> {
        if (closed) return;
        closed = true;
        unsubscribeExit();
        if (activeTurnAbort && remoteSessionId)
          client.cancelTurn(remoteSessionId, new Error('ACP conversation closed'));
        activeTurnAbort?.abort(new Error('ACP conversation closed'));
        if (inFlightTools.size > 0)
          await Promise.allSettled([...inFlightTools]);
        registeredMcp?.unregister();
        registeredMcp = null;
        if (remoteSessionId) {
          const id = remoteSessionId;
          client.clearSessionPermissions(id);
          if (options?.closeRemote) {
            remoteSessionId = null;
            sessionAttached = false;
            await client.closeSession(id);
          }
        }
      },
    };
  };

  const terminateSession = async (endpoint: AcpEndpoint, state: string | null): Promise<void> => {
    const sessionId = parseRemoteSessionId(state);
    if (!sessionId) return;
    const client = clients.get(endpoint.name);
    if (!client) return;
    await client.closeSession(sessionId);
  };

  const dispose = async (): Promise<void> => {
    const activeClients = [...clients.values()];
    clients.clear();
    await Promise.allSettled(activeClients.map(client => client.dispose()));
    await mcpServer.close();
    log.debug('ACP runtime disposed');
  };

  return {
    openConversation,
    terminateSession,
    dispose,
  };
};

export { evaluateAcpPermission } from './agy-provider';
export type { PermissionDecision } from './agy-provider';
export type { AcpAgentCapabilities, AcpSessionPermissionPolicy } from './client';
export { createAcpDriver } from './driver';
export type { CreateAcpDriverParams } from './driver';
