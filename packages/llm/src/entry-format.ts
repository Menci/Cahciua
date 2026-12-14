import type { NativeEntry } from './types';

export const DEFAULT_ENTRY_TEXT_MAX_CHARS = 4_000;

export const truncateMiddle = (text: string, maxChars: number): string => {
  if (text.length <= maxChars) return text;
  const half = Math.floor(maxChars / 2);
  return `${text.slice(0, half)}\n... [truncated ${text.length - maxChars} chars] ...\n${text.slice(-half)}`;
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export const extractContentBlocksText = (
  content: unknown,
  textTypes: ReadonlySet<string>,
  imageTypes: ReadonlySet<string>,
): string => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === 'string') {
      if (block) parts.push(block);
    } else if (isRecord(block)) {
      if (typeof block.type === 'string' && textTypes.has(block.type) && typeof block.text === 'string' && block.text)
        parts.push(block.text);
      else if (typeof block.type === 'string' && imageTypes.has(block.type))
        parts.push('[image]');
    }
  }
  return parts.join('\n');
};

export const formatEntryList = (
  entries: readonly NativeEntry[],
  formatEntry: (entry: NativeEntry, maxEntryChars: number) => string,
  options?: { maxEntryChars?: number; maxTotalChars?: number },
): string => {
  const maxEntryChars = options?.maxEntryChars ?? DEFAULT_ENTRY_TEXT_MAX_CHARS;
  const joined = entries
    .map(entry => formatEntry(entry, maxEntryChars))
    .filter(line => line.length > 0)
    .join('\n\n');
  return options?.maxTotalChars !== undefined
    ? truncateMiddle(joined, options.maxTotalChars)
    : joined;
};
