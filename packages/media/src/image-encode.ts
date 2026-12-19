import { ProviderError } from '@cahciua/contracts';
import type { ContentPart, ModelImageFormat, ModelImagesConfig, PromptEnvelope } from '@cahciua/contracts';
import sharp from 'sharp';

export interface EncodedOutboundImage {
  readonly format: ModelImageFormat;
  readonly mimeType: 'image/webp' | 'image/jpeg' | 'image/png';
  readonly data: Buffer;
}

export interface EncodeOutboundImageOptions {
  /**
   * Protocol fallback used when `config?.format` is omitted and the input MIME
   * is not in `passthroughFormats` (e.g. Decisions/SystemOne/ACP require png/jpeg).
   */
  readonly passthroughFormats?: readonly ModelImageFormat[];
  readonly fallbackFormat?: 'jpeg' | 'png';
  readonly fallbackQuality?: number;
}

export interface InspectedImage {
  readonly format?: string;
  readonly width?: number;
  readonly height?: number;
}

export interface InspectedImageDetails {
  readonly format?: string;
  readonly mimeType: string;
  readonly width: number;
  readonly height: number;
  readonly hasAlpha: boolean;
}

export interface PreparedStickerWebp {
  readonly data: Buffer;
  readonly width: number;
  readonly height: number;
}

export interface ResizedWebpImage {
  readonly data: Buffer;
  readonly width?: number;
  readonly height?: number;
}

const MIME_BY_FORMAT: Record<ModelImageFormat, 'image/webp' | 'image/jpeg' | 'image/png'> = {
  webp: 'image/webp',
  jpeg: 'image/jpeg',
  png: 'image/png',
};

const detectFormat = (mimeType: string): ModelImageFormat | null => {
  const lower = mimeType.toLowerCase();
  if (lower === 'image/webp') return 'webp';
  if (lower === 'image/jpeg' || lower === 'image/jpg') return 'jpeg';
  if (lower === 'image/png') return 'png';
  return null;
};

const transcode = async (
  data: Buffer,
  sourceMime: string,
  targetFormat: ModelImageFormat,
  quality?: number,
): Promise<EncodedOutboundImage> => {
  try {
    let encoded: Buffer;
    if (targetFormat === 'jpeg') {
      // Flatten alpha against white so transparent stickers and contact sheets do not render on black.
      encoded = await sharp(data)
        .flatten({ background: '#ffffff' })
        .jpeg(quality !== undefined ? { quality } : {})
        .toBuffer();
    } else if (targetFormat === 'webp') {
      encoded = await sharp(data)
        .webp(quality !== undefined ? { quality } : {})
        .toBuffer();
    } else {
      encoded = await sharp(data).png().toBuffer();
    }
    return {
      format: targetFormat,
      mimeType: MIME_BY_FORMAT[targetFormat],
      data: encoded,
    };
  } catch (error) {
    throw new ProviderError(
      'payload_rejected',
      `Failed to encode outbound image (${sourceMime} -> ${targetFormat}): ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
};

/**
 * Encodes an outbound image according to per-model `images: { format, quality }`
 * configuration (and optional protocol-mandated fallback when `format` is omitted).
 * Returns `null` when the caller should pass the original `(data, mimeType)` through untouched.
 */
export const encodeOutboundImage = async (
  data: Buffer,
  mimeType: string,
  config?: ModelImagesConfig,
  options?: EncodeOutboundImageOptions,
): Promise<EncodedOutboundImage | null> => {
  const inputFormat = detectFormat(mimeType);
  const targetFormat = config?.format;
  const quality = config?.quality;

  if (targetFormat !== undefined) {
    if (inputFormat === targetFormat && (targetFormat === 'png' || quality === undefined))
      return { format: targetFormat, mimeType: MIME_BY_FORMAT[targetFormat], data };
    return await transcode(data, mimeType, targetFormat, quality);
  }

  if (options?.fallbackFormat !== undefined) {
    const allowed = options.passthroughFormats ?? ['png', 'jpeg'];
    if (inputFormat !== null && allowed.includes(inputFormat))
      return { format: inputFormat, mimeType: MIME_BY_FORMAT[inputFormat], data };
    return await transcode(data, mimeType, options.fallbackFormat, options.fallbackQuality);
  }

  return null;
};

/** Encodes every `image` part in a `ContentPart[]` according to model/protocol image settings. */
export const encodeContentImages = async (
  parts: readonly ContentPart[],
  config?: ModelImagesConfig,
  options?: EncodeOutboundImageOptions,
): Promise<ContentPart[]> => {
  if (!config?.format && !options?.fallbackFormat) return [...parts];
  const out: ContentPart[] = [];
  for (const part of parts) {
    if (part.kind === 'text') {
      out.push(part);
      continue;
    }
    const encoded = await encodeOutboundImage(part.data, part.mimeType, config, options);
    out.push(encoded
      ? { ...part, data: encoded.data, mimeType: encoded.mimeType }
      : part);
  }
  return out;
};

/** Encodes every `image` part in a `PromptEnvelope` while preserving `stableGroups` and `volatileTail` structure. */
export const encodePromptImages = async (
  envelope: PromptEnvelope,
  config?: ModelImagesConfig,
  options?: EncodeOutboundImageOptions,
): Promise<PromptEnvelope> => {
  if (!config?.format && !options?.fallbackFormat) return envelope;
  const stableGroups = await Promise.all(
    envelope.stableGroups.map(group => encodeContentImages(group, config, options)),
  );
  const volatileTail = envelope.volatileTail
    ? await encodeContentImages(envelope.volatileTail, config, options)
    : undefined;
  return {
    stableGroups,
    ...(volatileTail ? { volatileTail } : {}),
  };
};

/** Reads intrinsic format and pixel dimensions of an encoded image buffer. */
export const inspectImage = async (data: Buffer): Promise<InspectedImage> => {
  const meta = await sharp(data).metadata();
  return {
    ...(meta.format !== undefined ? { format: meta.format } : {}),
    ...(meta.width !== undefined ? { width: meta.width } : {}),
    ...(meta.height !== undefined ? { height: meta.height } : {}),
  };
};

const formatToMime = (format: string | undefined): string => {
  switch (format?.toLowerCase()) {
  case 'jpeg':
  case 'jpg':
    return 'image/jpeg';
  case 'webp':
    return 'image/webp';
  case 'gif':
    return 'image/gif';
  default:
    return 'image/png';
  }
};

/** Reads pixel dimensions, MIME type, and whether any pixel actually has alpha < 255. */
export const inspectImageWithAlpha = async (
  data: Buffer,
  fallbackMimeType?: string,
): Promise<InspectedImageDetails> => {
  const image = sharp(data);
  const [meta, stats] = await Promise.all([image.metadata(), image.stats()]);
  const width = meta.width ?? 0;
  const height = meta.height ?? 0;
  return {
    ...(meta.format !== undefined ? { format: meta.format } : {}),
    mimeType: meta.format ? formatToMime(meta.format) : (fallbackMimeType ?? 'image/png'),
    width,
    height,
    hasAlpha: Boolean(meta.hasAlpha) && !stats.isOpaque,
  };
};

const TELEGRAM_STICKER_EDGE = 512;
const TELEGRAM_STATIC_STICKER_MAX_BYTES = 512 * 1024;
const STICKER_WEBP_QUALITIES = [90, 82, 72, 60, 48] as const;

/**
 * Normalizes any raster image into Telegram's static sticker spec: WebP with
 * alpha preserved, longest edge strictly 512px (other edge <= 512px), and
 * size <= 512 KiB.
 */
export const prepareTelegramStickerWebp = async (data: Buffer): Promise<PreparedStickerWebp> => {
  const meta = await sharp(data).metadata();
  const swapped = meta.orientation !== undefined && meta.orientation >= 5 && meta.orientation <= 8;
  const srcWidth = swapped ? meta.height : meta.width;
  const srcHeight = swapped ? meta.width : meta.height;
  if (!srcWidth || !srcHeight || srcWidth <= 0 || srcHeight <= 0)
    throw new Error('Cannot convert invalid or empty image into a Telegram sticker.');

  const scale = TELEGRAM_STICKER_EDGE / Math.max(srcWidth, srcHeight);
  const targetWidth = Math.max(1, Math.min(TELEGRAM_STICKER_EDGE, Math.round(srcWidth * scale)));
  const targetHeight = Math.max(1, Math.min(TELEGRAM_STICKER_EDGE, Math.round(srcHeight * scale)));
  const finalWidth = srcWidth >= srcHeight ? TELEGRAM_STICKER_EDGE : targetWidth;
  const finalHeight = srcHeight >= srcWidth ? TELEGRAM_STICKER_EDGE : targetHeight;

  const resizedPipeline = sharp(data)
    .rotate()
    .resize(finalWidth, finalHeight, { fit: 'fill' });

  for (const quality of STICKER_WEBP_QUALITIES) {
    const webp = await resizedPipeline.clone().webp({ quality, alphaQuality: 100 }).toBuffer();
    if (webp.byteLength <= TELEGRAM_STATIC_STICKER_MAX_BYTES)
      return { data: webp, width: finalWidth, height: finalHeight };
  }

  throw new Error(`Converted WebP sticker still exceeds Telegram's ${TELEGRAM_STATIC_STICKER_MAX_BYTES}-byte limit.`);
};

/** Resizes an image to fit within `maxEdge` as WebP while reporting original pixel dimensions. */
export const resizeImageToWebp = async (
  data: Buffer,
  options: { readonly maxEdge: number; readonly quality?: number },
): Promise<ResizedWebpImage> => {
  const meta = await sharp(data).metadata();
  const webp = await sharp(data)
    .resize(options.maxEdge, options.maxEdge, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: options.quality ?? 85 })
    .toBuffer();
  return {
    data: webp,
    ...(meta.width !== undefined ? { width: meta.width } : {}),
    ...(meta.height !== undefined ? { height: meta.height } : {}),
  };
};
