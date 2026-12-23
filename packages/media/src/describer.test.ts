import { gzipSync } from 'node:zlib';

import { imageCacheKey, NonRetriableEnrichmentError, ProviderError } from '@cahciua/contracts';
import type { CustomEmojiAsset, MediaDescription } from '@cahciua/contracts';
import { createLogg } from '@guiiai/logg';
import sharp from 'sharp';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { computeDescriptionCacheKey, createMediaDescriber } from './describer';
import { stitchFrameStrip } from './thumbnail';
import type { VisionModelCaller } from './vision';

const callVisionMock = vi.fn();
const logger = createLogg('media-test');

const visionCaller: VisionModelCaller = {
  model: 'vision-1',
  call: params => callVisionMock(params) as Promise<string>,
};

const makeSolidPng = (r: number, g: number, b: number, size = 64): Promise<Buffer> =>
  sharp({ create: { width: size, height: size, channels: 4, background: { r, g, b, alpha: 1 } } })
    .png()
    .toBuffer();

const makeTgs = (frameCount: number): Buffer => {
  const half = Math.max(1, Math.floor(frameCount / 2));
  const lottie = {
    v: '5.5.2',
    fr: 10,
    ip: 0,
    op: frameCount,
    w: 64,
    h: 64,
    layers: [
      {
        ty: 1,
        sc: '#ff0000',
        sw: 64,
        sh: 64,
        ip: 0,
        op: half,
        st: 0,
        ks: {
          o: { a: 0, k: 100 },
          p: { a: 0, k: [32, 32, 0] },
          a: { a: 0, k: [32, 32, 0] },
          s: { a: 0, k: [100, 100, 100] },
          r: { a: 0, k: 0 },
        },
      },
      {
        ty: 1,
        sc: '#0000ff',
        sw: 64,
        sh: 64,
        ip: half,
        op: frameCount,
        st: 0,
        ks: {
          o: { a: 0, k: 100 },
          p: { a: 0, k: [32, 32, 0] },
          a: { a: 0, k: [32, 32, 0] },
          s: { a: 0, k: [100, 100, 100] },
          r: { a: 0, k: 0 },
        },
      },
    ],
  };
  return gzipSync(Buffer.from(JSON.stringify(lottie)));
};

describe('@cahciua/media unified pipeline', () => {
  beforeEach(() => {
    callVisionMock.mockReset();
  });

  it('stitches multi-frame strips horizontally with borders and gaps, and delegates single frames without gaps', async () => {
    const f1 = await makeSolidPng(255, 0, 0, 100);
    const f2 = await makeSolidPng(0, 255, 0, 100);
    const f3 = await makeSolidPng(0, 0, 255, 100);

    const single = await stitchFrameStrip([f1], { frameMaxEdge: 96 });
    const singleMeta = await sharp(Buffer.from(single.thumbnailWebp, 'base64')).metadata();
    expect(singleMeta.width).toBe(96);
    expect(singleMeta.height).toBe(96);

    const strip = await stitchFrameStrip([f1, f2, f3], { frameMaxEdge: 96 });
    const stripMeta = await sharp(Buffer.from(strip.thumbnailWebp, 'base64')).metadata();
    // 3 frames * (96 + 2px border) + 2 * 6px gap = 306 wide, 98 tall
    expect(stripMeta.width).toBe(3 * 98 + 2 * 6);
    expect(stripMeta.height).toBe(98);
    expect(strip.width).toBe(100);
    expect(strip.height).toBe(100);
  });

  it('performs pure-local ingress enrichment (zero LLM calls) for static images, animated stickers, custom emojis, and records explicit mediaError', async () => {
    const descCache = new Map<string, MediaDescription>();
    const emojiCache = new Map<string, CustomEmojiAsset>();
    const blobCache = new Map<string, Buffer>();
    const png = await makeSolidPng(20, 120, 240, 128);
    const tgs = makeTgs(4);

    const describer = createMediaDescriber({
      policies: new Map([['-1001', { maxAnimationFrames: 4 }]]),
      lookupDescription: hash => descCache.get(hash) ?? null,
      persistDescription: r => { descCache.set(r.hash, r); },
      lookupCustomEmoji: id => emojiCache.get(id) ?? null,
      persistCustomEmoji: r => { emojiCache.set(r.customEmojiId, r); },
      persistMediaBlob: data => {
        const hash = imageCacheKey(data);
        blobCache.set(hash, data);
        return hash;
      },
      getCustomEmojiInfo: async ids => ids.flatMap(id => (id === 'ce-ok'
        ? [{ customEmojiId: id, format: 'static' as const, download: async () => png }]
        : [])),
      logger,
    });

    // 1. Static photo + animated TGS sticker + custom emojis (1 ready, 1 missing)
    const staticRes = await describer.enrichInboundMedia({
      chatId: '-1001',
      attachments: [{ type: 'photo' }],
      customEmojis: [
        { id: 'ce-ok', pack: 'BlobCats', fallback: '😺' },
        { id: 'ce-missing', pack: 'GonePack', fallback: '👻' },
      ],
      downloadMedia: async () => png,
    });
    expect(staticRes[0]?.thumbnailHash).toBeTruthy();
    expect(blobCache.get(staticRes[0]!.thumbnailHash!)).toBeInstanceOf(Buffer);
    expect(staticRes[0]?.mediaError).toBeUndefined();

    expect(emojiCache.get('ce-ok')).toMatchObject({
      customEmojiId: 'ce-ok',
      status: 'ready',
      pack: 'BlobCats',
    });
    expect(emojiCache.get('ce-missing')).toEqual({
      customEmojiId: 'ce-missing',
      status: 'error',
      pack: 'GonePack',
      error: 'sticker not found',
    });

    const animRes = await describer.enrichInboundMedia({
      chatId: '-1001',
      attachments: [{ type: 'sticker', isAnimatedSticker: true }],
      customEmojis: [],
      downloadMedia: async () => tgs,
    });
    expect(animRes[0]?.thumbnailHash).toBeTruthy();
    expect(blobCache.get(animRes[0]!.thumbnailHash!)).toBeInstanceOf(Buffer);
    expect(animRes[0]?.frameTimestamps?.length).toBeGreaterThan(1);

    // 1b. Multi-attachment rich message passes exact attachmentIndex per item.
    const png2 = await makeSolidPng(20, 200, 40, 128);
    const seenIndices: number[] = [];
    const multiRes = await describer.enrichInboundMedia({
      chatId: '-1001',
      attachments: [{ type: 'photo' }, { type: 'photo' }, { type: 'video' }],
      customEmojis: [],
      downloadMedia: async idx => {
        seenIndices.push(idx);
        return idx === 0 ? png : png2;
      },
    });
    expect(seenIndices.sort()).toEqual([0, 1]);
    expect(multiRes[0]?.thumbnailHash).toBeTruthy();
    expect(multiRes[1]?.thumbnailHash).toBeTruthy();
    expect(multiRes[0]!.thumbnailHash).not.toBe(multiRes[1]!.thumbnailHash);
    expect(multiRes[2]).toEqual({});

    // 2. Permanent download failure records explicit mediaError instead of silent empty enrichment
    const errRes = await describer.enrichInboundMedia({
      chatId: '-1001',
      attachments: [{ type: 'photo' }],
      customEmojis: [],
      downloadMedia: async () => {
        throw new NonRetriableEnrichmentError('file reference expired');
      },
    });
    expect(errRes).toEqual([{ mediaError: 'file reference expired' }]);
    expect(callVisionMock).not.toHaveBeenCalled();
  });

  it('passes typed ImageMeta into the single image-to-text prompt, caches strictly by intrinsic metadata, and returns explicit error text on rejection', async () => {
    const descCache = new Map<string, MediaDescription>();
    const png = await makeSolidPng(100, 150, 200, 128);

    callVisionMock.mockResolvedValue('A blue square sticker waving enthusiastically.');

    const describer = createMediaDescriber({
      policies: new Map([['-1001', { imageToText: { caller: visionCaller, maxConcurrency: 2 } }]]),
      lookupDescription: hash => descCache.get(hash) ?? null,
      persistDescription: r => { descCache.set(r.hash, r); },
      lookupCustomEmoji: () => null,
      persistCustomEmoji: () => {},
      persistMediaBlob: data => imageCacheKey(data),
      getCustomEmojiInfo: async () => [],
      logger,
    });

    const meta1 = {
      kind: 'sticker' as const,
      pack: 'CatMeme',
      emoji: '👏',
      strip: { durationSec: 2.4, timestampsSec: [0, 0.8, 1.6, 2.4] },
    };

    // Cache key incorporates requested detail and intrinsic sticker/strip metadata.
    expect(computeDescriptionCacheKey(png, 'low', meta1)).toBe(computeDescriptionCacheKey(png, 'low', { ...meta1 }));
    expect(computeDescriptionCacheKey(png, 'low', meta1)).not.toBe(computeDescriptionCacheKey(png, 'high', meta1));

    const alt1 = await describer.describeImage({ chatId: '-1001', buffer: png, meta: meta1 });
    const alt2 = await describer.describeImage({ chatId: '-1001', buffer: png, meta: meta1 });
    expect(alt1).toBe('A blue square sticker waving enthusiastically.');
    expect(alt2).toBe(alt1);
    expect(callVisionMock).toHaveBeenCalledTimes(1);

    const calledParams = callVisionMock.mock.calls[0]![0] as { system: string };
    expect(calledParams.system).toContain('CatMeme');
    expect(calledParams.system).toContain('0.0s, 0.8s, 1.6s, 2.4s');

    // Permanent vision rejection returns explicit error notice without crashing.
    const rejectedImg = await makeSolidPng(1, 2, 3, 64);
    callVisionMock.mockRejectedValueOnce(new ProviderError('payload_rejected', 'safety policy violation'));
    const rejectedAlt = await describer.describeImage({ chatId: '-1001', buffer: rejectedImg });
    expect(rejectedAlt).toBe('[image description unavailable: safety policy violation]');
  });
});
