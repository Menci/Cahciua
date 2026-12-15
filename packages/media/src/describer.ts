import { createHash } from 'node:crypto';

import {
  emojiCacheKey,
  imageCacheKey,
  isNonRetriableEnrichmentError,
  mergeCustomEmoji,
  NonRetriableEnrichmentError,
} from '@cahciua/contracts';
import type {
  ChatCustomEmoji,
  CustomEmojiMedia,
  InboundAttachmentEnrichment,
  MediaDescriber,
  MediaDescription,
} from '@cahciua/contracts';
import { callLlm, LlmHttpError } from '@cahciua/llm';
import type { LlmEndpoint } from '@cahciua/llm';
import type { Logger } from '@guiiai/logg';
import pLimit from 'p-limit';
import type { LimitFunction } from 'p-limit';
import sharp from 'sharp';

import { canExtractFrames, deduplicateFrames, extractFrames } from './frame-extractor';
import {
  renderAnimationToTextSystemPrompt,
  renderImageToTextSystemPrompt,
} from './prompts';
import { canGenerateThumbnail, generateThumbnail, isFatalImageDecodeError } from './thumbnail';

const MEDIA_MAX_EDGE = 512;
const HIGH_DETAIL_MAX_EDGE = 1024;
const EMPTY_ALT_TEXT_MAX_ATTEMPTS = 2;
const MAX_REJECTED_IMAGE_CACHE = 512;
const IMAGE_DESCRIPTION_UNAVAILABLE = '(image description unavailable)';
const PAYLOAD_REJECT_STATUSES = new Set([400, 413, 415, 422]);

const isPermanent4xxStatus = (status: number): boolean =>
  status >= 400 && status < 500 && status !== 408 && status !== 429;

const isPermanentImageRejection = (error: unknown): boolean =>
  isNonRetriableEnrichmentError(error)
  || (error instanceof LlmHttpError && PAYLOAD_REJECT_STATUSES.has(error.status));

const classifyMediaError = (error: unknown): unknown => {
  if (isNonRetriableEnrichmentError(error)) return error;
  if (error instanceof LlmHttpError && isPermanent4xxStatus(error.status))
    return new NonRetriableEnrichmentError(error.message, { cause: error });
  return error;
};

export interface ChatMediaPolicy {
  image?: { model: LlmEndpoint; maxConcurrency: number };
  animation?: { model: LlmEndpoint; maxConcurrency: number; maxFrames: number };
}

export interface MediaDescriberDeps {
  policies: ReadonlyMap<string, ChatMediaPolicy>;
  logger: Logger;
  lookupDescription: (hash: string) => MediaDescription | null;
  persistDescription: (record: MediaDescription) => void;
  getCustomEmojiInfo: (ids: string[], signal?: AbortSignal) => Promise<CustomEmojiMedia[]>;
}

const hashBuffer = (buffer: Buffer): string =>
  createHash('sha256').update(buffer).digest('hex');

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

const toPng = async (buffer: Buffer, maxEdge = MEDIA_MAX_EDGE): Promise<Buffer> => {
  try {
    return await sharp(buffer)
      .resize(maxEdge, maxEdge, { fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .png()
      .toBuffer();
  } catch (error) {
    if (isFatalImageDecodeError(error)) throw error;
    throw new NonRetriableEnrichmentError('Failed to decode image for vision input', { cause: error });
  }
};

const formatTimestamps = (times?: number[]): string | undefined =>
  times ? times.map(t => `${t.toFixed(1)}s`).join(', ') : undefined;

interface CompiledPolicy {
  image?: { model: LlmEndpoint; limit: LimitFunction };
  animation?: { model: LlmEndpoint; maxFrames: number; limit: LimitFunction };
}

interface InflightDescription {
  readonly promise: Promise<MediaDescription>;
  readonly controller: AbortController;
  waiters: number;
}

/**
 * Cross-chat media service sharing cached descriptions (by content hash or
 * emoji ID) and in-flight deduplication while applying per-chat model,
 * concurrency, and frame policies. Static images generate WebP thumbnails at
 * ingress and are described on demand via `describeImage`.
 */
export const createMediaDescriber = (deps: MediaDescriberDeps): MediaDescriber => {
  const log = deps.logger.withContext('media');
  const inflight = new Map<string, InflightDescription>();
  const compiled = new Map<string, CompiledPolicy>();
  // In-memory LRU keyed by `${model}:${cacheKey}` so a safety-filtered or corrupt
  // image degrades deterministically without bricking the chat or poisoning SQLite.
  const rejectedImages = new Set<string>();

  const hasRejectedImage = (key: string): boolean => {
    if (!rejectedImages.has(key)) return false;
    rejectedImages.delete(key);
    rejectedImages.add(key);
    return true;
  };

  const rememberRejectedImage = (key: string): void => {
    rejectedImages.delete(key);
    rejectedImages.add(key);
    if (rejectedImages.size > MAX_REJECTED_IMAGE_CACHE) {
      const oldest = rejectedImages.values().next().value;
      if (oldest !== undefined) rejectedImages.delete(oldest);
    }
  };

  for (const [chatId, policy] of deps.policies) {
    compiled.set(chatId, {
      ...(policy.image ? { image: { model: policy.image.model, limit: pLimit(policy.image.maxConcurrency) } } : {}),
      ...(policy.animation ? { animation: { model: policy.animation.model, maxFrames: policy.animation.maxFrames, limit: pLimit(policy.animation.maxConcurrency) } } : {}),
    });
  }

  /**
   * Ref-counts live callers sharing an in-flight description: an individual
   * abort detaches immediately without poisoning co-waiters, and the shared
   * controller/cache slot is aborted and evicted only when the last waiter leaves.
   */
  const describeWithCache = (
    hash: string,
    limit: LimitFunction,
    model: LlmEndpoint,
    label: string,
    userText: string,
    prepare: (signal: AbortSignal) => Promise<{ system: string; images: Buffer[]; stickerSetName?: string }>,
    signal?: AbortSignal,
  ): Promise<MediaDescription> => {
    if (signal?.aborted) return Promise.reject(signal.reason);

    const cached = deps.lookupDescription(hash);
    if (cached) return Promise.resolve(cached);

    let entry = inflight.get(hash);
    if (!entry) {
      const controller = new AbortController();
      const taskSignal = controller.signal;
      const promise = limit(async (): Promise<MediaDescription> => {
        taskSignal.throwIfAborted();
        const recheck = deps.lookupDescription(hash);
        if (recheck) return recheck;
        const { system, images, stickerSetName } = await prepare(taskSignal);
        taskSignal.throwIfAborted();
        let altText = '';
        for (let attempt = 1; attempt <= EMPTY_ALT_TEXT_MAX_ATTEMPTS; attempt++) {
          const result = await callLlm({
            endpoint: model,
            system,
            userParts: [
              { kind: 'text', text: userText },
              ...images.map(data => ({ kind: 'image' as const, data, mimeType: 'image/png' })),
            ],
            signal: taskSignal,
            log,
            label,
          });
          taskSignal.throwIfAborted();
          altText = result.text.trim();
          if (altText) break;
          if (attempt < EMPTY_ALT_TEXT_MAX_ATTEMPTS)
            log.withFields({ label, hash, attempt }).warn('Media description model returned empty alt text; retrying');
        }
        if (!altText)
          throw new NonRetriableEnrichmentError(`${label} model returned empty alt text`);
        const record: MediaDescription = {
          hash,
          altText,
          ...(stickerSetName ? { stickerSetName } : {}),
        };
        deps.persistDescription(record);
        return record;
      });
      // Silence rejection if the shared task settles after its final waiter detached on abort.
      void promise.catch(() => undefined);

      const created: InflightDescription = { promise, controller, waiters: 0 };
      inflight.set(hash, created);
      const cleanup = (): void => {
        if (inflight.get(hash) === created) inflight.delete(hash);
      };
      void promise.then(cleanup, cleanup);
      entry = created;
    }

    const shared = entry;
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

  const runDegradable = async <T>(
    signal: AbortSignal | undefined,
    fields: Record<string, unknown>,
    warnMessage: string,
    fn: () => Promise<T>,
  ): Promise<T | undefined> => {
    try {
      return await fn();
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      const classified = classifyMediaError(error);
      if (isNonRetriableEnrichmentError(classified)) {
        log.withError(classified).withFields(fields).warn(warnMessage);
        return undefined;
      }
      throw classified;
    }
  };

  const enrichCustomEmojis = async (
    chatId: string,
    items: readonly ChatCustomEmoji[],
    cfg: NonNullable<CompiledPolicy['animation']>,
    signal?: AbortSignal,
  ): Promise<void> => {
    signal?.throwIfAborted();
    const uncachedById = new Map<string, ChatCustomEmoji>();
    for (const item of items) {
      if (deps.lookupDescription(emojiCacheKey(item.id))) continue;
      const existing = uncachedById.get(item.id);
      uncachedById.set(item.id, existing ? mergeCustomEmoji(existing, item) : item);
    }
    const uncached = [...uncachedById.values()];
    if (uncached.length === 0) return;

    const ids = uncached.map(it => it.id);
    log.withFields({ count: ids.length }).log('Resolving custom emoji stickers');
    const infoList = await runDegradable(
      signal,
      { chatId, customEmojiIds: ids },
      'Skipping custom emoji lookup after non-retriable failure',
      () => raceWithAbort(deps.getCustomEmojiInfo(ids, signal), signal),
    );
    if (!infoList) return;
    const infoMap = new Map(infoList.map(info => [info.customEmojiId, info]));
    signal?.throwIfAborted();

    await Promise.all(uncached.map(async item => {
      signal?.throwIfAborted();
      await runDegradable(
        signal,
        { chatId, customEmojiId: item.id },
        'Skipping custom emoji enrichment after non-retriable failure',
        async () => {
          const info = infoMap.get(item.id);
          if (!info)
            throw new NonRetriableEnrichmentError(`Sticker not found for custom emoji ${item.id}`);
          await describeWithCache(
            emojiCacheKey(item.id),
            cfg.limit,
            cfg.model,
            'animation-to-text',
            'Describe this custom emoji.',
            async taskSignal => {
              taskSignal.throwIfAborted();
              const buffer = await raceWithAbort(info.download(taskSignal), taskSignal);
              taskSignal.throwIfAborted();
              let isAnimated = info.format !== 'static';
              let images: Buffer[];
              let frameCount: number | undefined;
              let frameTimestamps: string | undefined;
              if (isAnimated) {
                const extracted = await extractFrames(buffer, {
                  type: 'sticker',
                  isAnimatedSticker: info.format === 'animated',
                  isVideoSticker: info.format === 'video',
                }, cfg.maxFrames, taskSignal);
                taskSignal.throwIfAborted();
                const unique = deduplicateFrames(extracted.frames);
                if (unique.length === 1) isAnimated = false;
                images = unique;
                frameCount = unique.length;
                frameTimestamps = formatTimestamps(extracted.frameTimestamps);
              } else {
                images = [await toPng(buffer)];
                taskSignal.throwIfAborted();
              }
              const system = await renderAnimationToTextSystemPrompt({
                kind: 'custom_emoji',
                fallbackEmoji: item.fallback,
                stickerSetName: item.pack,
                isAnimated,
                frameCount,
                frameTimestamps,
              });
              taskSignal.throwIfAborted();
              return { system, images, stickerSetName: item.pack };
            },
            signal,
          );
        },
      );
    }));
  };

  const enrichInboundMedia: MediaDescriber['enrichInboundMedia'] = async ({
    chatId,
    attachments,
    customEmojis,
    caption,
    downloadMedia,
    signal,
  }) => {
    signal?.throwIfAborted();
    const policy = compiled.get(chatId);
    const enrichments: InboundAttachmentEnrichment[] = attachments.map(() => ({}));
    if (!policy) return enrichments;

    const tasks: Promise<void>[] = [];

    if (attachments.length > 0) {
      tasks.push(...attachments.map(async (att, index) => {
        if (att.thumbnailWebp || !canGenerateThumbnail(att)) return;
        signal?.throwIfAborted();
        await runDegradable(
          signal,
          { chatId, attachmentIndex: index, attachmentType: att.type },
          'Skipping thumbnail enrichment after non-retriable failure',
          async () => {
            const buffer = await raceWithAbort(downloadMedia(signal), signal);
            signal?.throwIfAborted();
            if (buffer) {
              const { thumbnailWebp } = await generateThumbnail(buffer);
              signal?.throwIfAborted();
              enrichments[index]!.thumbnailWebp = thumbnailWebp;
            }
          },
        );
      }));
      if (policy.animation) {
        signal?.throwIfAborted();
        const cfg = policy.animation;
        tasks.push(...attachments.map(async (att, index) => {
          if (!canExtractFrames(att)) return;
          signal?.throwIfAborted();
          await runDegradable(
            signal,
            { chatId, attachmentIndex: index, attachmentType: att.type },
            'Skipping animation enrichment after non-retriable failure',
            async () => {
              const buffer = await raceWithAbort(downloadMedia(signal), signal);
              signal?.throwIfAborted();
              if (!buffer) throw new NonRetriableEnrichmentError('Animation media unavailable or deleted');
              const cacheKey = hashBuffer(buffer);
              await describeWithCache(
                cacheKey,
                cfg.limit,
                cfg.model,
                'animation-to-text',
                'Describe this animation.',
                async taskSignal => {
                  const { frames, frameTimestamps } = await extractFrames(buffer, att, cfg.maxFrames, taskSignal);
                  taskSignal.throwIfAborted();
                  const isSticker = att.type === 'sticker';
                  const unique = isSticker ? deduplicateFrames(frames) : frames;
                  const formattedTimestamps = formatTimestamps(frameTimestamps);
                  const system = isSticker
                    ? await renderAnimationToTextSystemPrompt({
                      kind: 'sticker',
                      caption,
                      emoji: att.emoji,
                      stickerSetName: att.stickerSetName,
                      duration: att.duration,
                      frameCount: unique.length,
                      frameTimestamps: formattedTimestamps,
                    })
                    : await renderAnimationToTextSystemPrompt({
                      kind: 'animation',
                      caption,
                      duration: att.duration,
                      frameCount: unique.length,
                      frameTimestamps: formattedTimestamps,
                    });
                  taskSignal.throwIfAborted();
                  return { system, images: unique, stickerSetName: att.stickerSetName };
                },
                signal,
              );
              enrichments[index]!.animationHash = cacheKey;
            },
          );
        }));
      }
    }

    if (policy.animation && customEmojis.length > 0)
      tasks.push(enrichCustomEmojis(chatId, customEmojis, policy.animation, signal));

    await Promise.all(tasks);
    return enrichments;
  };

  const describeImage: MediaDescriber['describeImage'] = async ({
    chatId,
    buffer,
    caption,
    detail,
    signal,
  }) => {
    signal?.throwIfAborted();
    const cfg = compiled.get(chatId)?.image;
    if (!cfg) throw new Error(`Chat ${chatId}: imageToText is not configured`);
    const baseKey = imageCacheKey(buffer);
    const cacheKey = detail === 'high' ? `${baseKey}:high` : baseKey;
    const rejectionKey = `${cfg.model.model}:${cacheKey}`;
    if (hasRejectedImage(rejectionKey)) return IMAGE_DESCRIPTION_UNAVAILABLE;
    const maxEdge = detail === 'high' ? HIGH_DETAIL_MAX_EDGE : MEDIA_MAX_EDGE;
    try {
      const desc = await describeWithCache(
        cacheKey,
        cfg.limit,
        cfg.model,
        'image-to-text',
        'Describe this image.',
        async taskSignal => {
          taskSignal.throwIfAborted();
          const system = await renderImageToTextSystemPrompt({ caption, detail });
          taskSignal.throwIfAborted();
          const image = await toPng(buffer, maxEdge);
          taskSignal.throwIfAborted();
          return { system, images: [image] };
        },
        signal,
      );
      return desc.altText;
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (isPermanentImageRejection(error)) {
        rememberRejectedImage(rejectionKey);
        log.withError(error).withFields({ chatId, cacheKey, model: cfg.model.model })
          .warn('Image description rejected permanently; using fallback placeholder');
        return IMAGE_DESCRIPTION_UNAVAILABLE;
      }
      throw error;
    }
  };

  return { enrichInboundMedia, describeImage };
};
