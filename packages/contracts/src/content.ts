export type ImageDetail = 'low' | 'high';

export type ModelImageFormat = 'webp' | 'jpeg' | 'png';

/** Per-model outbound image cap and wire encoding configuration. */
export interface ModelImagesConfig<F extends ModelImageFormat = ModelImageFormat> {
  /** Maximum inline images kept in context; excess oldest images are downgraded via image-to-text (`0` = text-only). */
  readonly maxCount?: number;
  /** Target wire encoding format for outbound images. When omitted, transports preserve supported input MIME or apply their protocol default. */
  readonly format?: F;
  /** Lossy compression quality (`1`–`100`) for `jpeg` and `webp` encoding. */
  readonly quality?: number;
}

export interface ImageFrameStrip {
  readonly timestampsSec: readonly number[];
  readonly durationSec?: number;
}

/**
 * XML-free semantic metadata describing what an image depicts.
 * Carried alongside `ImageContentPart` for unified image-to-text downgrade
 * and cache keying; never serialized on provider wire formats.
 */
export type ImageMeta =
  | { readonly kind: 'photo'; readonly caption?: string }
  | {
    readonly kind: 'sticker';
    readonly pack?: string;
    readonly packId?: string;
    readonly emoji?: string;
    readonly strip?: ImageFrameStrip;
    readonly caption?: string;
  }
  | { readonly kind: 'animation'; readonly strip?: ImageFrameStrip; readonly caption?: string }
  | {
    readonly kind: 'custom_emoji';
    readonly pack?: string;
    readonly packId?: string;
    readonly emoji?: string;
    readonly strip?: ImageFrameStrip;
  }
  | { readonly kind: 'avatar'; readonly subject?: string }
  | { readonly kind: 'link_preview'; readonly title?: string; readonly description?: string }
  | {
    readonly kind: 'sticker_pack';
    readonly packId: string;
    readonly title: string;
    readonly page: number;
    readonly pageCount: number;
    readonly stickerNumbers: readonly number[];
  };

export interface ImageContentPart {
  readonly kind: 'image';
  readonly data: Buffer;
  readonly mimeType: string;
  readonly detail?: ImageDetail;
  readonly meta?: ImageMeta;
}

export type ContentPart =
  | { readonly kind: 'text'; readonly text: string }
  | ImageContentPart;

/**
 * Structured user prompt separating KV-cache-stable groups from an optional
 * volatile tail (current time, live runtime status, trailing instructions).
 *
 * Each provider maps `stableGroups` onto its own cache-boundary primitive
 * (for example, Anthropic `cache_control` breakpoints) without exposing
 * protocol limits to callers.
 */
export interface PromptEnvelope {
  readonly stableGroups: readonly (readonly ContentPart[])[];
  readonly volatileTail?: readonly ContentPart[];
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ToolCall {
  readonly callId: string;
  readonly name: string;
  readonly args: string;
}

export const plainPrompt = (parts: readonly ContentPart[]): PromptEnvelope => ({
  stableGroups: parts.length > 0 ? [parts] : [],
});

const appendCoalescedPart = (target: ContentPart[], part: ContentPart): void => {
  const prev = target.at(-1);
  if (part.kind === 'text' && prev?.kind === 'text')
    target[target.length - 1] = { kind: 'text', text: prev.text + part.text };
  else
    target.push(part);
};

/**
 * Flattens a `PromptEnvelope` into ordered `ContentPart`s using canonical
 * delimiters (`\n` between non-empty `stableGroups`, `\n\n` before a
 * non-empty `volatileTail`) and coalesces adjacent text parts.
 */
export const flattenPromptEnvelope = (envelope: PromptEnvelope): ContentPart[] => {
  const out: ContentPart[] = [];
  let hasStable = false;
  for (const group of envelope.stableGroups) {
    if (group.length === 0) continue;
    if (hasStable) appendCoalescedPart(out, { kind: 'text', text: '\n' });
    for (const part of group) appendCoalescedPart(out, part);
    hasStable = true;
  }
  if (envelope.volatileTail && envelope.volatileTail.length > 0) {
    if (out.length > 0) appendCoalescedPart(out, { kind: 'text', text: '\n\n' });
    for (const part of envelope.volatileTail) appendCoalescedPart(out, part);
  }
  return out;
};

export const countContentImages = (parts: readonly ContentPart[]): number => {
  let count = 0;
  for (const part of parts) {
    if (part.kind === 'image') count++;
  }
  return count;
};

export const countPromptImages = (envelope: PromptEnvelope): number => {
  let count = 0;
  for (const group of envelope.stableGroups) count += countContentImages(group);
  if (envelope.volatileTail) count += countContentImages(envelope.volatileTail);
  return count;
};

export const emptyTokenUsage = (): TokenUsage => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
});

export const addTokenUsage = (a: TokenUsage, b: TokenUsage): TokenUsage => ({
  inputTokens: a.inputTokens + b.inputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
  cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
});
