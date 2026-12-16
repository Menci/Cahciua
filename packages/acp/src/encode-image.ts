import { flattenPromptEnvelope, ProviderError } from '@cahciua/contracts';
import type { ContentPart, ModelImagesConfig, PromptEnvelope } from '@cahciua/contracts';
import { encodeOutboundImage } from '@cahciua/media';

export type AcpContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data: string };

const ACP_IMAGE_FALLBACK = {
  passthroughFormats: ['png', 'jpeg'] as const,
  fallbackFormat: 'png' as const,
};

export const encodeImageForAcp = async (
  data: Buffer,
  mimeType: string,
  images?: ModelImagesConfig<'jpeg' | 'png'>,
): Promise<{ mimeType: string; data: string }> => {
  const encoded = await encodeOutboundImage(data, mimeType, images, ACP_IMAGE_FALLBACK);
  if (!encoded || (encoded.format !== 'png' && encoded.format !== 'jpeg'))
    throw new ProviderError('payload_rejected', `ACP requires png or jpeg images, got "${encoded?.format ?? mimeType}"`);
  return { mimeType: encoded.mimeType, data: encoded.data.toString('base64') };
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
