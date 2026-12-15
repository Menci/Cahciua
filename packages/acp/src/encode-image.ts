import { flattenPromptEnvelope, ProviderError } from '@cahciua/contracts';
import type { ContentPart, PromptEnvelope } from '@cahciua/contracts';
import sharp from 'sharp';

export type AcpContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data: string };

const PASSTHROUGH_MIME_TYPES = new Set(['image/png', 'image/jpeg']);

export const encodeImageForAcp = async (
  data: Buffer,
  mimeType: string,
): Promise<{ mimeType: string; data: string }> => {
  if (PASSTHROUGH_MIME_TYPES.has(mimeType))
    return { mimeType, data: data.toString('base64') };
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
      const encoded = await encodeImageForAcp(part.data, part.mimeType);
      blocks.push({ type: 'image', mimeType: encoded.mimeType, data: encoded.data });
    }
  }

  return blocks.length > 0 ? blocks : [{ type: 'text', text: '' }];
};

export const encodePartsForMcp = async (
  parts: readonly ContentPart[],
): Promise<Array<{ type: 'text'; text: string } | { type: 'image'; mimeType: string; data: string }>> => {
  const blocks: Array<{ type: 'text'; text: string } | { type: 'image'; mimeType: string; data: string }> = [];
  for (const part of parts) {
    if (part.kind === 'text') {
      blocks.push({ type: 'text', text: part.text });
    } else {
      const encoded = await encodeImageForAcp(part.data, part.mimeType);
      blocks.push({ type: 'image', mimeType: encoded.mimeType, data: encoded.data });
    }
  }
  return blocks.length > 0 ? blocks : [{ type: 'text', text: '' }];
};
