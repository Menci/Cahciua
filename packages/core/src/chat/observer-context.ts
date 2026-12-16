import { applyPromptMediaBudget } from '@cahciua/context';
import { countPromptImages } from '@cahciua/contracts';
import type { ChatWindowRecord, PromptEnvelope } from '@cahciua/contracts';

import { reduceChatWindow, renderChatWindowPrompt } from './window-prompt';
import type { ChatEnv } from '../env';

export interface BuildObserverPromptParams {
  readonly env: ChatEnv;
  readonly window: ChatWindowRecord;
  readonly volatileTail: string;
  readonly maxImagesAllowed?: number;
  readonly roleLabel: string;
  readonly signal?: AbortSignal;
}

export interface ObserverPromptResult {
  readonly prompt: PromptEnvelope;
  readonly lastCursor: number;
}

/**
 * Shared stateless chat-window prompt builder for observer evaluations
 * (Probe and outbound send guard). Uses frozen probe checkpoints and strided
 * `'batch'` image budgeting so KV-cache prefixes stay stable across checks.
 */
export const buildObserverPrompt = async (
  params: BuildObserverPromptParams,
): Promise<ObserverPromptResult> => {
  const { env, window, volatileTail, maxImagesAllowed, roleLabel, signal } = params;
  const checkpoints = env.stores.probe.loadCheckpoints(window.windowEpochId);

  const timeline = reduceChatWindow({
    env,
    cursorEventId: window.cursorEventId,
    frozenCheckpoints: checkpoints,
  });

  const stickerPacks = env.stores.window.ensureStickerPacksSnapshot(
    () => env.services.stickerPacks.buildWindowSnapshot(env.chatId),
  );

  let prompt = renderChatWindowPrompt(env, timeline, {
    ...(window.summary ? { summary: window.summary } : {}),
    stickerPacks,
    volatileTail,
  });

  if (maxImagesAllowed !== undefined && countPromptImages(prompt) > 0) {
    if (!env.describeImage)
      throw new Error(`Chat ${env.chatId}: describeImage is required when ${roleLabel}.model sets maxImagesAllowed`);
    prompt = await applyPromptMediaBudget(prompt, {
      maxImagesAllowed,
      strategy: 'batch',
      describeImage: env.describeImage,
      signal,
    });
  }

  return { prompt, lastCursor: timeline.lastCursor };
};
