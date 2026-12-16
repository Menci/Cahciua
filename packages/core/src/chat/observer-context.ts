import { applyPromptMediaBudget } from '@cahciua/context';
import { countPromptImages } from '@cahciua/contracts';
import type { ChatWindowRecord, DecisionAnswer, PromptEnvelope } from '@cahciua/contracts';

import { reduceChatWindow, renderChatWindowPrompt } from './window-prompt';
import type { ChatEnv } from '../env';

const FENCED_JSON_PATTERN = /^```(?:json)?\s*([\s\S]*?)\s*```$/i;

/**
 * Parses a JSON object from a generative observer response, stripping optional
 * markdown code fences and recovering a single `{ ... }` block wrapped in prose.
 */
export const parseObserverJsonObject = (rawText: string): Record<string, unknown> | null => {
  const trimmed = rawText.trim();
  const unfenced = FENCED_JSON_PATTERN.exec(trimmed)?.[1]?.trim() ?? trimmed;

  const tryParse = (candidate: string): Record<string, unknown> | null => {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
        return null;
      return parsed as Record<string, unknown>;
    } catch {
      return null;
    }
  };

  const direct = tryParse(unfenced);
  if (direct) return direct;

  const firstBrace = unfenced.indexOf('{');
  const lastBrace = unfenced.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace)
    return tryParse(unfenced.slice(firstBrace, lastBrace + 1));

  return null;
};

export const formatProbability = (p: number): string => p.toFixed(2);

export const requirePredicateProbability = (
  answers: ReadonlyMap<string, DecisionAnswer>,
  name: string,
  observerLabel: string,
): number => {
  const found = answers.get(name);
  if (!found)
    throw new Error(`${observerLabel} decision response missing required answer "${name}"`);
  if (found.type !== 'predicate')
    throw new Error(`${observerLabel} decision answer "${name}" expected type "predicate", got "${found.type}"`);
  return found.probability;
};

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
      throw new Error(`Chat ${env.chatId}: describeImage is required when ${roleLabel}.model sets images.maxCount`);
    prompt = await applyPromptMediaBudget(prompt, {
      maxImagesAllowed,
      strategy: 'batch',
      describeImage: env.describeImage,
      signal,
    });
  }

  return { prompt, lastCursor: timeline.lastCursor };
};
