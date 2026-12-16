import { isNonRetriableEnrichmentError, NonRetriableEnrichmentError } from '@cahciua/contracts';
import sharp from 'sharp';

// Target ~100 tokens per static thumbnail under Claude's formula: tokens = ceil(w*h / 750).
const THUMBNAIL_MAX_PIXELS = 75_000;
const DEFAULT_STRIP_FRAME_EDGE = 200;
const STRIP_BORDER_PX = 1;
const STRIP_GAP_PX = 6;
const STRIP_GAP_COLOR = { r: 217, g: 217, b: 217, alpha: 1 };
const STRIP_BORDER_COLOR = { r: 136, g: 136, b: 136, alpha: 1 };
const STRIP_FRAME_BG = { r: 255, g: 255, b: 255, alpha: 1 };
const OOM_MESSAGE_PATTERN = /out of memory|cannot allocate memory/i;

export interface ThumbnailResult {
  readonly data: Buffer;
  readonly thumbnailWebp: string;
  readonly width: number;
  readonly height: number;
}

export const isFatalImageDecodeError = (error: unknown): boolean => {
  if (error instanceof TypeError || error instanceof RangeError || error instanceof ReferenceError)
    return true;
  if (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOMEM')
    return true;
  return error instanceof Error && OOM_MESSAGE_PATTERN.test(error.message);
};

const readRasterDimensions = async (buffer: Buffer, sourceLabel: string): Promise<{ width: number; height: number }> => {
  let meta: sharp.Metadata;
  try {
    meta = await sharp(buffer).metadata();
  } catch (error) {
    if (isFatalImageDecodeError(error)) throw error;
    throw new NonRetriableEnrichmentError(`Failed to decode ${sourceLabel}`, { cause: error });
  }
  if (meta.width == null || meta.height == null || meta.width <= 0 || meta.height <= 0)
    throw new NonRetriableEnrichmentError(`${sourceLabel} has no raster dimensions`);
  return { width: meta.width, height: meta.height };
};

const encodeThumbnailWebp = async (
  buffer: Buffer,
  width: number,
  height: number,
  options: { maxPixels?: number; maxEdge?: number },
): Promise<ThumbnailResult> => {
  const maxPixels = options.maxPixels ?? THUMBNAIL_MAX_PIXELS;
  const longEdge = Math.max(width, height);
  const shortEdge = Math.min(width, height);
  const ratio = longEdge / shortEdge;
  const pixelEdge = Math.floor(Math.sqrt(maxPixels * ratio));
  const maxLongEdge = options.maxEdge !== undefined ? Math.min(options.maxEdge, pixelEdge) : pixelEdge;

  try {
    const webp = await sharp(buffer)
      .resize(maxLongEdge, maxLongEdge, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 80 })
      .toBuffer();
    return { data: webp, thumbnailWebp: webp.toString('base64'), width, height };
  } catch (error) {
    if (isFatalImageDecodeError(error)) throw error;
    throw new NonRetriableEnrichmentError('Failed to encode thumbnail WebP', { cause: error });
  }
};

export const generateThumbnail = async (
  buffer: Buffer,
  options: { maxPixels?: number; maxEdge?: number } = {},
): Promise<ThumbnailResult> => {
  const { width, height } = await readRasterDimensions(buffer, 'thumbnail source');
  return await encodeThumbnailWebp(buffer, width, height, options);
};

export const generateThumbnailIfAtLeast = async (
  buffer: Buffer,
  options: { minShortEdge: number; minLongEdge: number; maxPixels?: number; maxEdge?: number },
): Promise<ThumbnailResult | null> => {
  const { width, height } = await readRasterDimensions(buffer, 'thumbnail source');
  if (Math.min(width, height) < options.minShortEdge || Math.max(width, height) < options.minLongEdge)
    return null;
  return await encodeThumbnailWebp(buffer, width, height, options);
};

/**
 * Stitches ordered animation frames left-to-right into a single horizontal WebP
 * contact sheet with 1px frame borders and neutral gaps so light, dark, and
 * transparent-background animations all exhibit clear frame boundaries.
 * Single-frame inputs delegate directly to `generateThumbnail` without artificial gaps.
 */
export const stitchFrameStrip = async (
  frames: readonly Buffer[],
  options: { frameMaxEdge?: number } = {},
): Promise<ThumbnailResult> => {
  if (frames.length === 0)
    throw new NonRetriableEnrichmentError('Cannot stitch an empty frame list');

  const frameMaxEdge = options.frameMaxEdge ?? DEFAULT_STRIP_FRAME_EDGE;
  if (frames.length === 1)
    return await generateThumbnail(frames[0]!, { maxEdge: frameMaxEdge });

  const { width: origWidth, height: origHeight } = await readRasterDimensions(frames[0]!, 'animation frame');

  try {
    const prepared = await Promise.all(frames.map(async frame => {
      const rendered = await sharp(frame)
        .resize(frameMaxEdge, frameMaxEdge, { fit: 'inside', withoutEnlargement: true })
        .flatten({ background: STRIP_FRAME_BG })
        .extend({
          top: STRIP_BORDER_PX,
          bottom: STRIP_BORDER_PX,
          left: STRIP_BORDER_PX,
          right: STRIP_BORDER_PX,
          background: STRIP_BORDER_COLOR,
        })
        .png()
        .toBuffer({ resolveWithObject: true });
      return rendered;
    }));

    const totalWidth = prepared.reduce((sum, item) => sum + item.info.width, 0)
      + STRIP_GAP_PX * (prepared.length - 1);
    const maxHeight = Math.max(...prepared.map(item => item.info.height));

    let x = 0;
    const composites: sharp.OverlayOptions[] = [];
    for (const item of prepared) {
      const top = Math.floor((maxHeight - item.info.height) / 2);
      composites.push({ input: item.data, left: x, top });
      x += item.info.width + STRIP_GAP_PX;
    }

    const webp = await sharp({
      create: {
        width: totalWidth,
        height: maxHeight,
        channels: 4,
        background: STRIP_GAP_COLOR,
      },
    })
      .composite(composites)
      .webp({ quality: 80 })
      .toBuffer();

    return {
      data: webp,
      thumbnailWebp: webp.toString('base64'),
      width: origWidth,
      height: origHeight,
    };
  } catch (error) {
    if (isNonRetriableEnrichmentError(error) || isFatalImageDecodeError(error)) throw error;
    throw new NonRetriableEnrichmentError('Failed to stitch animation frame strip', { cause: error });
  }
};

const THUMBNAIL_TYPES = new Set(['photo', 'sticker']);

export interface ThumbnailSource {
  type: string;
  isAnimatedSticker?: boolean;
  isVideoSticker?: boolean;
}

export const canGenerateThumbnail = (attachment: ThumbnailSource): boolean =>
  THUMBNAIL_TYPES.has(attachment.type)
  && !attachment.isAnimatedSticker
  && !attachment.isVideoSticker;
