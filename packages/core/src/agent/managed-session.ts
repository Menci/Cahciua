import type { AgentSession, AgentSessionRecord, AgentTurnRequest } from '@cahciua/contracts';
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
  interrupted: boolean;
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

export interface ManagedAgentBackend {
  readonly adapterKind: string;
  readonly modelDisplayName: string;
  readonly modelKey: string;
  getActiveLastFedEventId?: () => number | null;
  runTurn: (ctx: ManagedTurnContext) => Promise<void>;
  notifyNewEvents?: () => void;
  onReset?: (saved: AgentSessionRecord | null) => Promise<void>;
  dispose: () => Promise<void>;
}

/**
 * Shared stateful `AgentSession` shell owning `agent_sessions` cursor/seed
 * lifecycle so LLM and ACP backends only implement turn execution and provider
 * state transitions.
 */
export const createManagedAgentSession = (
  store: AgentSessionStore,
  backend: ManagedAgentBackend,
): AgentSession<CahciuaTool> => {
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
      interrupted: false,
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
      interrupted: input.interrupted,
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

  const getLastFedEventId = (): number => {
    const active = backend.getActiveLastFedEventId?.();
    if (active != null) return active;
    const saved = store.loadActive();
    if (!saved || saved.needsSeed || saved.adapterKind !== backend.adapterKind)
      return 0;
    return saved.lastFedEventId;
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
    const saved = store.loadActive();
    const warmSession = saved
      && !saved.needsSeed
      && saved.adapterKind === backend.adapterKind
      && saved.cursorMs === request.cursorMs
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

  return {
    adapterKind: backend.adapterKind,
    modelDisplayName: backend.modelDisplayName,
    getLastFedEventId,
    runTurn,
    ...(backend.notifyNewEvents ? { notifyNewEvents: backend.notifyNewEvents } : {}),
    reset,
    dispose: backend.dispose,
  };
};
