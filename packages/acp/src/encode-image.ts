import { flattenPromptEnvelope, ProviderError } from '@cahciua/contracts';
import type { ContentPart, ModelImagesConfig, PromptEnvelope } from '@cahciua/contracts';
import { encodeContentImages, encodePromptImages } from '@cahciua/media';

export type AcpContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data: string };

const ACP_IMAGE_FALLBACK = {
  passthroughFormats: ['png', 'jpeg'] as const,
  fallbackFormat: 'png' as const,
};

export const encodePromptForAcp = async (
  envelope: PromptEnvelope,
  maxPromptBytes: number,
  images?: ModelImagesConfig<'jpeg' | 'png'>,
): Promise<AcpContentBlock[]> => {
  const prepared = await encodePromptImages(envelope, images, ACP_IMAGE_FALLBACK);
  const parts = flattenPromptEnvelope(prepared);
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
      blocks.push({ type: 'image', mimeType: part.mimeType, data: part.data.toString('base64') });
    }
  }

  return blocks.length > 0 ? blocks : [{ type: 'text', text: '' }];
};

export const encodePartsForMcp = async (
  parts: readonly ContentPart[],
  images?: ModelImagesConfig<'jpeg' | 'png'>,
): Promise<AcpContentBlock[]> => {
  const prepared = await encodeContentImages(parts, images, ACP_IMAGE_FALLBACK);
  const blocks: AcpContentBlock[] = prepared.map(part => (
    part.kind === 'text'
      ? { type: 'text', text: part.text }
      : { type: 'image', mimeType: part.mimeType, data: part.data.toString('base64') }
  ));
  return blocks.length > 0 ? blocks : [{ type: 'text', text: '' }];
};
