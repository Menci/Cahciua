import { jsonrepair, JSONRepairError } from 'jsonrepair';
import { type Sharp } from 'sharp';

import type { ChatCompletionsContentPart, ResponsesInputContent } from './chat-types';
import type { ConversationEntry, Extra, ExtraSource, ImagePart, InputPart, ToolResult } from './types';

/**
 * Normalize a raw tool-call args string coming off the wire. LLMs occasionally
 * emit malformed JSON (unquoted keys, trailing commas, empty payloads for
 * no-arg tools). We run it through jsonrepair so the IR always carries a
 * parseable JSON object — replay back to the LLM then sends the repaired
 * version. Final fallback to `{}` covers the case where repair itself fails
 * (e.g. truly empty string for a no-arg tool).
 */
export const repairToolArgs = (raw: string): string => {
  let repaired: string;
  try {
    repaired = jsonrepair(raw);
  } catch (err) {
    if (err instanceof JSONRepairError) return '{}';
    throw err;
  }
  try {
    JSON.parse(repaired);
    return repaired;
  } catch {
    return '{}';
  }
};

/** Capture `obj` keys outside `coreKeys` into `Extra.fields` so unknown
 *  provider extensions round-trip without being mistaken for modeled fields. */
export const pickExtra = <S extends ExtraSource>(
  source: S,
  obj: object,
  coreKeys: ReadonlySet<string>,
): Extra<S> | undefined => {
  const fields = Object.fromEntries(
    Object.entries(obj).filter(([k]) => !coreKeys.has(k)),
  );
  return Object.keys(fields).length > 0 ? { source, fields } : undefined;
};

/**
 * Merge same-source `extra.fields` under `core` so archived provider extensions
 * round-trip, but modeled core fields always win. Extras from a different
 * source are dropped.
 */
export const applyExtra = <T extends Record<string, unknown>>(
  extra: Extra | undefined,
  source: ExtraSource,
  core: T,
): T & Record<string, unknown> => {
  const extraFields = extra?.source === source ? extra.fields : {};
  return { ...extraFields, ...core };
};

export const requireImageFormat = (format: string | undefined): string => {
  if (format === undefined) throw new Error('Image has no recognizable format');
  return format;
};

export const assertSystemTextOnly = (msg: { role: string; parts: { kind: string }[] }): void => {
  if (msg.role === 'system' && msg.parts.some(p => p.kind !== 'text')) {
    throw new Error('System message parts must be text');
  }
};

interface EncodedImage {
  buf: Buffer;
  format: string;
}

const MAX_EDGE: Record<'low' | 'high', number> = { low: 512, high: 1024 };

const encodeCache = new WeakMap<Sharp, Map<'low' | 'high', Promise<EncodedImage>>>();

export const sharpToEncoded = (part: ImagePart): Promise<EncodedImage> => {
  const detail = part.detail ?? 'high';
  let perImage = encodeCache.get(part.image);
  if (perImage === undefined) {
    perImage = new Map();
    encodeCache.set(part.image, perImage);
  }
  const cached = perImage.get(detail);
  if (cached !== undefined) return cached;
  const promise = (async (): Promise<EncodedImage> => {
    const resized = part.image.clone().resize({
      width: MAX_EDGE[detail],
      height: MAX_EDGE[detail],
      fit: 'inside',
      withoutEnlargement: true,
    });
    const [buf, meta] = await Promise.all([resized.toBuffer(), resized.metadata()]);
    return { buf, format: requireImageFormat(meta.format) };
  })();
  perImage.set(detail, promise);
  return promise;
};

export const sharpToDataUrl = async (part: ImagePart): Promise<string> => {
  const { buf, format } = await sharpToEncoded(part);
  return `data:image/${format};base64,${buf.toString('base64')}`;
};

/**
 * Convert an InputPart to a Responses content block.
 */
export const inputPartToResponsesContent = async (part: InputPart): Promise<ResponsesInputContent> => {
  if (part.kind === 'text') {
    return { type: 'input_text', text: part.text };
  }
  return {
    type: 'input_image',
    image_url: await sharpToDataUrl(part),
    detail: part.detail ?? 'auto',
  };
};

/**
 * Convert an InputPart to a Chat Completions content part.
 * Chat Completions uses `{type:'text'}` and `{type:'image_url', image_url:{url,detail}}`.
 */
export const extractAssistantText = (entries: ConversationEntry[]): string =>
  entries.flatMap(entry => {
    if (entry.kind !== 'message' || entry.role !== 'assistant') return [];
    return entry.parts.flatMap(part => {
      if (part.kind === 'text') return [part.text];
      if (part.kind === 'textGroup') return part.content.map(item => item.text);
      return [];
    });
  }).join('');

export const formatToolResultText = (payload: ToolResult['payload']): string => {
  if (typeof payload === 'string') return payload;
  const texts: string[] = [];
  let images = 0;
  for (const part of payload) {
    if (part.kind === 'text') texts.push(part.text);
    else images++;
  }
  let out = texts.join('\n');
  if (images > 0) out += `${out ? '\n' : ''}[${images} image${images > 1 ? 's' : ''} attached]`;
  return out;
};

export const inputPartToChatContent = async (part: InputPart): Promise<ChatCompletionsContentPart> => {
  if (part.kind === 'text') {
    return { type: 'text', text: part.text };
  }
  return {
    type: 'image_url',
    image_url: { url: await sharpToDataUrl(part), detail: part.detail ?? 'auto' },
  };
};
