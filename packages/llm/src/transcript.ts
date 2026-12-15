import type { InputPart } from './types';

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const DATA_URL_BASE64_RE = /^data:([^;,]+);base64,([\s\S]+)$/;

const parseDetail = (value: unknown): 'low' | 'high' | undefined =>
  value === 'low' || value === 'high' ? value : undefined;

export const decodeDataUrlImage = (url: string, detail: unknown): InputPart => {
  const match = DATA_URL_BASE64_RE.exec(url);
  if (!match) throw new Error('Persisted image block has invalid base64 data URL');
  const parsedDetail = parseDetail(detail);
  return {
    kind: 'image',
    mimeType: match[1]!,
    data: Buffer.from(match[2]!, 'base64'),
    ...(parsedDetail ? { detail: parsedDetail } : {}),
  };
};

export const extractContentParts = (
  content: unknown,
  decodeBlock: (block: Record<string, unknown>) => InputPart | null,
): InputPart[] => {
  if (typeof content === 'string')
    return content.length > 0 ? [{ kind: 'text', text: content }] : [];
  if (!Array.isArray(content)) return [];
  const parts: InputPart[] = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    const part = decodeBlock(block);
    if (part) parts.push(part);
  }
  return parts;
};
