import { NonRetriableEnrichmentError } from '@cahciua/contracts';
import sharp from 'sharp';

// Target ~100 tokens per image under Claude's formula: tokens = ceil(w*h / 750).
// 100 * 750 = 75,000 max pixels. For a square that's ~274px per side.
// We cap total pixels at 75,000 by limiting the long edge and relying on
// aspect-ratio-preserving resize (`fit: 'inside'`).
const THUMBNAIL_MAX_PIXELS = 75000;
const OOM_MESSAGE_PATTERN = /out of memory|cannot allocate memory/i;

export const isFatalImageDecodeError = (error: unknown): boolean => {
  if (error instanceof TypeError || error instanceof RangeError || error instanceof ReferenceError)
    return true;
  if (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOMEM')
    return true;
  return error instanceof Error && OOM_MESSAGE_PATTERN.test(error.message);
};

export const generateThumbnail = async (
  buffer: Buffer,
): Promise<{ thumbnailWebp: string; width: number; height: number }> => {
  let meta: sharp.Metadata;
  try {
    meta = await sharp(buffer).metadata();
  } catch (error) {
    if (isFatalImageDecodeError(error)) throw error;
    throw new NonRetriableEnrichmentError('Failed to decode thumbnail source', { cause: error });
  }

  if (meta.width == null || meta.height == null || meta.width <= 0 || meta.height <= 0)
    throw new NonRetriableEnrichmentError('Thumbnail source has no raster dimensions');
  const w = meta.width;
  const h = meta.height;

  // Compute max long edge that keeps w*h ≤ THUMBNAIL_MAX_PIXELS.
  // For aspect ratio r = longEdge/shortEdge:
  //   shortEdge = longEdge / r, so longEdge * (longEdge / r) ≤ budget
  //   → longEdge ≤ sqrt(budget * r)
  const longEdge = Math.max(w, h);
  const shortEdge = Math.min(w, h);
  const ratio = longEdge / shortEdge;
  const maxLongEdge = Math.floor(Math.sqrt(THUMBNAIL_MAX_PIXELS * ratio));

  try {
    const webp = await sharp(buffer)
      .resize(maxLongEdge, maxLongEdge, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 80 })
      .toBuffer();
    return { thumbnailWebp: webp.toString('base64'), width: w, height: h };
  } catch (error) {
    if (isFatalImageDecodeError(error)) throw error;
    throw new NonRetriableEnrichmentError('Failed to decode thumbnail source', { cause: error });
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
