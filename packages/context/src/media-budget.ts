import type {
  ContentPart,
  ImageContentPart,
  ImageDescriber,
  PromptEnvelope,
} from '@cahciua/contracts';

import { escapeXml } from './xml';

/**
 * Image-count downgrade policy:
 *
 * - `exact`: downgrade strictly the excess `max(0, total - cap)` oldest images.
 * - `batch`: strided step function for stateless Probe so `downgradeCount` stays
 *   constant across `stride` incoming images, preserving KV-cache prefixes.
 * - `headroom`: trim down to `floor(cap * 0.75)` (min 1 when cap > 0) on seed /
 *   re-seed so warm sessions have append headroom before the next re-seed.
 */
export type MediaBudgetStrategy = 'exact' | 'batch' | 'headroom';

export interface MediaBudgetOptions {
  readonly maxImagesAllowed: number;
  readonly strategy: MediaBudgetStrategy;
  readonly describeImage: ImageDescriber;
  readonly signal?: AbortSignal;
}

export const computeDowngradeCount = (
  totalImages: number,
  maxImagesAllowed: number,
  strategy: MediaBudgetStrategy,
): number => {
  if (totalImages <= maxImagesAllowed) return 0;
  if (maxImagesAllowed <= 0) return totalImages;
  if (strategy === 'exact') return totalImages - maxImagesAllowed;

  const keepTarget = Math.max(1, Math.floor(maxImagesAllowed * 0.75));
  if (strategy === 'headroom')
    return Math.max(0, totalImages - keepTarget);

  const stride = Math.max(1, maxImagesAllowed - keepTarget + 1);
  const batches = Math.ceil((totalImages - maxImagesAllowed) / stride);
  return Math.min(totalImages, batches * stride);
};

const coalesceText = (parts: readonly ContentPart[]): ContentPart[] => {
  const out: ContentPart[] = [];
  for (const part of parts) {
    const prev = out.at(-1);
    if (part.kind === 'text' && prev?.kind === 'text')
      out[out.length - 1] = { kind: 'text', text: prev.text + part.text };
    else
      out.push(part);
  }
  return out;
};

const describePrefixImages = async (
  images: readonly ImageContentPart[],
  count: number,
  options: MediaBudgetOptions,
): Promise<string[]> =>
  await Promise.all(
    images.slice(0, count).map(img =>
      options.describeImage({
        buffer: img.data,
        detail: img.detail,
        meta: img.meta,
        signal: options.signal,
      })),
  );

/**
 * Single image-budget engine for the entire codebase. Replaces the oldest
 * excess `ImageContentPart`s in-place with XML-escaped descriptions and
 * coalesces adjacent text blocks without touching surrounding tags.
 */
export const applyContentImageBudget = async (
  parts: readonly ContentPart[],
  options: MediaBudgetOptions,
): Promise<ContentPart[]> => {
  const images: ImageContentPart[] = [];
  for (const part of parts) {
    if (part.kind === 'image') images.push(part);
  }
  const downgradeCount = computeDowngradeCount(images.length, options.maxImagesAllowed, options.strategy);
  if (downgradeCount === 0) return [...parts];

  const descriptions = await describePrefixImages(images, downgradeCount, options);
  let imageIdx = 0;
  const replaced: ContentPart[] = [];
  for (const part of parts) {
    if (part.kind === 'image') {
      const idx = imageIdx++;
      if (idx < downgradeCount) {
        replaced.push({ kind: 'text', text: escapeXml(descriptions[idx]!) });
      } else {
        replaced.push(part);
      }
    } else {
      replaced.push(part);
    }
  }
  return coalesceText(replaced);
};

/** Applies the single image-budget invariant across all groups of a `PromptEnvelope` in chronological order. */
export const applyPromptMediaBudget = async (
  envelope: PromptEnvelope,
  options: MediaBudgetOptions,
): Promise<PromptEnvelope> => {
  const images: ImageContentPart[] = [];
  for (const group of envelope.stableGroups) {
    for (const part of group) {
      if (part.kind === 'image') images.push(part);
    }
  }
  if (envelope.volatileTail) {
    for (const part of envelope.volatileTail) {
      if (part.kind === 'image') images.push(part);
    }
  }

  const downgradeCount = computeDowngradeCount(images.length, options.maxImagesAllowed, options.strategy);
  if (downgradeCount === 0) return envelope;

  const descriptions = await describePrefixImages(images, downgradeCount, options);
  let imageIdx = 0;

  const rewriteGroup = (group: readonly ContentPart[]): ContentPart[] => {
    const out: ContentPart[] = [];
    for (const part of group) {
      if (part.kind === 'image') {
        const idx = imageIdx++;
        if (idx < downgradeCount)
          out.push({ kind: 'text', text: escapeXml(descriptions[idx]!) });
        else
          out.push(part);
      } else {
        out.push(part);
      }
    }
    return coalesceText(out);
  };

  return {
    stableGroups: envelope.stableGroups.map(rewriteGroup),
    ...(envelope.volatileTail ? { volatileTail: rewriteGroup(envelope.volatileTail) } : {}),
  };
};
