import { ProviderError } from '@cahciua/contracts';
import type { ModelImageFormat, ModelImagesConfig } from '@cahciua/contracts';
import sharp from 'sharp';

export interface EncodedOutboundImage {
  readonly format: ModelImageFormat;
  readonly mimeType: 'image/webp' | 'image/jpeg' | 'image/png';
  readonly data: Buffer;
}

export interface EncodeOutboundImageOptions {
  /**
   * Protocol fallback used when `config?.format` is omitted and the input MIME
   * is not in `passthroughFormats` (e.g. Decisions/SystemOne require png/jpeg).
   */
  readonly passthroughFormats?: readonly ModelImageFormat[];
  readonly fallbackFormat?: 'jpeg' | 'png';
  readonly fallbackQuality?: number;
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
