import type {
  AgentActivationAction,
  AgentCompactionRequest,
  AgentCompactionResult,
  AgentDisposeOptions,
  AgentLiveContext,
  AgentSession,
  AgentSessionRecord,
  AgentTurnRequest,
  TokenUsage,
} from '@cahciua/contracts';
import type { AgentSessionStore } from '@cahciua/db';

import type { CahciuaTool } from '../tools';

export interface SessionCommitInput {
  sessionId: number | null;
  systemHash?: string;
  providerSessionId?: string | null;
  cursorMs: number;
  seedSummary: string | null;
  lastFedEventId: number;
  lastInputTokens: number;
  activeImageCount: number;
  interrupted: boolean;
  activationAction?: AgentActivationAction | null;
}

export interface ManagedTurnContext {
  request: AgentTurnRequest<CahciuaTool>;
  saved: AgentSessionRecord | null;
  warmSession: AgentSessionRecord | null;
  resolvePendingSeedRowId: (cursorMs: number) => number | null;
  commitSession: (input: SessionCommitInput) => number;
  createNeedsSeedRow: (params: {
    cursorMs: number;
    seedSummary: string | null;
    systemHash?: string;
  }) => AgentSessionRecord;
  store: AgentSessionStore;
}

export const MAX_COMPACTION_RETRIES = 3;
export const EMPTY_TURN_PLACEHOLDER = '[No new chatlog updates]';

export const createEmptyTokenUsage = (): TokenUsage => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
});

export interface ManagedCompactionContext {
  request: AgentCompactionRequest<CahciuaTool>;
  activeSession: AgentSessionRecord | null;
  resolveLiveContext: () => Promise<AgentLiveContext<CahciuaTool> | null>;
  store: AgentSessionStore;
}

export interface ManagedAgentBackend {
  readonly adapterKind: string;
  readonly modelDisplayName: string;
  readonly modelKey: string;
  getActiveLastFedEventId?: () => number | null;
  getActiveTurnImageCount?: () => number | null;
  getSessionImageCount: (saved: AgentSessionRecord) => number;
  runTurn: (ctx: ManagedTurnContext) => Promise<void>;
  compact: (ctx: ManagedCompactionContext) => Promise<AgentCompactionResult>;
  notifyNewEvents?: () => void;
  onReset?: (saved: AgentSessionRecord | null) => Promise<void>;
  dispose: (options?: AgentDisposeOptions) => Promise<void>;
}

/**
 * Shared stateful `AgentSession` shell owning `agent_sessions` cursor/seed
 * lifecycle so LLM and ACP backends only implement turn execution, compaction,
 * and provider state transitions.
 */
export const createManagedAgentSession = (
  store: AgentSessionStore,
  backend: ManagedAgentBackend,
): AgentSession<CahciuaTool> => {
  let lastLiveContext: AgentLiveContext<CahciuaTool> | null = null;
  const createNeedsSeedRow = (params: {
    cursorMs: number;
    seedSummary: string | null;
    systemHash?: string;
  }): AgentSessionRecord =>
    store.create({
      adapterKind: backend.adapterKind,
      modelName: backend.modelKey,
      systemHash: params.systemHash ?? '',
      providerSessionId: null,
      cursorMs: params.cursorMs,
      seedSummary: params.seedSummary,
      lastFedEventId: 0,
      lastInputTokens: 0,
      activeImageCount: 0,
      interrupted: false,
      activationAction: null,
      needsSeed: true,
    });

  const commitSession = (input: SessionCommitInput): number => {
    const state = {
      modelName: backend.modelKey,
      systemHash: input.systemHash ?? '',
      providerSessionId: input.providerSessionId ?? null,
      cursorMs: input.cursorMs,
      seedSummary: input.seedSummary,
      lastFedEventId: input.lastFedEventId,
      lastInputTokens: input.lastInputTokens,
      activeImageCount: input.activeImageCount,
      interrupted: input.interrupted,
      activationAction: input.interrupted ? (input.activationAction ?? null) : null,
      needsSeed: false,
    };
    if (input.sessionId == null) {
      const created = store.create({
        adapterKind: backend.adapterKind,
        ...state,
      });
      return created.id;
    }
    store.update(input.sessionId, state);
    return input.sessionId;
  };

  const isActiveSession = (saved: AgentSessionRecord | null): saved is AgentSessionRecord =>
    saved !== null && !saved.needsSeed && saved.adapterKind === backend.adapterKind;

  const hasActiveSession = (): boolean => isActiveSession(store.loadActive());

  const getLastFedEventId = (): number => {
    const active = backend.getActiveLastFedEventId?.();
    if (active != null) return active;
    const saved = store.loadActive();
    return isActiveSession(saved) ? saved.lastFedEventId : 0;
  };

  const getActiveImageCount = (): number => {
    const active = backend.getActiveTurnImageCount?.();
    if (active != null) return active;
    const saved = store.loadActive();
    return isActiveSession(saved) ? backend.getSessionImageCount(saved) : 0;
  };

  const reset = async (next: { cursorMs: number; summary?: string }): Promise<AgentSessionRecord> => {
    const saved = store.loadActive();
    await backend.onReset?.(saved);
    return createNeedsSeedRow({
      cursorMs: next.cursorMs,
      seedSummary: next.summary ?? null,
    });
  };

  const runTurn = async (request: AgentTurnRequest<CahciuaTool>): Promise<void> => {
    lastLiveContext = { systemPrompt: request.systemPrompt, tools: request.tools };
    const saved = store.loadActive();
    const warmSession = isActiveSession(saved) && saved.cursorMs === request.cursorMs
      ? saved
      : null;

    const resolvePendingSeedRowId = (cursorMs: number): number | null =>
      saved?.needsSeed && saved.adapterKind === backend.adapterKind && saved.cursorMs === cursorMs
        ? saved.id
        : null;

    await backend.runTurn({
      request,
      saved,
      warmSession,
      resolvePendingSeedRowId,
      commitSession,
      createNeedsSeedRow,
      store,
    });
  };

  const compact = async (request: AgentCompactionRequest<CahciuaTool>): Promise<AgentCompactionResult> => {
    const saved = store.loadActive();
    const activeSession = isActiveSession(saved) ? saved : null;
    return await backend.compact({
      request,
      activeSession,
      resolveLiveContext: async () => (request.getLiveContext ? await request.getLiveContext() : lastLiveContext),
      store,
    });
  };

  return {
    adapterKind: backend.adapterKind,
    modelDisplayName: backend.modelDisplayName,
    hasActiveSession,
    getLastFedEventId,
    getActiveImageCount,
    runTurn,
    compact,
    ...(backend.notifyNewEvents ? { notifyNewEvents: backend.notifyNewEvents } : {}),
    reset,
    dispose: backend.dispose,
  };
};
