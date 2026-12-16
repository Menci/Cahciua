import { createHash } from 'node:crypto';

import {
  isNonRetriableEnrichmentError,
  isProviderError,
  mergeCustomEmoji,
  NonRetriableEnrichmentError,
  plainPrompt,
  retryTransient,
} from '@cahciua/contracts';
import type {
  ChatCustomEmoji,
  CustomEmojiAsset,
  CustomEmojiMedia,
  ImageDetail,
  ImageMeta,
  InboundAttachmentEnrichment,
  MediaDescriber,
  MediaDescription,
} from '@cahciua/contracts';
import { callLlm } from '@cahciua/llm';
import type { LlmEndpoint } from '@cahciua/llm';
import { renderImageToTextSystemPrompt } from '@cahciua/prompts';
import type { Logger } from '@guiiai/logg';
import pLimit from 'p-limit';
import sharp from 'sharp';

import { canExtractFrames, deduplicateFramesWithTimestamps, extractFrames } from './frame-extractor';
import { MAX_STICKER_PACK_SHEET_HEIGHT } from './sticker-pack-sheet';
import { canGenerateThumbnail, generateThumbnail, isFatalImageDecodeError, stitchFrameStrip } from './thumbnail';

const DEFAULT_MAX_ANIMATION_FRAMES = 5;
const MEDIA_STRIP_FRAME_EDGE = 200;
const CUSTOM_EMOJI_EDGE = 96;
const IMAGE_TO_TEXT_LOW_EDGE = 512;
const IMAGE_TO_TEXT_HIGH_EDGE = 1024;
const STRIP_TO_TEXT_LOW_EDGE = 1200;
const STRIP_TO_TEXT_HIGH_EDGE = 2048;
const EMPTY_ALT_TEXT_MAX_ATTEMPTS = 2;
const MAX_REJECTED_IMAGE_CACHE = 512;

const isPermanentImageRejection = (error: unknown): boolean =>
  isNonRetriableEnrichmentError(error)
  || isProviderError(error, 'payload_rejected');

const formatMediaError = (error: unknown): string => {
  const msg = error instanceof Error ? error.message.trim() : String(error).trim();
  return msg.length > 0 ? msg.slice(0, 160) : 'unknown media error';
};

const classifyMediaError = (error: unknown): unknown => {
  if (isNonRetriableEnrichmentError(error)) return error;
  if (isProviderError(error)) return error;
  return error;
};

const raceWithAbort = <T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> => {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason);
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

const toPng = async (buffer: Buffer, maxEdge = IMAGE_TO_TEXT_LOW_EDGE): Promise<Buffer> => {
  try {
    return await sharp(buffer)
      .resize(maxEdge, maxEdge, { fit: 'inside', withoutEnlargement: true })
      .png()
      .toBuffer();
  } catch (error) {
    if (isFatalImageDecodeError(error)) throw error;
    throw new NonRetriableEnrichmentError('Failed to decode image for vision model', { cause: error });
  }
};

/**
 * Computes a deterministic cross-chat cache key strictly from the image bytes,
 * requested detail, and intrinsic media semantics (never message-specific
 * captions, avatar owners, or link preview titles).
 */
export const computeDescriptionCacheKey = (
  buffer: Buffer,
  detail?: ImageDetail,
  meta?: ImageMeta,
): string => {
  const hasher = createHash('sha256');
  hasher.update(buffer);
  hasher.update('\0');
  hasher.update(detail ?? 'low');
  if (meta) {
    hasher.update('\0');
    hasher.update(meta.kind);
    if ('pack' in meta && meta.pack) {
      hasher.update('\0pack:');
      hasher.update(meta.pack);
    }
    if ('packId' in meta && meta.packId) {
      hasher.update('\0packId:');
      hasher.update(meta.packId);
    }
    if ('emoji' in meta && meta.emoji) {
      hasher.update('\0emoji:');
      hasher.update(meta.emoji);
    }
    if ('strip' in meta && meta.strip) {
      hasher.update('\0strip:');
      hasher.update(JSON.stringify({
        durationSec: meta.strip.durationSec,
        timestampsSec: meta.strip.timestampsSec.map(t => Number(t.toFixed(2))),
      }));
    }
    if (meta.kind === 'sticker_pack') {
      hasher.update('\0sheet:');
      hasher.update(JSON.stringify({
        title: meta.title,
        page: meta.page,
        pageCount: meta.pageCount,
        stickerNumbers: meta.stickerNumbers,
      }));
    }
  }
  return hasher.digest('hex');
};

export interface ChatMediaPolicy {
  readonly maxAnimationFrames?: number;
  readonly imageToText?: { readonly model: LlmEndpoint; readonly maxConcurrency: number };
}

export interface MediaDescriberDeps {
  readonly policies: ReadonlyMap<string, ChatMediaPolicy>;
  readonly lookupDescription: (hash: string) => MediaDescription | null;
  readonly persistDescription: (record: MediaDescription) => void;
  readonly lookupCustomEmoji: (customEmojiId: string) => CustomEmojiAsset | null;
  readonly persistCustomEmoji: (record: CustomEmojiAsset) => void;
  readonly getCustomEmojiInfo: (customEmojiIds: string[], signal?: AbortSignal) => Promise<CustomEmojiMedia[]>;
  readonly logger: Logger;
}

interface CompiledPolicy {
  readonly maxAnimationFrames: number;
  readonly imageToText?: {
    readonly model: LlmEndpoint;
    readonly limit: ReturnType<typeof pLimit>;
  };
}

interface InflightEntry {
  promise: Promise<MediaDescription>;
  controller: AbortController;
  waiters: number;
}

export const createMediaDescriber = (deps: MediaDescriberDeps): MediaDescriber => {
  const log = deps.logger.withContext('media');
  const compiled = new Map<string, CompiledPolicy>();

  for (const [chatId, policy] of deps.policies) {
    compiled.set(chatId, {
      maxAnimationFrames: policy.maxAnimationFrames ?? DEFAULT_MAX_ANIMATION_FRAMES,
      ...(policy.imageToText
        ? { imageToText: { model: policy.imageToText.model, limit: pLimit(policy.imageToText.maxConcurrency) } }
        : {}),
    });
  }

  const inflight = new Map<string, InflightEntry>();
  const rejectedCache = new Map<string, string>();

  const rememberRejected = (hash: string, reason: string): void => {
    if (rejectedCache.size >= MAX_REJECTED_IMAGE_CACHE) {
      const oldest = rejectedCache.keys().next().value;
      if (oldest !== undefined) rejectedCache.delete(oldest);
    }
    rejectedCache.set(hash, reason);
  };

  const describeWithCache = (
    hash: string,
    limit: ReturnType<typeof pLimit>,
    model: LlmEndpoint,
    system: string,
    imageBuffer: Buffer,
    detail: ImageDetail | undefined,
    maxEdge: number,
    signal?: AbortSignal,
  ): Promise<MediaDescription> => {
    signal?.throwIfAborted();
    const cached = deps.lookupDescription(hash);
    if (cached) return Promise.resolve(cached);

    let shared = inflight.get(hash);
    if (!shared) {
      const controller = new AbortController();
      const promise = limit(async () => {
        const recheck = deps.lookupDescription(hash);
        if (recheck) return recheck;
        controller.signal.throwIfAborted();

        const png = await toPng(imageBuffer, maxEdge);
        controller.signal.throwIfAborted();

        let altText = '';
        for (let attempt = 1; attempt <= EMPTY_ALT_TEXT_MAX_ATTEMPTS; attempt++) {
          const result = await retryTransient(
            () => callLlm({
              endpoint: model,
              system,
              prompt: plainPrompt([
                { kind: 'image', data: png, mimeType: 'image/png', ...(detail ? { detail } : {}) },
                { kind: 'text', text: 'Describe this image.' },
              ]),
              signal: controller.signal,
              logger: deps.logger,
              label: 'image-to-text',
            }),
            {
              signal: controller.signal,
              onRetry: ({ error, attempt: retryNum, maxRetries, delayMs }) => {
                log.withError(error).withFields({
                  hash: hash.slice(0, 12),
                  attempt: retryNum,
                  maxRetries,
                  delayMs,
                }).warn('Transient image-to-text error; retrying');
              },
            },
          );
          altText = result.text.trim();
          if (altText.length > 0) break;
          log.withFields({ hash: hash.slice(0, 12), attempt }).warn('image-to-text returned empty alt text');
        }

        if (altText.length === 0)
          throw new NonRetriableEnrichmentError('image-to-text returned empty description');

        const record: MediaDescription = { hash, altText };
        deps.persistDescription(record);
        return record;
      });

      shared = { promise, controller, waiters: 0 };
      inflight.set(hash, shared);
      const cleanup = (): void => {
        if (inflight.get(hash) === shared) inflight.delete(hash);
      };
      promise.then(cleanup, cleanup);
    }

    shared.waiters++;
    if (!signal) {
      return shared.promise.finally(() => {
        shared.waiters--;
      });
    }

    return new Promise<MediaDescription>((resolve, reject) => {
      let settled = false;
      const detach = (): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        shared.waiters--;
      };
      const onAbort = (): void => {
        detach();
        if (shared.waiters === 0) {
          if (inflight.get(hash) === shared) inflight.delete(hash);
          shared.controller.abort(signal.reason);
        }
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      shared.promise.then(
        value => {
          if (settled) return;
          detach();
          resolve(value);
        },
        error => {
          if (settled) return;
          detach();
          reject(error);
        },
      );
    });
  };

  const enrichCustomEmojis = async (
    chatId: string,
    items: readonly ChatCustomEmoji[],
    maxFrames: number,
    signal?: AbortSignal,
  ): Promise<void> => {
    signal?.throwIfAborted();
    const uncachedById = new Map<string, ChatCustomEmoji>();
    for (const item of items) {
      if (deps.lookupCustomEmoji(item.id)) continue;
      const existing = uncachedById.get(item.id);
      uncachedById.set(item.id, existing ? mergeCustomEmoji(existing, item) : item);
    }
    const uncached = [...uncachedById.values()];
    if (uncached.length === 0) return;

    const ids = uncached.map(it => it.id);
    let infoList: CustomEmojiMedia[];
    try {
      infoList = await raceWithAbort(deps.getCustomEmojiInfo(ids, signal), signal);
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      const classified = classifyMediaError(error);
      if (isNonRetriableEnrichmentError(classified)) {
        const msg = formatMediaError(classified);
        log.withError(classified).withFields({ chatId, customEmojiIds: ids }).warn('Custom emoji lookup permanently failed');
        for (const item of uncached) {
          deps.persistCustomEmoji({
            customEmojiId: item.id,
            status: 'error',
            ...(item.pack ? { pack: item.pack } : {}),
            ...(item.packId ? { packId: item.packId } : {}),
            error: msg,
          });
        }
        return;
      }
      throw classified;
    }

    const infoMap = new Map(infoList.map(info => [info.customEmojiId, info]));
    signal?.throwIfAborted();

    await Promise.all(uncached.map(async item => {
      signal?.throwIfAborted();
      const info = infoMap.get(item.id);
      if (!info) {
        deps.persistCustomEmoji({
          customEmojiId: item.id,
          status: 'error',
          ...(item.pack ? { pack: item.pack } : {}),
          ...(item.packId ? { packId: item.packId } : {}),
          error: 'sticker not found',
        });
        return;
      }
      try {
        const buffer = await raceWithAbort(info.download(signal), signal);
        signal?.throwIfAborted();
        if (info.format === 'static') {
          const thumb = await generateThumbnail(buffer, { maxEdge: CUSTOM_EMOJI_EDGE });
          deps.persistCustomEmoji({
            customEmojiId: item.id,
            status: 'ready',
            thumbnailWebp: thumb.thumbnailWebp,
            width: thumb.width,
            height: thumb.height,
            ...(item.pack ? { pack: item.pack } : {}),
            ...(item.packId ? { packId: item.packId } : {}),
          });
        } else {
          const extracted = await extractFrames(buffer, {
            type: 'sticker',
            isAnimatedSticker: info.format === 'animated',
            isVideoSticker: info.format === 'video',
          }, maxFrames, signal);
          signal?.throwIfAborted();
          const unique = deduplicateFramesWithTimestamps(extracted.frames, extracted.frameTimestamps);
          const strip = await stitchFrameStrip(unique.frames, { frameMaxEdge: CUSTOM_EMOJI_EDGE });
          const timestamps = unique.frames.length > 1 ? unique.frameTimestamps : undefined;
          const durationSec = timestamps && timestamps.length > 1
            ? Number(timestamps.at(-1)!.toFixed(1))
            : undefined;
          deps.persistCustomEmoji({
            customEmojiId: item.id,
            status: 'ready',
            thumbnailWebp: strip.thumbnailWebp,
            width: strip.width,
            height: strip.height,
            ...(item.pack ? { pack: item.pack } : {}),
            ...(item.packId ? { packId: item.packId } : {}),
            ...(durationSec !== undefined && durationSec > 0 ? { durationSec } : {}),
            ...(timestamps && timestamps.length > 1 ? { frameTimestamps: timestamps } : {}),
          });
        }
      } catch (error) {
        if (signal?.aborted) throw signal.reason;
        const classified = classifyMediaError(error);
        if (isNonRetriableEnrichmentError(classified)) {
          const msg = formatMediaError(classified);
          log.withError(classified).withFields({ chatId, customEmojiId: item.id }).warn('Custom emoji thumbnailing failed permanently');
          deps.persistCustomEmoji({
            customEmojiId: item.id,
            status: 'error',
            ...(item.pack ? { pack: item.pack } : {}),
            ...(item.packId ? { packId: item.packId } : {}),
            error: msg,
          });
          return;
        }
        throw classified;
      }
    }));
  };

  const enrichInboundMedia: MediaDescriber['enrichInboundMedia'] = async ({
    chatId,
    attachments,
    customEmojis,
    downloadMedia,
    signal,
  }) => {
    signal?.throwIfAborted();
    const policy = compiled.get(chatId);
    const enrichments: InboundAttachmentEnrichment[] = attachments.map(() => ({}));
    if (!policy) return enrichments;

    const tasks: Promise<void>[] = [];

    for (let index = 0; index < attachments.length; index++) {
      const att = attachments[index]!;
      if (att.thumbnailWebp) continue;

      if (canGenerateThumbnail(att)) {
        tasks.push((async () => {
          signal?.throwIfAborted();
          try {
            const buffer = await raceWithAbort(downloadMedia(signal), signal);
            signal?.throwIfAborted();
            if (!buffer)
              throw new NonRetriableEnrichmentError('media unavailable or deleted');
            const { thumbnailWebp } = await generateThumbnail(buffer);
            signal?.throwIfAborted();
            enrichments[index]!.thumbnailWebp = thumbnailWebp;
          } catch (error) {
            if (signal?.aborted) throw signal.reason;
            const classified = classifyMediaError(error);
            if (isNonRetriableEnrichmentError(classified)) {
              const msg = formatMediaError(classified);
              log.withError(classified).withFields({ chatId, attachmentIndex: index, attachmentType: att.type }).warn('Static thumbnail generation failed');
              enrichments[index]!.mediaError = msg;
              return;
            }
            throw classified;
          }
        })());
      } else if (canExtractFrames(att)) {
        tasks.push((async () => {
          signal?.throwIfAborted();
          try {
            const buffer = await raceWithAbort(downloadMedia(signal), signal);
            signal?.throwIfAborted();
            if (!buffer)
              throw new NonRetriableEnrichmentError('animation media unavailable or deleted');
            const extracted = await extractFrames(buffer, att, policy.maxAnimationFrames, signal);
            signal?.throwIfAborted();
            const unique = deduplicateFramesWithTimestamps(extracted.frames, extracted.frameTimestamps);
            const strip = await stitchFrameStrip(unique.frames, { frameMaxEdge: MEDIA_STRIP_FRAME_EDGE });
            signal?.throwIfAborted();
            enrichments[index]!.thumbnailWebp = strip.thumbnailWebp;
            if (unique.frames.length > 1 && unique.frameTimestamps && unique.frameTimestamps.length > 1)
              enrichments[index]!.frameTimestamps = unique.frameTimestamps;
          } catch (error) {
            if (signal?.aborted) throw signal.reason;
            const classified = classifyMediaError(error);
            if (isNonRetriableEnrichmentError(classified)) {
              const msg = formatMediaError(classified);
              log.withError(classified).withFields({ chatId, attachmentIndex: index, attachmentType: att.type }).warn('Animation strip generation failed');
              enrichments[index]!.mediaError = msg;
              return;
            }
            throw classified;
          }
        })());
      }
    }

    if (customEmojis.length > 0)
      tasks.push(enrichCustomEmojis(chatId, customEmojis, policy.maxAnimationFrames, signal));

    await Promise.all(tasks);
    return enrichments;
  };

  const describeImage: MediaDescriber['describeImage'] = async ({
    chatId,
    buffer,
    detail,
    meta,
    signal,
  }) => {
    const cfg = compiled.get(chatId)?.imageToText;
    if (!cfg)
      throw new Error(`Chat ${chatId}: imageToText is not configured`);

    const cacheKey = computeDescriptionCacheKey(buffer, detail, meta);
    const cachedRejection = rejectedCache.get(cacheKey);
    if (cachedRejection !== undefined)
      return `[image description unavailable: ${cachedRejection}]`;

    const isStrip = Boolean(meta && 'strip' in meta && meta.strip && meta.strip.timestampsSec.length > 1);
    const maxEdge = meta?.kind === 'sticker_pack'
      ? MAX_STICKER_PACK_SHEET_HEIGHT
      : isStrip
        ? (detail === 'high' ? STRIP_TO_TEXT_HIGH_EDGE : STRIP_TO_TEXT_LOW_EDGE)
        : (detail === 'high' ? IMAGE_TO_TEXT_HIGH_EDGE : IMAGE_TO_TEXT_LOW_EDGE);
    const system = await renderImageToTextSystemPrompt({ model: cfg.model.model, detail, meta });

    try {
      const record = await describeWithCache(cacheKey, cfg.limit, cfg.model, system, buffer, detail, maxEdge, signal);
      return record.altText;
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      const classified = classifyMediaError(error);
      if (isPermanentImageRejection(classified)) {
        const reason = formatMediaError(classified);
        log.withError(classified).withFields({ chatId, hash: cacheKey.slice(0, 12) }).warn('image-to-text permanently rejected');
        rememberRejected(cacheKey, reason);
        return `[image description unavailable: ${reason}]`;
      }
      throw classified;
    }
  };

  return {
    enrichInboundMedia,
    describeImage,
  };
};
