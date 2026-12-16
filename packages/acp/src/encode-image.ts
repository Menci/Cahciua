import { flattenPromptEnvelope, ProviderError } from '@cahciua/contracts';
import type { ContentPart, ModelImagesConfig, PromptEnvelope } from '@cahciua/contracts';
import sharp from 'sharp';

export type AcpContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data: string };

const PASSTHROUGH_MIME_TYPES = new Set(['image/png', 'image/jpeg']);

export const encodeImageForAcp = async (
  data: Buffer,
  mimeType: string,
  images?: ModelImagesConfig<'jpeg' | 'png'>,
): Promise<{ mimeType: string; data: string }> => {
  const lower = mimeType.toLowerCase();
  const targetFormat = images?.format;
  const quality = images?.quality;

  if (targetFormat === 'jpeg') {
    if ((lower === 'image/jpeg' || lower === 'image/jpg') && quality === undefined)
      return { mimeType: 'image/jpeg', data: data.toString('base64') };
    try {
      const jpeg = await sharp(data)
        .flatten({ background: '#ffffff' })
        .jpeg(quality !== undefined ? { quality } : {})
        .toBuffer();
      return { mimeType: 'image/jpeg', data: jpeg.toString('base64') };
    } catch (error) {
      throw new ProviderError(
        'payload_rejected',
        `Failed to encode image (${mimeType} -> jpeg) for ACP: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }

  if (targetFormat === 'png') {
    if (lower === 'image/png')
      return { mimeType: 'image/png', data: data.toString('base64') };
  } else if (targetFormat === undefined && PASSTHROUGH_MIME_TYPES.has(lower)) {
    return { mimeType: lower, data: data.toString('base64') };
  }

  try {
    const png = await sharp(data).png().toBuffer();
    return { mimeType: 'image/png', data: png.toString('base64') };
  } catch (error) {
    throw new ProviderError(
      'payload_rejected',
      `Failed to encode image (${mimeType}) for ACP: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
};

export const encodePromptForAcp = async (
  envelope: PromptEnvelope,
  maxPromptBytes: number,
  images?: ModelImagesConfig<'jpeg' | 'png'>,
): Promise<AcpContentBlock[]> => {
  const parts = flattenPromptEnvelope(envelope);
  const blocks: AcpContentBlock[] = [];
  let textBytes = 0;

  for (const part of parts) {
    if (part.kind === 'text') {
      textBytes += Buffer.byteLength(part.text, 'utf8');
      if (textBytes > maxPromptBytes) {
        throw new ProviderError(
          'context_overflow',
          `ACP prompt text (${textBytes} bytes) exceeds limit (${maxPromptBytes} bytes)`,
        );
      }
      blocks.push({ type: 'text', text: part.text });
    } else {
      const encoded = await encodeImageForAcp(part.data, part.mimeType, images);
      blocks.push({ type: 'image', mimeType: encoded.mimeType, data: encoded.data });
    }
  }

  return blocks.length > 0 ? blocks : [{ type: 'text', text: '' }];
};

export const encodePartsForMcp = async (
  parts: readonly ContentPart[],
  images?: ModelImagesConfig<'jpeg' | 'png'>,
): Promise<Array<{ type: 'text'; text: string } | { type: 'image'; mimeType: string; data: string }>> => {
  const blocks: Array<{ type: 'text'; text: string } | { type: 'image'; mimeType: string; data: string }> = [];
  for (const part of parts) {
    if (part.kind === 'text') {
      blocks.push({ type: 'text', text: part.text });
    } else {
      const encoded = await encodeImageForAcp(part.data, part.mimeType, images);
      blocks.push({ type: 'image', mimeType: encoded.mimeType, data: encoded.data });
    }
  }
  return blocks.length > 0 ? blocks : [{ type: 'text', text: '' }];
};
