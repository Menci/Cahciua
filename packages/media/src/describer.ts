import { createHash } from 'node:crypto';

import { emojiCacheKey, imageCacheKey } from '@cahciua/contracts';
import type {
  CustomEmojiItem,
  CustomEmojiMedia,
  InboundAttachmentEnrichment,
  MediaDescriber,
  MediaDescription,
} from '@cahciua/contracts';
import type { LlmEndpoint } from '@cahciua/llm';
import type { Logger } from '@guiiai/logg';
import pLimit from 'p-limit';
import type { LimitFunction } from 'p-limit';
import sharp from 'sharp';

import { canExtractFrames, deduplicateFrames, extractFrames } from './frame-extractor';
import { callDescriptionLlm } from './llm-description';
import {
  renderAnimationToTextSystemPrompt,
  renderCustomEmojiToTextSystemPrompt,
  renderImageToTextSystemPrompt,
  renderStickerToTextSystemPrompt,
} from './prompts';
import { canGenerateThumbnail, generateThumbnail } from './thumbnail';

const MEDIA_MAX_EDGE = 512;

export interface ChatMediaPolicy {
  image?: { model: LlmEndpoint; maxConcurrency: number };
  animation?: { model: LlmEndpoint; maxConcurrency: number; maxFrames: number };
  customEmoji?: { model: LlmEndpoint; maxConcurrency: number; maxFrames: number };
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

const toPng = async (buffer: Buffer): Promise<Buffer> =>
  await sharp(buffer)
    .resize(MEDIA_MAX_EDGE, MEDIA_MAX_EDGE, { fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#ffffff' })
    .png()
    .toBuffer();

const formatTimestamps = (times?: number[]): string | undefined =>
  times ? times.map(t => `${t.toFixed(1)}s`).join(', ') : undefined;

interface CompiledPolicy {
  image?: { model: LlmEndpoint; limit: LimitFunction };
  animation?: { model: LlmEndpoint; maxFrames: number; limit: LimitFunction };
  customEmoji?: { model: LlmEndpoint; maxFrames: number; limit: LimitFunction };
}

interface InflightDescription {
  readonly promise: Promise<MediaDescription>;
  readonly controller: AbortController;
  waiters: number;
}

/**
 * Cross-chat media-to-text service sharing cached descriptions (by content hash
 * or emoji ID) and in-flight deduplication while applying per-chat model,
 * concurrency, and frame policies.
 */
export const createMediaDescriber = (deps: MediaDescriberDeps): MediaDescriber => {
  const log = deps.logger.withContext('media');
  const inflight = new Map<string, InflightDescription>();
  const compiled = new Map<string, CompiledPolicy>();

  for (const [chatId, policy] of deps.policies) {
    compiled.set(chatId, {
      ...(policy.image ? { image: { model: policy.image.model, limit: pLimit(policy.image.maxConcurrency) } } : {}),
      ...(policy.animation ? { animation: { model: policy.animation.model, maxFrames: policy.animation.maxFrames, limit: pLimit(policy.animation.maxConcurrency) } } : {}),
      ...(policy.customEmoji ? { customEmoji: { model: policy.customEmoji.model, maxFrames: policy.customEmoji.maxFrames, limit: pLimit(policy.customEmoji.maxConcurrency) } } : {}),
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
        const text = await callDescriptionLlm({
          model,
          system,
          userText,
          images,
          log,
          label,
          signal: taskSignal,
        });
        taskSignal.throwIfAborted();
        const altText = text.trim();
        if (!altText) throw new Error(`${label} model returned empty alt text`);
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

  const describeImageForChat = async (
    chatId: string,
    thumbnailWebp: string,
    getBuffer: () => Buffer,
    caption: string,
    signal?: AbortSignal,
  ): Promise<void> => {
    signal?.throwIfAborted();
    const cfg = compiled.get(chatId)?.image;
    if (!cfg) return;
    await describeWithCache(
      imageCacheKey(thumbnailWebp),
      cfg.limit,
      cfg.model,
      'image-to-text',
      'Describe this image.',
      async taskSignal => {
        taskSignal.throwIfAborted();
        const system = await renderImageToTextSystemPrompt({ caption });
        taskSignal.throwIfAborted();
        const image = await toPng(getBuffer());
        taskSignal.throwIfAborted();
        return { system, images: [image] };
      },
      signal,
    );
  };

  const enrichCustomEmojis = async (
    items: readonly CustomEmojiItem[],
    cfg: NonNullable<CompiledPolicy['customEmoji']>,
    signal?: AbortSignal,
  ): Promise<void> => {
    signal?.throwIfAborted();
    const uncached = items.filter(it => !deps.lookupDescription(emojiCacheKey(it.customEmojiId)));
    if (uncached.length === 0) return;

    const ids = [...new Set(uncached.map(it => it.customEmojiId))];
    log.withFields({ count: ids.length }).log('Resolving custom emoji stickers');
    const infoMap = new Map(
      (await raceWithAbort(deps.getCustomEmojiInfo(ids, signal), signal))
        .map(info => [info.customEmojiId, info]),
    );
    signal?.throwIfAborted();

    await Promise.all(uncached.map(async item => {
      signal?.throwIfAborted();
      const info = infoMap.get(item.customEmojiId);
      if (!info) throw new Error(`Sticker not found for custom emoji ${item.customEmojiId}`);
      await describeWithCache(
        emojiCacheKey(item.customEmojiId),
        cfg.limit,
        cfg.model,
        'custom-emoji-to-text',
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
          const system = await renderCustomEmojiToTextSystemPrompt({
            fallbackEmoji: item.fallbackEmoji,
            stickerSetName: item.stickerSetName,
            isAnimated,
            frameCount,
            frameTimestamps,
          });
          taskSignal.throwIfAborted();
          return { system, images, stickerSetName: item.stickerSetName };
        },
        signal,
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

    if (attachments.length > 0) {
      const pendingImages = new Map<number, { original: Buffer; thumbBase64: string }>();

      await Promise.all(attachments.map(async (att, index) => {
        if (att.thumbnailWebp || !canGenerateThumbnail(att)) return;
        signal?.throwIfAborted();
        try {
          const buffer = await raceWithAbort(downloadMedia(signal), signal);
          signal?.throwIfAborted();
          if (buffer) {
            const { thumbnailWebp } = await generateThumbnail(buffer);
            signal?.throwIfAborted();
            pendingImages.set(index, { original: buffer, thumbBase64: thumbnailWebp });
          }
        } catch (error) {
          if (signal?.aborted || policy.image) throw error;
          log.withError(error).warn('Failed to generate thumbnail');
        }
      }));

      if (policy.image) {
        signal?.throwIfAborted();
        await Promise.all([...pendingImages.values()].map(async ({ original, thumbBase64 }) => {
          await describeImageForChat(chatId, thumbBase64, () => original, caption, signal);
        }));
      }

      for (const [index, { thumbBase64 }] of pendingImages)
        enrichments[index]!.thumbnailWebp = thumbBase64;

      if (policy.animation) {
        signal?.throwIfAborted();
        const cfg = policy.animation;
        await Promise.all(attachments.map(async (att, index) => {
          if (!canExtractFrames(att)) return;
          signal?.throwIfAborted();
          const buffer = await raceWithAbort(downloadMedia(signal), signal);
          signal?.throwIfAborted();
          if (!buffer) throw new Error('Failed to download animation for blocking transform');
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
                ? await renderStickerToTextSystemPrompt({
                  caption,
                  isStatic: unique.length <= 1,
                  emoji: att.emoji,
                  stickerSetName: att.stickerSetName,
                  duration: att.duration,
                  frameCount: unique.length,
                  frameTimestamps: formattedTimestamps,
                })
                : await renderAnimationToTextSystemPrompt({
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
        }));
      }
    }

    if (policy.customEmoji && customEmojis.length > 0)
      await enrichCustomEmojis(customEmojis, policy.customEmoji, signal);

    return enrichments;
  };

  const enrichImageBuffer: MediaDescriber['enrichImageBuffer'] = async ({
    chatId,
    buffer,
    caption = '',
    signal,
  }) => {
    signal?.throwIfAborted();
    const { thumbnailWebp, width, height } = await generateThumbnail(buffer);
    signal?.throwIfAborted();
    await describeImageForChat(chatId, thumbnailWebp, () => buffer, caption, signal);
    return { thumbnailWebp, width, height };
  };

  const ensureImageDescription: MediaDescriber['ensureImageDescription'] = async ({
    chatId,
    thumbnailWebp,
    caption = '',
    signal,
  }) => {
    await describeImageForChat(chatId, thumbnailWebp, () => Buffer.from(thumbnailWebp, 'base64'), caption, signal);
  };

  return { enrichInboundMedia, enrichImageBuffer, ensureImageDescription };
};
