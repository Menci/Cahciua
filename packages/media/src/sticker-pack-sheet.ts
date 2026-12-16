import { createRequire } from 'node:module';

import { isNonRetriableEnrichmentError, raceWithAbort } from '@cahciua/contracts';
import type {
  RemoteStickerPack,
  StickerMediaFormat,
  StickerPackSheet,
} from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';
import { Resvg } from '@resvg/resvg-js';
import pLimit from 'p-limit';
import sharp from 'sharp';

import {
  extractFirstEmojiGrapheme,
  renderAppleEmojiPng,
  splitTextAndAppleEmojis,
} from './apple-emoji';
import { deduplicateFramesWithTimestamps, extractFrames } from './frame-extractor';
import { isFatalImageDecodeError } from './thumbnail';

const STATIC_STICKER_BOX_PX = 200;
const ANIMATED_FRAME_BOX_PX = 160;
const STATIC_COLS = 5;
const DEFAULT_MAX_ANIM_FRAMES = 5;
const DECODE_CONCURRENCY = 6;

const CANVAS_PAD = 14;
const ROW_GAP = 8;
const CARD_GAP = 10;
const HEADER_H = 84;
const HEADER_BOTTOM_GAP = 10;
export const MAX_STICKER_PACK_SHEET_HEIGHT = 1620;

const STATIC_HEADER_H = 28;
const STATIC_IMG_PAD = 6;
const STATIC_CARD_W = STATIC_STICKER_BOX_PX + STATIC_IMG_PAD * 2;
const STATIC_CARD_H = STATIC_HEADER_H + STATIC_STICKER_BOX_PX + STATIC_IMG_PAD * 2;

const ANIM_HEADER_H = 28;
const ANIM_PAD = 8;
const ANIM_FRAME_GAP = 12;
const ANIM_TS_H = 18;
const ANIM_CARD_H = ANIM_HEADER_H + ANIM_PAD + ANIMATED_FRAME_BOX_PX + ANIM_TS_H + ANIM_PAD;

const FONT_FAMILY = 'Noto Sans CJK SC';

const mediaRequire = createRequire(import.meta.url);
const graphemeSegmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });

let cachedFontFiles: readonly string[] | null = null;

const getFontFiles = (): readonly string[] => {
  if (cachedFontFiles) return cachedFontFiles;
  cachedFontFiles = [
    mediaRequire.resolve('@fontpkg/noto-sans-cjk-sc/NotoSansCJKsc-Regular.otf'),
    mediaRequire.resolve('@fontpkg/noto-sans-cjk-sc/NotoSansCJKsc-Bold.otf'),
  ];
  return cachedFontFiles;
};

const getResvgOptions = () => ({
  font: {
    fontFiles: [...getFontFiles()],
    loadSystemFonts: false,
    defaultFontFamily: FONT_FAMILY,
  },
});

const escapeSvg = (value: string): string =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');

const measureTextWidth = (text: string, fontSize: number, fontWeight: number): number => {
  if (text.length === 0) return 0;
  const opts = getResvgOptions();
  const probeWidth = (body: string): number => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="4000" height="200"><text x="0" y="100" font-family="${FONT_FAMILY}" font-size="${fontSize}" font-weight="${fontWeight}" xml:space="preserve">${body}</text></svg>`;
    const bbox = new Resvg(svg, opts).getBBox();
    if (!bbox)
      throw new Error(`Failed to measure text width with font "${FONT_FAMILY}"`);
    return bbox.width;
  };
  // Vertical bar sentinels preserve leading and trailing space advance widths in getBBox().
  const base = probeWidth('||');
  const full = probeWidth(`|${escapeSvg(text)}|`);
  return Math.max(0, full - base);
};

const fitTextSegment = (
  text: string,
  maxWidth: number,
  fontSize: number,
  fontWeight: number,
): { readonly text: string; readonly width: number; readonly truncated: boolean } => {
  const fullWidth = measureTextWidth(text, fontSize, fontWeight);
  if (fullWidth <= maxWidth) return { text, width: fullWidth, truncated: false };

  const ellipsisWidth = measureTextWidth('…', fontSize, fontWeight);
  if (ellipsisWidth > maxWidth) return { text: '', width: 0, truncated: true };

  const graphemes = [...graphemeSegmenter.segment(text)].map(s => s.segment);
  let lo = 0;
  let hi = graphemes.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = `${graphemes.slice(0, mid).join('')}…`;
    if (measureTextWidth(candidate, fontSize, fontWeight) <= maxWidth)
      lo = mid;
    else
      hi = mid - 1;
  }
  const fitted = `${graphemes.slice(0, lo).join('')}…`;
  return {
    text: fitted,
    width: measureTextWidth(fitted, fontSize, fontWeight),
    truncated: true,
  };
};

interface SheetLayoutItem {
  readonly index: number;
  readonly isAnimated: boolean;
}

type PlannedRow<T extends SheetLayoutItem> =
  | { readonly kind: 'static_row'; readonly items: readonly T[]; readonly height: number }
  | { readonly kind: 'anim_row'; readonly item: T; readonly height: number };

interface PlannedPage<T extends SheetLayoutItem> {
  readonly page: number;
  readonly rows: readonly PlannedRow<T>[];
  readonly stickerNumbers: readonly number[];
  readonly contentWidth: number;
  readonly canvasWidth: number;
  readonly canvasHeight: number;
}

/**
 * Packs static and animated stickers into single-kind rows and bounded-height
 * pages. Partial static rows hold subsequent animated stickers until the static
 * row fills (preserving each sticker's original 1-based `#index`), then flush
 * queued animated rows immediately after to avoid sparse rows in mixed packs.
 */
const planStickerPackPages = <T extends SheetLayoutItem>(
  items: readonly T[],
  options?: { readonly maxAnimFrames?: number; readonly maxPageHeight?: number },
): PlannedPage<T>[] => {
  const maxAnimFrames = options?.maxAnimFrames ?? DEFAULT_MAX_ANIM_FRAMES;
  const maxPageHeight = options?.maxPageHeight ?? MAX_STICKER_PACK_SHEET_HEIGHT;
  const hasStatic = items.some(it => !it.isAnimated);
  const animStripW = maxAnimFrames * ANIMATED_FRAME_BOX_PX + (maxAnimFrames - 1) * ANIM_FRAME_GAP + ANIM_PAD * 2;
  const staticGridW = STATIC_COLS * STATIC_CARD_W + (STATIC_COLS - 1) * CARD_GAP;
  const contentWidth = hasStatic ? Math.max(staticGridW, animStripW) : animStripW;
  const canvasWidth = contentWidth + CANVAS_PAD * 2;

  const rows: PlannedRow<T>[] = [];
  const pendingStatic: T[] = [];
  const pendingAnim: T[] = [];

  const flushPendingAnim = (): void => {
    while (pendingAnim.length > 0) {
      rows.push({ kind: 'anim_row', item: pendingAnim.shift()!, height: ANIM_CARD_H });
    }
  };

  for (const item of items) {
    if (!item.isAnimated) {
      pendingStatic.push(item);
      if (pendingStatic.length === STATIC_COLS) {
        rows.push({ kind: 'static_row', items: pendingStatic.splice(0, STATIC_COLS), height: STATIC_CARD_H });
        flushPendingAnim();
      }
    } else if (pendingStatic.length === 0) {
      rows.push({ kind: 'anim_row', item, height: ANIM_CARD_H });
    } else {
      pendingAnim.push(item);
    }
  }

  if (pendingStatic.length > 0)
    rows.push({ kind: 'static_row', items: pendingStatic.splice(0), height: STATIC_CARD_H });
  flushPendingAnim();

  const headerOverhead = CANVAS_PAD + HEADER_H + HEADER_BOTTOM_GAP + CANVAS_PAD;
  const pages: PlannedPage<T>[] = [];
  let currentRows: PlannedRow<T>[] = [];
  let currentBodyH = 0;

  const commitPage = (): void => {
    if (currentRows.length === 0) return;
    const stickerNumbers: number[] = [];
    for (const row of currentRows) {
      if (row.kind === 'static_row') {
        for (const item of row.items) stickerNumbers.push(item.index);
      } else {
        stickerNumbers.push(row.item.index);
      }
    }
    pages.push({
      page: pages.length + 1,
      rows: currentRows,
      stickerNumbers,
      contentWidth,
      canvasWidth,
      canvasHeight: headerOverhead + currentBodyH,
    });
    currentRows = [];
    currentBodyH = 0;
  };

  for (const row of rows) {
    const addedH = currentRows.length === 0 ? row.height : ROW_GAP + row.height;
    if (currentRows.length > 0 && headerOverhead + currentBodyH + addedH > maxPageHeight)
      commitPage();
    currentRows.push(row);
    currentBodyH += currentRows.length === 1 ? row.height : ROW_GAP + row.height;
  }
  commitPage();

  return pages;
};

interface DecodedSticker extends SheetLayoutItem {
  readonly emoji?: string;
  readonly frames: readonly Buffer[];
  readonly timestamps?: readonly number[];
  readonly durationSec?: number;
}

const NON_WHITE_RGB_THRESHOLD = 245;

/**
 * `extractFrames` flattens frames onto `#ffffff`, so blank fade-in frames are
 * near-pure white. Score each frame by its non-white pixel fraction on a small
 * downsampled thumbnail and break ties toward the midpoint frame.
 */
const pickMostVisibleFrame = async (frames: readonly Buffer[]): Promise<Buffer> => {
  if (frames.length === 1) return frames[0]!;
  const midIdx = Math.floor(frames.length / 2);
  let bestFrame = frames[midIdx]!;
  let bestScore = -1;
  let bestDist = Number.POSITIVE_INFINITY;

  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i]!;
    const { data, info } = await sharp(frame)
      .resize(32, 32, { fit: 'inside' })
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const pixelCount = info.width * info.height;
    let nonWhite = 0;
    for (let p = 0; p < data.length; p += info.channels) {
      if (
        data[p]! < NON_WHITE_RGB_THRESHOLD
        || data[p + 1]! < NON_WHITE_RGB_THRESHOLD
        || data[p + 2]! < NON_WHITE_RGB_THRESHOLD
      ) {
        nonWhite++;
      }
    }
    const score = pixelCount > 0 ? nonWhite / pixelCount : 0;
    const dist = Math.abs(i - midIdx);
    if (score > bestScore || (score === bestScore && dist < bestDist)) {
      bestScore = score;
      bestDist = dist;
      bestFrame = frame;
    }
  }
  return bestFrame;
};

const decodeAnimatedMedia = async (
  buffer: Buffer,
  format: Exclude<StickerMediaFormat, 'static'>,
  maxFrames: number,
  durationSec: number | undefined,
  signal?: AbortSignal,
): Promise<{ frames: Buffer[]; timestamps?: number[]; durationSec?: number }> => {
  const extracted = await extractFrames(buffer, {
    type: 'sticker',
    isAnimatedSticker: format === 'animated',
    isVideoSticker: format === 'video',
  }, maxFrames, signal);
  const unique = deduplicateFramesWithTimestamps(extracted.frames, extracted.frameTimestamps);
  const timestamps = unique.frameTimestamps;
  const resolvedDuration = durationSec !== undefined && durationSec > 0
    ? durationSec
    : (timestamps && timestamps.length > 1 ? timestamps.at(-1) : undefined);
  return {
    frames: unique.frames,
    ...(timestamps ? { timestamps } : {}),
    ...(resolvedDuration !== undefined && resolvedDuration > 0 ? { durationSec: resolvedDuration } : {}),
  };
};

export interface RenderStickerPackSheetsParams {
  readonly pack: RemoteStickerPack;
  readonly maxAnimationFrames?: number;
  readonly signal?: AbortSignal;
  readonly logger?: Logger;
}

export const renderStickerPackSheets = async (
  params: RenderStickerPackSheetsParams,
): Promise<StickerPackSheet[]> => {
  const { pack, signal } = params;
  const maxAnimFrames = params.maxAnimationFrames ?? DEFAULT_MAX_ANIM_FRAMES;
  if (pack.stickers.length === 0)
    throw new Error(`Sticker pack "${pack.packId}" contains no stickers.`);

  signal?.throwIfAborted();
  const limit = pLimit(DECODE_CONCURRENCY);

  const decoded: DecodedSticker[] = await Promise.all(
    pack.stickers.map(item => limit(async (): Promise<DecodedSticker> => {
      signal?.throwIfAborted();
      const raw = await raceWithAbort(item.download(signal), signal);
      signal?.throwIfAborted();
      const emoji = extractFirstEmojiGrapheme(item.emoji);
      if (item.format === 'static') {
        return {
          index: item.index,
          isAnimated: false,
          ...(emoji ? { emoji } : {}),
          frames: [raw],
        };
      }
      try {
        const res = await decodeAnimatedMedia(raw, item.format, maxAnimFrames, item.durationSec, signal);
        return {
          index: item.index,
          isAnimated: true,
          ...(emoji ? { emoji } : {}),
          frames: res.frames,
          ...(res.timestamps ? { timestamps: res.timestamps } : {}),
          ...(res.durationSec !== undefined ? { durationSec: res.durationSec } : {}),
        };
      } catch (error) {
        if (signal?.aborted || !isNonRetriableEnrichmentError(error)) throw error;
        params.logger?.withError(error)
          .withFields({ packId: pack.packId, index: item.index })
          .warn('Animated sticker decode failed during contact-sheet rendering');
        return {
          index: item.index,
          isAnimated: true,
          ...(emoji ? { emoji } : {}),
          frames: [],
        };
      }
    })),
  );

  const renderIconCandidate = async (
    candidate: Buffer,
    source: string,
  ): Promise<{ data: Buffer; info: sharp.OutputInfo } | undefined> => {
    try {
      return await sharp(candidate)
        .resize(60, 60, { fit: 'inside', withoutEnlargement: false })
        .png()
        .toBuffer({ resolveWithObject: true });
    } catch (error) {
      if (signal?.aborted || isFatalImageDecodeError(error)) throw error;
      params.logger?.withError(error)
        .withFields({ packId: pack.packId, source })
        .warn('Sticker pack icon resize failed; trying next fallback');
      return undefined;
    }
  };

  let iconPng: { data: Buffer; info: sharp.OutputInfo } | undefined;
  if (pack.downloadThumb) {
    const thumb = await raceWithAbort(pack.downloadThumb(signal), signal);
    signal?.throwIfAborted();
    if (thumb) {
      let thumbBuf: Buffer | undefined;
      if (thumb.format === 'static') {
        thumbBuf = thumb.buffer;
      } else {
        try {
          const thumbAnim = await decodeAnimatedMedia(thumb.buffer, thumb.format, maxAnimFrames, undefined, signal);
          thumbBuf = await pickMostVisibleFrame(thumbAnim.frames);
        } catch (error) {
          if (signal?.aborted || !isNonRetriableEnrichmentError(error)) throw error;
          params.logger?.withError(error)
            .withFields({ packId: pack.packId })
            .warn('Animated sticker pack thumbnail decode failed; falling back to stickers');
        }
      }
      if (thumbBuf) iconPng = await renderIconCandidate(thumbBuf, 'pack_thumb');
    }
  }
  if (!iconPng) {
    for (const item of decoded) {
      if (item.frames.length === 0) continue;
      signal?.throwIfAborted();
      let candidate: Buffer;
      try {
        candidate = await pickMostVisibleFrame(item.frames);
      } catch (error) {
        if (signal?.aborted || isFatalImageDecodeError(error)) throw error;
        params.logger?.withError(error)
          .withFields({ packId: pack.packId, index: item.index })
          .warn('Sticker icon candidate decode failed; trying next sticker');
        continue;
      }
      iconPng = await renderIconCandidate(candidate, `sticker:${item.index}`);
      if (iconPng) break;
    }
  }

  const staticCount = decoded.filter(d => !d.isAnimated).length;
  const animCount = decoded.length - staticCount;
  const kindParts: string[] = [];
  if (staticCount > 0) kindParts.push(`${staticCount} static`);
  if (animCount > 0) kindParts.push(`${animCount} animated`);
  const kindSummary = kindParts.join(', ');

  const plannedPages = planStickerPackPages(decoded, { maxAnimFrames });
  const totalPages = plannedPages.length;
  const resvgOpts = getResvgOptions();
  const titleParts = splitTextAndAppleEmojis(pack.title);

  const sheets: StickerPackSheet[] = [];

  for (const pagePlan of plannedPages) {
    signal?.throwIfAborted();
    const { contentWidth, canvasWidth, canvasHeight } = pagePlan;
    const svg: string[] = [];
    const composites: sharp.OverlayOptions[] = [];

    svg.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${canvasWidth}" height="${canvasHeight}">`);
    svg.push(`<defs><style>
      .title { font-family: "${FONT_FAMILY}"; font-size: 24px; font-weight: 700; fill: #111827; }
      .subtitle { font-family: "${FONT_FAMILY}"; font-size: 14px; font-weight: 400; fill: #4B5563; }
      .num { font-family: "${FONT_FAMILY}"; font-size: 16px; font-weight: 700; fill: #1F2937; }
      .anim-meta { font-family: "${FONT_FAMILY}"; font-size: 13px; font-weight: 700; fill: #4338CA; }
      .ts { font-family: "${FONT_FAMILY}"; font-size: 12px; font-weight: 700; fill: #4B5563; }
      .err { font-family: "${FONT_FAMILY}"; font-size: 13px; font-weight: 400; fill: #9CA3AF; }
    </style></defs>`);
    svg.push(`<rect x="0" y="0" width="${canvasWidth}" height="${canvasHeight}" fill="#E5E7EB"/>`);

    svg.push(`<rect x="${CANVAS_PAD}" y="${CANVAS_PAD}" width="${contentWidth}" height="${HEADER_H}" rx="10" fill="#FFFFFF" stroke="#9CA3AF" stroke-width="1.5"/>`);
    const iconBoxX = CANVAS_PAD + 10;
    const iconBoxY = CANVAS_PAD + 8;
    const iconBoxSize = 68;
    svg.push(`<rect x="${iconBoxX}" y="${iconBoxY}" width="${iconBoxSize}" height="${iconBoxSize}" rx="8" fill="#F3F4F6" stroke="#D1D5DB" stroke-width="1"/>`);

    if (iconPng) {
      composites.push({
        input: iconPng.data,
        left: iconBoxX + Math.floor((iconBoxSize - iconPng.info.width) / 2),
        top: iconBoxY + Math.floor((iconBoxSize - iconPng.info.height) / 2),
      });
    }

    const titleX = CANVAS_PAD + 92;
    const titleBaselineY = CANVAS_PAD + 40;
    const titleMaxX = CANVAS_PAD + contentWidth - 16;
    const titleEmojiSize = 26;
    let curTitleX = titleX;
    for (const part of titleParts) {
      const remaining = titleMaxX - curTitleX;
      if (remaining <= 8) break;
      if (part.kind === 'text') {
        const fitted = fitTextSegment(part.text, remaining, 24, 700);
        if (fitted.text.length > 0) {
          svg.push(`<text x="${curTitleX.toFixed(1)}" y="${titleBaselineY}" class="title" xml:space="preserve">${escapeSvg(fitted.text)}</text>`);
          curTitleX += fitted.width;
        }
        if (fitted.truncated) break;
      } else {
        if (remaining < titleEmojiSize) {
          svg.push(`<text x="${curTitleX.toFixed(1)}" y="${titleBaselineY}" class="title">…</text>`);
          break;
        }
        const emojiPng = await renderAppleEmojiPng(part.grapheme, titleEmojiSize);
        if (emojiPng) {
          composites.push({
            input: emojiPng,
            left: Math.round(curTitleX),
            top: Math.round(titleBaselineY - 9 - titleEmojiSize / 2),
          });
          curTitleX += titleEmojiSize + 2;
        }
      }
    }

    const pageNote = totalPages > 1 ? `  ·  Page ${pagePlan.page}/${totalPages}` : '';
    const subtitle = `pack-id: ${pack.packId}  ·  ${decoded.length} stickers (${kindSummary})${pageNote}`;
    svg.push(`<text x="${titleX}" y="${CANVAS_PAD + 66}" class="subtitle">${escapeSvg(subtitle)}</text>`);

    let curY = CANVAS_PAD + HEADER_H + HEADER_BOTTOM_GAP;
    const maxStripWidth = maxAnimFrames * ANIMATED_FRAME_BOX_PX + (maxAnimFrames - 1) * ANIM_FRAME_GAP;
    const animStripInset = Math.max(ANIM_PAD, Math.floor((contentWidth - maxStripWidth) / 2));

    for (const row of pagePlan.rows) {
      if (row.kind === 'static_row') {
        for (let col = 0; col < row.items.length; col++) {
          const item = row.items[col]!;
          const x = CANVAS_PAD + col * (STATIC_CARD_W + CARD_GAP);
          const y = curY;

          svg.push(`<rect x="${x}" y="${y}" width="${STATIC_CARD_W}" height="${STATIC_CARD_H}" rx="8" fill="#FFFFFF" stroke="#9CA3AF" stroke-width="1.5"/>`);
          svg.push(`<path d="M ${x + 8} ${y + 0.75} H ${x + STATIC_CARD_W - 8} Q ${x + STATIC_CARD_W - 0.75} ${y + 0.75} ${x + STATIC_CARD_W - 0.75} ${y + 8} V ${y + STATIC_HEADER_H} H ${x + 0.75} V ${y + 8} Q ${x + 0.75} ${y + 0.75} ${x + 8} ${y + 0.75} Z" fill="#F3F4F6"/>`);
          svg.push(`<line x1="${x}" y1="${y + STATIC_HEADER_H}" x2="${x + STATIC_CARD_W}" y2="${y + STATIC_HEADER_H}" stroke="#D1D5DB" stroke-width="1"/>`);
          svg.push(`<text x="${x + 10}" y="${y + 20}" class="num">#${item.index}</text>`);

          if (item.emoji) {
            const emPng = await renderAppleEmojiPng(item.emoji, 20);
            if (emPng)
              composites.push({ input: emPng, left: x + STATIC_CARD_W - 28, top: y + 4 });
          }

          try {
            const resized = await sharp(item.frames[0]!)
              .resize(STATIC_STICKER_BOX_PX, STATIC_STICKER_BOX_PX, { fit: 'inside', withoutEnlargement: false })
              .png()
              .toBuffer({ resolveWithObject: true });
            composites.push({
              input: resized.data,
              left: x + STATIC_IMG_PAD + Math.floor((STATIC_STICKER_BOX_PX - resized.info.width) / 2),
              top: y + STATIC_HEADER_H + STATIC_IMG_PAD + Math.floor((STATIC_STICKER_BOX_PX - resized.info.height) / 2),
            });
          } catch (error) {
            if (signal?.aborted || isFatalImageDecodeError(error)) throw error;
            params.logger?.withError(error)
              .withFields({ packId: pack.packId, index: item.index })
              .warn('Static sticker resize failed during contact-sheet rendering');
            svg.push(`<text x="${x + Math.floor(STATIC_CARD_W / 2)}" y="${y + STATIC_HEADER_H + Math.floor(STATIC_STICKER_BOX_PX / 2)}" text-anchor="middle" class="err">[unavailable]</text>`);
          }
        }
      } else {
        const item = row.item;
        const x = CANVAS_PAD;
        const y = curY;

        svg.push(`<rect x="${x}" y="${y}" width="${contentWidth}" height="${ANIM_CARD_H}" rx="8" fill="#FFFFFF" stroke="#6366F1" stroke-width="1.5"/>`);
        svg.push(`<path d="M ${x + 8} ${y + 0.75} H ${x + contentWidth - 8} Q ${x + contentWidth - 0.75} ${y + 0.75} ${x + contentWidth - 0.75} ${y + 8} V ${y + ANIM_HEADER_H} H ${x + 0.75} V ${y + 8} Q ${x + 0.75} ${y + 0.75} ${x + 8} ${y + 0.75} Z" fill="#EEF2FF"/>`);
        svg.push(`<line x1="${x}" y1="${y + ANIM_HEADER_H}" x2="${x + contentWidth}" y2="${y + ANIM_HEADER_H}" stroke="#C7D2FE" stroke-width="1"/>`);
        svg.push(`<text x="${x + 12}" y="${y + 20}" class="num">#${item.index}</text>`);

        if (item.emoji) {
          const emPng = await renderAppleEmojiPng(item.emoji, 20);
          if (emPng)
            composites.push({ input: emPng, left: x + 64, top: y + 4 });
        }

        const durPrecision = item.durationSec !== undefined && item.durationSec < 1 ? 2 : 1;
        const durLabel = item.frames.length === 0
          ? 'ANIMATED · unavailable'
          : (item.durationSec !== undefined && item.durationSec > 0
              ? `ANIMATED · ${item.durationSec.toFixed(durPrecision)}s · ${item.frames.length} frames`
              : `ANIMATED · ${item.frames.length} frames`);
        svg.push(`<text x="${x + contentWidth - 12}" y="${y + 19}" text-anchor="end" class="anim-meta">${escapeSvg(durLabel)}</text>`);

        const frameTop = y + ANIM_HEADER_H + ANIM_PAD;
        if (item.frames.length === 0) {
          svg.push(`<text x="${x + Math.floor(contentWidth / 2)}" y="${frameTop + Math.floor(ANIMATED_FRAME_BOX_PX / 2)}" text-anchor="middle" class="err">[unavailable]</text>`);
        } else {
          for (let f = 0; f < item.frames.length; f++) {
            const fx = x + animStripInset + f * (ANIMATED_FRAME_BOX_PX + ANIM_FRAME_GAP);
            svg.push(`<rect x="${fx}" y="${frameTop}" width="${ANIMATED_FRAME_BOX_PX}" height="${ANIMATED_FRAME_BOX_PX}" rx="4" fill="#FAFAFA" stroke="#D1D5DB" stroke-width="1"/>`);
            const tsVal = item.timestamps?.[f] ?? 0;
            svg.push(`<text x="${fx + Math.floor(ANIMATED_FRAME_BOX_PX / 2)}" y="${frameTop + ANIMATED_FRAME_BOX_PX + 14}" text-anchor="middle" class="ts">${tsVal.toFixed(durPrecision)}s</text>`);

            const innerBox = ANIMATED_FRAME_BOX_PX - 6;
            const resized = await sharp(item.frames[f]!)
              .resize(innerBox, innerBox, { fit: 'inside', withoutEnlargement: false })
              .png()
              .toBuffer({ resolveWithObject: true });
            composites.push({
              input: resized.data,
              left: fx + 3 + Math.floor((innerBox - resized.info.width) / 2),
              top: frameTop + 3 + Math.floor((innerBox - resized.info.height) / 2),
            });
          }
        }
      }

      curY += row.height + ROW_GAP;
    }

    svg.push('</svg>');
    const basePng = new Resvg(svg.join('\n'), resvgOpts).render().asPng();
    const webpBuf = await sharp(basePng, { limitInputPixels: false })
      .composite(composites)
      .webp({ quality: 85 })
      .toBuffer();

    sheets.push({
      page: pagePlan.page,
      width: canvasWidth,
      height: canvasHeight,
      stickerNumbers: pagePlan.stickerNumbers,
      imageWebp: webpBuf.toString('base64'),
    });
  }

  return sheets;
};

export {
  pickMostVisibleFrame as pickMostVisibleFrameForTesting,
  planStickerPackPages as planStickerPackPagesForTesting,
};
