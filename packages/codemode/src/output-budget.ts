import type { CodemodeOutputItem } from './types';

export const DEFAULT_MAX_OUTPUT_TOKENS = 10_000;
const DEFAULT_MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_AUDIO_BYTES = 8 * 1024 * 1024;
const AUDIO_BYTES_PER_TOKEN = 256;

const defaultEstimateTokens = (text: string): number =>
  Math.ceil(Buffer.byteLength(text, 'utf8') / 4);

const estimateAudioTokens = (data: Buffer): number =>
  Math.max(1, Math.ceil(data.byteLength / AUDIO_BYTES_PER_TOKEN));

const sliceSafePrefix = (text: string, maxChars: number): string => {
  if (maxChars <= 0) return '';
  if (maxChars >= text.length) return text;
  let end = maxChars;
  const code = text.charCodeAt(end - 1);
  // Avoid cutting in the middle of a UTF-16 surrogate pair.
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
};

const sliceSafeSuffix = (text: string, maxChars: number): string => {
  if (maxChars <= 0) return '';
  if (maxChars >= text.length) return text;
  let start = text.length - maxChars;
  const code = text.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff) start += 1;
  return text.slice(start);
};

const truncateHeadTailToBudget = (
  text: string,
  budgetTokens: number,
  estimate: (t: string) => number,
): string => {
  const origTokens = estimate(text);
  if (origTokens <= budgetTokens) return text;
  const lines = text.split('\n').length;
  const header = `Warning: truncated output (original token count: ${origTokens})\nTotal output lines: ${lines}\n\n`;
  if (budgetTokens <= 0) {
    return `[omitted text (${origTokens} tokens; budget 0)]`;
  }
  const omittedTokens = Math.max(1, origTokens - budgetTokens);
  const middle = `\n…${omittedTokens} tokens truncated…\n`;
  const overheadTokens = estimate(header) + estimate(middle);
  const bodyBudget = Math.max(0, budgetTokens - overheadTokens);
  if (bodyBudget === 0) {
    return `${header}…${origTokens} tokens truncated…`;
  }
  const ratio = bodyBudget / Math.max(1, origTokens);
  const maxBodyChars = Math.max(0, Math.floor(text.length * ratio * 0.92));
  const headChars = Math.floor(maxBodyChars / 2);
  const tailChars = maxBodyChars - headChars;
  return `${header}${sliceSafePrefix(text, headChars)}${middle}${sliceSafeSuffix(text, tailChars)}`;
};

export interface OutputBudgetOptions {
  readonly maxOutputTokens: number;
  readonly estimateTokens?: (text: string) => number;
  readonly maxImageBytes?: number;
  readonly maxAudioBytes?: number;
}

/**
 * Applies a bounded token budget to text and audio items while keeping images
 * indivisible and never dropping trailing media items when text hits its cap.
 * Preserves separate text items verbatim when the entire sequence fits in budget.
 */
export const applyOutputTokenBudget = (
  items: readonly CodemodeOutputItem[],
  options: OutputBudgetOptions,
): CodemodeOutputItem[] => {
  const estimate = options.estimateTokens ?? defaultEstimateTokens;
  const maxTokens = Math.max(0, Math.floor(options.maxOutputTokens));
  const maxImageBytes = options.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES;
  const maxAudioBytes = options.maxAudioBytes ?? DEFAULT_MAX_AUDIO_BYTES;

  // Fast path: if all items fit within token & media budgets, preserve exact item boundaries.
  let totalTokens = 0;
  let totalImageBytes = 0;
  let totalAudioBytes = 0;
  for (const item of items) {
    if (item.kind === 'text') totalTokens += estimate(item.text);
    else if (item.kind === 'image') totalImageBytes += item.data.byteLength;
    else {
      totalAudioBytes += item.data.byteLength;
      totalTokens += estimateAudioTokens(item.data);
    }
  }
  if (totalTokens <= maxTokens && totalImageBytes <= maxImageBytes && totalAudioBytes <= maxAudioBytes) {
    return [...items];
  }

  let usedTokens = 0;
  let usedImageBytes = 0;
  let usedAudioBytes = 0;
  let omittedTextItems = 0;
  let omittedImages = 0;
  let omittedAudio = 0;
  const result: CodemodeOutputItem[] = [];

  // When text-only output overflows, join with '\n' and apply single head+tail truncation like Codex.
  const isTextOnly = items.every(item => item.kind === 'text');
  if (isTextOnly) {
    const joined = items.map(item => (item as Extract<CodemodeOutputItem, { kind: 'text' }>).text).join('\n');
    return [{ kind: 'text', text: truncateHeadTailToBudget(joined, maxTokens, estimate) }];
  }

  for (const item of items) {
    if (item.kind === 'image') {
      if (usedImageBytes + item.data.byteLength <= maxImageBytes) {
        usedImageBytes += item.data.byteLength;
        result.push(item);
      } else {
        omittedImages += 1;
      }
      continue;
    }

    if (item.kind === 'audio') {
      const audioTok = estimateAudioTokens(item.data);
      if (usedAudioBytes + item.data.byteLength <= maxAudioBytes && usedTokens + audioTok <= maxTokens) {
        usedAudioBytes += item.data.byteLength;
        usedTokens += audioTok;
        result.push(item);
      } else {
        omittedAudio += 1;
      }
      continue;
    }

    const remaining = maxTokens - usedTokens;
    if (remaining <= 0) {
      omittedTextItems += 1;
      continue;
    }
    const itemTokens = estimate(item.text);
    if (itemTokens <= remaining) {
      usedTokens += itemTokens;
      result.push(item);
    } else {
      result.push({ kind: 'text', text: truncateHeadTailToBudget(item.text, remaining, estimate) });
      usedTokens = maxTokens;
    }
  }

  const notices: string[] = [];
  if (omittedTextItems > 0) notices.push(`${omittedTextItems} text item(s)`);
  if (omittedImages > 0) notices.push(`${omittedImages} image(s)`);
  if (omittedAudio > 0) notices.push(`${omittedAudio} audio item(s)`);
  if (notices.length > 0) {
    result.push({ kind: 'text', text: `[omitted ${notices.join(', ')} exceeding output budget]` });
  }

  return result;
};
