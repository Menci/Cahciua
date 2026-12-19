import sharp from 'sharp';
import { describe, expect, it } from 'vitest';

import { inspectImageWithAlpha, prepareTelegramStickerWebp } from './image-encode';

const makeRgbaPng = async (width: number, height: number, alpha: number): Promise<Buffer> =>
  await sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: 240, g: 120, b: 60, alpha: alpha / 255 },
    },
  }).png().toBuffer();

describe('inspectImageWithAlpha & prepareTelegramStickerWebp', () => {
  it('distinguishes genuine transparency from opaque RGBA PNGs', async () => {
    const transparentPng = await makeRgbaPng(64, 48, 0);
    const opaqueRgbaPng = await makeRgbaPng(64, 48, 255);

    expect(await inspectImageWithAlpha(transparentPng)).toMatchObject({
      format: 'png',
      mimeType: 'image/png',
      width: 64,
      height: 48,
      hasAlpha: true,
    });
    expect(await inspectImageWithAlpha(opaqueRgbaPng)).toMatchObject({
      format: 'png',
      mimeType: 'image/png',
      width: 64,
      height: 48,
      hasAlpha: false,
    });
  });

  it('normalizes landscape and portrait images to 512px longest-edge WebP stickers preserving transparency', async () => {
    const landscape = await makeRgbaPng(800, 400, 0);
    const landscapeSticker = await prepareTelegramStickerWebp(landscape);
    expect(landscapeSticker.width).toBe(512);
    expect(landscapeSticker.height).toBe(256);
    expect(landscapeSticker.data.byteLength).toBeLessThanOrEqual(512 * 1024);
    expect(await inspectImageWithAlpha(landscapeSticker.data)).toMatchObject({
      format: 'webp',
      mimeType: 'image/webp',
      width: 512,
      height: 256,
      hasAlpha: true,
    });

    const portrait = await makeRgbaPng(300, 600, 255);
    const portraitSticker = await prepareTelegramStickerWebp(portrait);
    expect(portraitSticker.width).toBe(256);
    expect(portraitSticker.height).toBe(512);
    expect(await inspectImageWithAlpha(portraitSticker.data)).toMatchObject({
      format: 'webp',
      width: 256,
      height: 512,
      hasAlpha: false,
    });
  });
});
