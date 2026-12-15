import { applyContentImageBudget, applyPromptMediaBudget } from '@cahciua/context';
import type { MediaBudgetStrategy } from '@cahciua/context';
import { countContentImages, countPromptImages } from '@cahciua/contracts';
import type {
  AgentSessionRecord,
  AgentSessionRole,
  AgentSessionStore,
  ContentPart,
  ImageDescriber,
  PromptEnvelope,
  SessionBackendKind,
  ToolCall,
} from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';

export interface SessionLedgerDeps {
  readonly role: AgentSessionRole;
  readonly backendKind: SessionBackendKind;
  readonly model: string;
  readonly systemHash: string;
  readonly maxImagesAllowed?: number;
  readonly sessionStore: AgentSessionStore;
  readonly describeImage?: ImageDescriber;
  readonly logger: Logger;
}

export interface PendingToolsTracker {
  readonly add: (call: ToolCall) => void;
  readonly remove: (callId: string) => void;
  readonly replace: (calls: readonly ToolCall[]) => void;
  readonly list: () => ToolCall[];
}

/**
 * Shared durable session-row, image-watermark, and crash-recovery tracker used
 * identically by all `AgentBackend` implementations. All session invariants
 * (`backendKind`, `model`, `systemHash`, `maxImagesAllowed`) are bound once at
 * construction time.
 */
export const createSessionLedger = (deps: SessionLedgerDeps) => {
  const { role, backendKind, model, systemHash, maxImagesAllowed, sessionStore, describeImage, logger } = deps;

  const isRowCompatible = (row: AgentSessionRecord | null): row is AgentSessionRecord =>
    row !== null
    && row.stepCount > 0
    && row.backendKind === backendKind
    && row.modelName === model
    && row.systemHash === systemHash;

  const requireDescriber = (): ImageDescriber => {
    if (!describeImage)
      throw new Error(`Agent ${role}: describeImage is required when maxImagesAllowed is set (${maxImagesAllowed})`);
    return describeImage;
  };

  const exceedsWatermark = (activeImages: number, incomingImages: number): boolean =>
    maxImagesAllowed !== undefined
    && maxImagesAllowed > 0
    && activeImages + incomingImages > maxImagesAllowed;

  const budgetPrompt = async (
    prompt: PromptEnvelope,
    strategy: MediaBudgetStrategy,
    signal?: AbortSignal,
  ): Promise<{ prompt: PromptEnvelope; images: number }> => {
    if (maxImagesAllowed === undefined)
      return { prompt, images: countPromptImages(prompt) };
    const budgeted = await applyPromptMediaBudget(prompt, {
      maxImagesAllowed,
      strategy,
      describeImage: requireDescriber(),
      signal,
    });
    return { prompt: budgeted, images: countPromptImages(budgeted) };
  };

  const budgetSeedPrompt = (
    prompt: PromptEnvelope,
    signal?: AbortSignal,
  ): Promise<{ prompt: PromptEnvelope; images: number }> =>
    budgetPrompt(prompt, maxImagesAllowed === 0 ? 'exact' : 'headroom', signal);

  const budgetDeltaPrompt = async (
    prompt: PromptEnvelope,
    signal?: AbortSignal,
  ): Promise<{ prompt: PromptEnvelope; images: number }> => {
    if (maxImagesAllowed === 0) return await budgetPrompt(prompt, 'exact', signal);
    return { prompt, images: countPromptImages(prompt) };
  };

  const budgetPartsZeroCap = async (
    parts: readonly ContentPart[],
    signal?: AbortSignal,
  ): Promise<readonly ContentPart[]> => {
    if (maxImagesAllowed !== 0 || countContentImages(parts) === 0) return parts;
    return await applyContentImageBudget(parts, {
      maxImagesAllowed: 0,
      strategy: 'exact',
      describeImage: requireDescriber(),
      signal,
    });
  };

  const createPendingTracker = (
    rowId: number,
    getSnapshot: () => { activeImageCount: number; stepCount: number },
  ): PendingToolsTracker => {
    const map = new Map<string, ToolCall>();
    const sync = (): void => {
      const snap = getSnapshot();
      sessionStore.update(rowId, {
        activeImageCount: snap.activeImageCount,
        stepCount: snap.stepCount,
        turnState: { status: 'running', pendingTools: [...map.values()] },
      });
    };
    return {
      add(call) {
        map.set(call.callId, call);
        sync();
      },
      remove(callId) {
        map.delete(callId);
        sync();
      },
      replace(calls) {
        map.clear();
        for (const call of calls) map.set(call.callId, call);
      },
      list: () => [...map.values()],
    };
  };

  const logReseed = (reason: string, activeImages: number, incomingImages: number): void => {
    logger.withFields({
      reason,
      activeImages,
      incomingImages,
      maxImagesAllowed,
    }).log('Image watermark exceeded; re-seeding session');
  };

  return {
    store: sessionStore,
    backendKind,
    model,
    systemHash,
    maxImagesAllowed,
    isRowCompatible,
    exceedsWatermark,
    budgetPrompt,
    budgetSeedPrompt,
    budgetDeltaPrompt,
    budgetPartsZeroCap,
    createPendingTracker,
    logReseed,
  };
};

export type SessionLedger = ReturnType<typeof createSessionLedger>;
