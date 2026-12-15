import { ProviderError } from '@cahciua/contracts';
import type {
  ContentPart,
  PromptEnvelope,
  TokenUsage,
  ToolSchema,
} from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';

import { createAgyProvider } from './agy-provider';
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
  /** Non-empty when the model attempted tool calls under `toolMode.kind === 'refuse_all'` (e.g. live compaction). */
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

/**
 * Stateful remote ACP conversation symmetric with `LlmConversation`.
 * Seals loopback MCP registration, subprocess lifecycle/restarts, idle timeout
 * heartbeats, provider metadata, prompt byte limits, and PNG image encoding
 * inside `@cahciua/acp`.
 */
export interface AcpConversation {
  runTurn: (prompt: PromptEnvelope, options?: { signal?: AbortSignal }) => Promise<AcpPromptResult>;
  steer: (prompt: PromptEnvelope) => Promise<boolean>;
  getState: () => string | null;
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

const MCP_SERVER_NAME = 'cahciua';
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
    const unsubscribeExit = client.onProcessExit(() => {
      sessionAttached = false;
    });
    let registeredMcp: RegisteredMcpEndpoint | null = null;
    let activeTurnAbort: AbortController | null = null;
    let activeRefusedTools: string[] = [];
    const inFlightTools = new Set<Promise<void>>();
    let closed = false;

    const ensureSessionReady = async (signal?: AbortSignal): Promise<string> => {
      if (closed) throw new Error('ACP conversation has been closed');
      if (sessionAttached && remoteSessionId) return remoteSessionId;

      const cwd = await raceWithAbort(client.ensureWorkspace(), signal);
      const tools = openParams.toolMode.kind === 'none' ? [] : openParams.toolMode.tools;
      const mcpServers: AcpMcpServerConfig[] = [];

      if (openParams.toolMode.kind !== 'none') {
        const mode = openParams.toolMode;
        registeredMcp ??= await raceWithAbort(mcpServer.register({
          tools: mode.tools,
          instructions: client.provider.buildMcpInstructions(mode.tools, MCP_SERVER_NAME),
          callTool: async (name, args) => {
            if (remoteSessionId) client.touchTurnActivity(remoteSessionId);
            if (mode.kind === 'refuse_all') {
              activeRefusedTools.push(name);
              return [{ kind: 'text', text: REFUSE_ALL_MESSAGE }];
            }
            const callSignal = activeTurnAbort?.signal;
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
          name: MCP_SERVER_NAME,
          url: registeredMcp.url,
          headers: [],
        });
      }

      const meta = client.provider.buildSessionMeta(openParams.systemPrompt, tools, MCP_SERVER_NAME);

      if (remoteSessionId) {
        await raceWithAbort(client.resumeSession(remoteSessionId, { cwd, mcpServers, meta }), signal);
      } else {
        const createdSessionId = await raceWithAbort(
          client.createSession({ cwd, mcpServers, meta }),
          signal,
        );
        try {
          for (const opt of client.provider.buildConfigOptions(openParams.endpoint))
            await raceWithAbort(client.setConfigOption(createdSessionId, opt.configId, opt.value), signal);
        } catch (error) {
          await client.closeSession(createdSessionId);
          throw error;
        }
        remoteSessionId = createdSessionId;
      }

      sessionAttached = true;
      return remoteSessionId;
    };

    return {
      async runTurn(prompt: PromptEnvelope, options?: { signal?: AbortSignal }): Promise<AcpPromptResult> {
        options?.signal?.throwIfAborted();
        const blocks = await encodePromptForAcp(prompt, client.provider.maxPromptBytes);
        options?.signal?.throwIfAborted();
        const sessionId = await ensureSessionReady(options?.signal);
        options?.signal?.throwIfAborted();

        const turnAbort = new AbortController();
        activeTurnAbort = turnAbort;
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
          const raw = await client.runTurn(sessionId, blocks, openParams.endpoint.turnTimeoutSec * 1000);
          return {
            stopReason: raw.stopReason,
            text: raw.text,
            thoughts: raw.thoughts,
            usage: raw.usage,
            refusedToolCalls: [...activeRefusedTools],
          };
        } finally {
          options?.signal?.removeEventListener('abort', onExternalAbort);
          if (activeTurnAbort === turnAbort) activeTurnAbort = null;
          if (inFlightTools.size > 0)
            await Promise.allSettled([...inFlightTools]);
        }
      },

      async steer(prompt: PromptEnvelope): Promise<boolean> {
        if (closed || !sessionAttached || !remoteSessionId) return false;
        const blocks = await encodePromptForAcp(prompt, client.provider.maxPromptBytes);
        return client.steerTurn(remoteSessionId, blocks);
      },

      getState(): string | null {
        return serializeRemoteSessionId(remoteSessionId);
      },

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
        if (options?.closeRemote && remoteSessionId) {
          const id = remoteSessionId;
          remoteSessionId = null;
          sessionAttached = false;
          await client.closeSession(id);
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
