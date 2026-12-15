import type { RemoteStickerPack } from '@cahciua/contracts';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';

import {
  pickMostVisibleFrameForTesting,
  planStickerPackPagesForTesting,
  renderStickerPackSheets,
} from './sticker-pack-sheet';

const makeSolidPng = async (r: number, g: number, b: number, size = 128): Promise<Buffer> =>
  await sharp({
    create: { width: size, height: size, channels: 4, background: { r, g, b, alpha: 1 } },
  }).png().toBuffer();

describe('sticker-pack contact sheet planner and renderer', () => {
  it('packs mixed static and animated stickers into single-kind rows without sparse static gaps', () => {
    const items = [
      { index: 1, isAnimated: false },
      { index: 2, isAnimated: false },
      { index: 3, isAnimated: false },
      { index: 4, isAnimated: true },
      { index: 5, isAnimated: false },
      { index: 6, isAnimated: false },
      { index: 7, isAnimated: false },
      { index: 8, isAnimated: false },
      { index: 10, isAnimated: true },
      { index: 11, isAnimated: true },
      { index: 12, isAnimated: false },
      { index: 13, isAnimated: false },
      { index: 14, isAnimated: false },
    ];

    const pages = planStickerPackPagesForTesting(items);
    expect(pages).toHaveLength(1);
    const rows = pages[0]!.rows.map(row =>
      row.kind === 'static_row'
        ? { kind: 'static', ids: row.items.map(i => i.index) }
        : { kind: 'anim', id: row.item.index });

    expect(rows).toEqual([
      { kind: 'static', ids: [1, 2, 3, 5, 6] },
      { kind: 'anim', id: 4 },
      { kind: 'static', ids: [7, 8, 12, 13, 14] },
      { kind: 'anim', id: 10 },
      { kind: 'anim', id: 11 },
    ]);
    expect(pages[0]!.stickerNumbers).toEqual([1, 2, 3, 5, 6, 4, 7, 8, 12, 13, 14, 10, 11]);
  });

  it('paginates large packs so every page stays within the height ceiling', () => {
    const items = Array.from({ length: 40 }, (_, i) => ({ index: i + 1, isAnimated: false }));
    const pages = planStickerPackPagesForTesting(items, { maxPageHeight: 1620 });

    expect(pages).toHaveLength(2);
    expect(pages[0]!.stickerNumbers).toHaveLength(30);
    expect(pages[1]!.stickerNumbers).toHaveLength(10);
    for (const page of pages) {
      expect(page.canvasHeight).toBeLessThanOrEqual(1620);
    }
  });

  it('renders a WebP contact sheet with resvg, bundled Noto Sans CJK SC, and inline Apple Color Emoji', async () => {
    const red = await makeSolidPng(220, 60, 60);
    const blue = await makeSolidPng(60, 120, 220);
    const pack: RemoteStickerPack = {
      packId: 'demo_pack',
      title: '测试贴纸包 🥦🌸',
      hash: 12345,
      stickers: [
        { index: 1, documentId: 'd1', format: 'static', emoji: '🥦', download: async () => red },
        { index: 2, documentId: 'd2', format: 'static', emoji: '🌸', download: async () => blue },
      ],
    };

    const sheets = await renderStickerPackSheets({ pack });
    expect(sheets).toHaveLength(1);
    const sheet = sheets[0]!;
    expect(sheet.page).toBe(1);
    expect(sheet.stickerNumbers).toEqual([1, 2]);

    const meta = await sharp(Buffer.from(sheet.imageWebp, 'base64')).metadata();
    expect(meta.format).toBe('webp');
    expect(meta.width).toBe(sheet.width);
    expect(meta.height).toBe(sheet.height);
  });

  it('skips white-flattened fade-in frames when selecting an animated cover icon', async () => {
    const blankWhite = await makeSolidPng(255, 255, 255, 64);
    const partial = await sharp({
      create: { width: 64, height: 64, channels: 3, background: { r: 255, g: 255, b: 255 } },
    })
      .composite([{ input: await makeSolidPng(40, 120, 220, 16), left: 24, top: 24 }])
      .png()
      .toBuffer();
    const visible = await makeSolidPng(40, 120, 220, 64);

    const picked = await pickMostVisibleFrameForTesting([blankWhite, partial, visible]);
    expect(picked).toBe(visible);
  });
});
