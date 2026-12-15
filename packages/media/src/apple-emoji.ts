import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import sharp from 'sharp';

interface EmojiDatasourceVariant {
  readonly unified: string;
  readonly non_qualified?: string | null;
  readonly sheet_x: number;
  readonly sheet_y: number;
  readonly has_img_apple?: boolean;
}

interface EmojiDatasourceEntry extends EmojiDatasourceVariant {
  readonly skin_variations?: Record<string, EmojiDatasourceVariant>;
}

interface SheetCoord {
  readonly x: number;
  readonly y: number;
}

type InlineTextPart =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'emoji'; readonly grapheme: string };

// `emoji-datasource-apple` 64px spritesheet geometry: 64x64 glyph with 1px padding on each side.
const SHEET_GLYPH_SIZE = 64;
const SHEET_CELL_STRIDE = 66;
const SHEET_CELL_OFFSET = 1;
const MAX_EMOJI_PNG_CACHE = 512;

const graphemeSegmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
const mediaRequire = createRequire(import.meta.url);

let cachedIndex: {
  readonly coords: ReadonlyMap<string, SheetCoord>;
  readonly sheetPng: Buffer;
} | null = null;

const emojiPngCache = new Map<string, Buffer>();

const toCodepointKey = (grapheme: string): string =>
  [...grapheme]
    .map(ch => ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0'))
    .join('-');

const stripVariationSelector = (codepointKey: string): string =>
  codepointKey.split('-').filter(part => part !== 'FE0F').join('-');

const loadEmojiIndex = (): { readonly coords: ReadonlyMap<string, SheetCoord>; readonly sheetPng: Buffer } => {
  if (cachedIndex) return cachedIndex;

  const dataPath = mediaRequire.resolve('emoji-datasource-apple/emoji.json');
  const sheetPath = mediaRequire.resolve('emoji-datasource-apple/img/apple/sheets/64.png');
  const rawEntries = JSON.parse(readFileSync(dataPath, 'utf-8')) as EmojiDatasourceEntry[];
  const coords = new Map<string, SheetCoord>();

  const register = (code: string | null | undefined, x: number, y: number): void => {
    if (!code) return;
    const upper = code.toUpperCase();
    if (!coords.has(upper)) coords.set(upper, { x, y });
    const stripped = stripVariationSelector(upper);
    if (stripped.length > 0 && !coords.has(stripped)) coords.set(stripped, { x, y });
  };

  for (const entry of rawEntries) {
    if (entry.has_img_apple !== false) {
      register(entry.unified, entry.sheet_x, entry.sheet_y);
      register(entry.non_qualified, entry.sheet_x, entry.sheet_y);
    }
    if (entry.skin_variations) {
      for (const variant of Object.values(entry.skin_variations)) {
        if (variant.has_img_apple !== false) {
          register(variant.unified, variant.sheet_x, variant.sheet_y);
          register(variant.non_qualified, variant.sheet_x, variant.sheet_y);
        }
      }
    }
  }

  cachedIndex = { coords, sheetPng: readFileSync(sheetPath) };
  return cachedIndex;
};

const lookupCoord = (grapheme: string): SheetCoord | undefined => {
  const { coords } = loadEmojiIndex();
  const full = toCodepointKey(grapheme);
  return coords.get(full) ?? coords.get(stripVariationSelector(full));
};

export const extractFirstEmojiGrapheme = (raw?: string): string | undefined => {
  if (!raw) return undefined;
  for (const { segment } of graphemeSegmenter.segment(raw.trim())) {
    if (segment.trim().length > 0) return segment;
  }
  return undefined;
};

export const splitTextAndAppleEmojis = (text: string): InlineTextPart[] => {
  const parts: InlineTextPart[] = [];
  for (const { segment } of graphemeSegmenter.segment(text)) {
    if (lookupCoord(segment) !== undefined) {
      parts.push({ kind: 'emoji', grapheme: segment });
      continue;
    }
    const prev = parts.at(-1);
    if (prev?.kind === 'text')
      parts[parts.length - 1] = { kind: 'text', text: prev.text + segment };
    else
      parts.push({ kind: 'text', text: segment });
  }
  return parts;
};

export const renderAppleEmojiPng = async (grapheme: string, size: number): Promise<Buffer | null> => {
  const key = `${toCodepointKey(grapheme)}@${size}`;
  const cached = emojiPngCache.get(key);
  if (cached) return cached;

  const coord = lookupCoord(grapheme);
  if (!coord) return null;

  const { sheetPng } = loadEmojiIndex();
  const left = coord.x * SHEET_CELL_STRIDE + SHEET_CELL_OFFSET;
  const top = coord.y * SHEET_CELL_STRIDE + SHEET_CELL_OFFSET;
  const png = await sharp(sheetPng)
    .extract({ left, top, width: SHEET_GLYPH_SIZE, height: SHEET_GLYPH_SIZE })
    .resize(size, size, { fit: 'contain' })
    .png()
    .toBuffer();

  if (emojiPngCache.size >= MAX_EMOJI_PNG_CACHE) {
    const oldest = emojiPngCache.keys().next().value;
    if (oldest !== undefined) emojiPngCache.delete(oldest);
  }
  emojiPngCache.set(key, png);
  return png;
};
