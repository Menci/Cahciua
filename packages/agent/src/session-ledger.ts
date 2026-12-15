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
} from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';

export interface SessionLedgerDeps {
  readonly role: AgentSessionRole;
  readonly backendKind: SessionBackendKind;
  readonly model: string;
  readonly systemHash: string;
  readonly maxImagesAllowed?: number;
  readonly isContinuationValid?: (state: string | null) => boolean;
  readonly sessionStore: AgentSessionStore;
  readonly describeImage?: ImageDescriber;
  readonly logger: Logger;
}

/**
 * Pure session compatibility & image-watermark budget policy bound to a single
 * `Agent`'s immutable invariants (`backendKind`, `model`, `systemHash`,
 * `maxImagesAllowed`).
 */
export const createSessionLedger = (deps: SessionLedgerDeps) => {
  const {
    role,
    backendKind,
    model,
    systemHash,
    maxImagesAllowed,
    isContinuationValid,
    sessionStore,
    describeImage,
    logger,
  } = deps;

  const isRowCompatible = (row: AgentSessionRecord | null): row is AgentSessionRecord =>
    row !== null
    && row.stepCount > 0
    && row.backendKind === backendKind
    && row.modelName === model
    && row.systemHash === systemHash
    && (isContinuationValid ? isContinuationValid(row.backendState) : true);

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
    logReseed,
  };
};

export type SessionLedger = ReturnType<typeof createSessionLedger>;
