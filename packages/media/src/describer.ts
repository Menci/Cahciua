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
  getCustomEmojiInfo: (ids: string[]) => Promise<CustomEmojiMedia[]>;
}

const hashBuffer = (buffer: Buffer): string =>
  createHash('sha256').update(buffer).digest('hex');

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

/**
 * Cross-chat media-to-text service sharing cached descriptions (by content hash
 * or emoji ID) and in-flight deduplication while applying per-chat model,
 * concurrency, and frame policies.
 */
export const createMediaDescriber = (deps: MediaDescriberDeps): MediaDescriber => {
  const log = deps.logger.withContext('media');
  const inflight = new Map<string, Promise<MediaDescription>>();
  const compiled = new Map<string, CompiledPolicy>();

  for (const [chatId, policy] of deps.policies) {
    compiled.set(chatId, {
      ...(policy.image ? { image: { model: policy.image.model, limit: pLimit(policy.image.maxConcurrency) } } : {}),
      ...(policy.animation ? { animation: { model: policy.animation.model, maxFrames: policy.animation.maxFrames, limit: pLimit(policy.animation.maxConcurrency) } } : {}),
      ...(policy.customEmoji ? { customEmoji: { model: policy.customEmoji.model, maxFrames: policy.customEmoji.maxFrames, limit: pLimit(policy.customEmoji.maxConcurrency) } } : {}),
    });
  }

  const describeWithCache = (
    hash: string,
    limit: LimitFunction,
    model: LlmEndpoint,
    label: string,
    userText: string,
    prepare: () => Promise<{ system: string; images: Buffer[]; stickerSetName?: string }>,
  ): Promise<MediaDescription> => {
    const running = inflight.get(hash);
    if (running) return running;

    const task = (async (): Promise<MediaDescription> => {
      const cached = deps.lookupDescription(hash);
      if (cached) return cached;

      return await limit(async () => {
        const recheck = deps.lookupDescription(hash);
        if (recheck) return recheck;
        const { system, images, stickerSetName } = await prepare();
        const text = await callDescriptionLlm({ model, system, userText, images, log, label });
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
    })();

    inflight.set(hash, task);
    void task.then(() => inflight.delete(hash), () => inflight.delete(hash));
    return task;
  };

  const enrichCustomEmojis = async (
    items: readonly CustomEmojiItem[],
    cfg: NonNullable<CompiledPolicy['customEmoji']>,
  ): Promise<void> => {
    const uncached = items.filter(it => !deps.lookupDescription(emojiCacheKey(it.customEmojiId)));
    if (uncached.length === 0) return;

    const ids = [...new Set(uncached.map(it => it.customEmojiId))];
    log.withFields({ count: ids.length }).log('Resolving custom emoji stickers');
    const infoMap = new Map((await deps.getCustomEmojiInfo(ids)).map(info => [info.customEmojiId, info]));

    await Promise.all(uncached.map(async item => {
      const info = infoMap.get(item.customEmojiId);
      if (!info) throw new Error(`Sticker not found for custom emoji ${item.customEmojiId}`);
      await describeWithCache(
        emojiCacheKey(item.customEmojiId),
        cfg.limit,
        cfg.model,
        'custom-emoji-to-text',
        'Describe this custom emoji.',
        async () => {
          const buffer = await info.download();
          let isAnimated = info.format !== 'static';
          let images: Buffer[];
          let frameCount: number | undefined;
          let frameTimestamps: string | undefined;
          if (isAnimated) {
            const extracted = await extractFrames(buffer, {
              type: 'sticker',
              isAnimatedSticker: info.format === 'animated',
              isVideoSticker: info.format === 'video',
            }, cfg.maxFrames);
            const unique = deduplicateFrames(extracted.frames);
            if (unique.length === 1) isAnimated = false;
            images = unique;
            frameCount = unique.length;
            frameTimestamps = formatTimestamps(extracted.frameTimestamps);
          } else {
            images = [await toPng(buffer)];
          }
          const system = await renderCustomEmojiToTextSystemPrompt({
            fallbackEmoji: item.fallbackEmoji,
            stickerSetName: item.stickerSetName,
            isAnimated,
            frameCount,
            frameTimestamps,
          });
          return { system, images, stickerSetName: item.stickerSetName };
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
  }) => {
    const policy = compiled.get(chatId);
    const enrichments: InboundAttachmentEnrichment[] = attachments.map(() => ({}));
    if (!policy) return enrichments;

    if (attachments.length > 0) {
      const pendingImages = new Map<number, { original: Buffer; thumbBase64: string }>();

      await Promise.all(attachments.map(async (att, index) => {
        if (att.thumbnailWebp || !canGenerateThumbnail(att)) return;
        try {
          const buffer = await downloadMedia();
          if (buffer) {
            pendingImages.set(index, { original: buffer, thumbBase64: await generateThumbnail(buffer) });
          }
        } catch (error) {
          if (policy.image) throw error;
          log.withError(error).warn('Failed to generate thumbnail');
        }
      }));

      if (policy.image) {
        const cfg = policy.image;
        await Promise.all([...pendingImages.values()].map(async ({ original, thumbBase64 }) => {
          await describeWithCache(
            imageCacheKey(thumbBase64),
            cfg.limit,
            cfg.model,
            'image-to-text',
            'Describe this image.',
            async () => ({
              system: await renderImageToTextSystemPrompt({ caption }),
              images: [await toPng(original)],
            }),
          );
        }));
      }

      for (const [index, { thumbBase64 }] of pendingImages)
        enrichments[index]!.thumbnailWebp = thumbBase64;

      if (policy.animation) {
        const cfg = policy.animation;
        await Promise.all(attachments.map(async (att, index) => {
          if (!canExtractFrames(att)) return;
          const buffer = await downloadMedia();
          if (!buffer) throw new Error('Failed to download animation for blocking transform');
          const cacheKey = hashBuffer(buffer);
          await describeWithCache(
            cacheKey,
            cfg.limit,
            cfg.model,
            'animation-to-text',
            'Describe this animation.',
            async () => {
              const { frames, frameTimestamps } = await extractFrames(buffer, att, cfg.maxFrames);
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
              return { system, images: unique, stickerSetName: att.stickerSetName };
            },
          );
          enrichments[index]!.animationHash = cacheKey;
        }));
      }
    }

    if (policy.customEmoji && customEmojis.length > 0)
      await enrichCustomEmojis(customEmojis, policy.customEmoji);

    return enrichments;
  };

  const enrichImageBuffer: MediaDescriber['enrichImageBuffer'] = async ({
    chatId,
    buffer,
    caption,
  }) => {
    const meta = await sharp(buffer).metadata();
    if (meta.width == null || meta.height == null)
      throw new Error('Image buffer has no raster dimensions');
    const thumbnailWebp = await generateThumbnail(buffer);
    const cfg = compiled.get(chatId)?.image;
    if (cfg) {
      await describeWithCache(
        imageCacheKey(thumbnailWebp),
        cfg.limit,
        cfg.model,
        'image-to-text',
        'Describe this image.',
        async () => ({
          system: await renderImageToTextSystemPrompt({ caption: caption ?? '' }),
          images: [await toPng(buffer)],
        }),
      );
    }
    return { thumbnailWebp, width: meta.width, height: meta.height };
  };

  return { enrichInboundMedia, enrichImageBuffer };
};
