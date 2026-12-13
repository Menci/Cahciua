import { createCodec } from '@cahciua/llm';
import sharp, { type Sharp } from 'sharp';

interface SharpEncoded {
  base64: string;
  format: string;
}

const isSharp = (v: unknown): v is Sharp =>
  typeof v === 'object' && v !== null
  && typeof (v as { toBuffer?: unknown }).toBuffer === 'function'
  && typeof (v as { metadata?: unknown }).metadata === 'function';

export const entryCodec = createCodec();

entryCodec.register<Sharp, SharpEncoded>({
  tag: 'sharp',
  isApplicable: isSharp,
  serialize: async img => {
    const buf = await img.toBuffer();
    const meta = await sharp(buf).metadata();
    return { base64: buf.toString('base64'), format: meta.format ?? 'png' };
  },
  deserialize: async v => sharp(Buffer.from(v.base64, 'base64')),
});
