import type { ContextPiece, ContextSegment } from '@cahciua/contracts';
import type { InputMessage, InputPart } from '@cahciua/llm';
import sharp from 'sharp';

import { CHARS_PER_TOKEN, IMAGE_TOKENS } from './format';

export const pieceToInputPart = (piece: ContextPiece): InputPart =>
  piece.type === 'text'
    ? { kind: 'text', text: piece.text }
    : { kind: 'image', image: sharp(piece.data), detail: 'low' };

const partTokens = (part: InputPart): number =>
  part.kind === 'image' ? IMAGE_TOKENS : Math.ceil(part.text.length / CHARS_PER_TOKEN);

/**
 * Flattens context segments into one user InputMessage with one InputPart per
 * piece so Anthropic 1h prompt caching can tag the block before any trailing prompt.
 */
export const buildFlattenedEntries = (
  segments: readonly ContextSegment[],
  maxTokens: number,
  summary?: string,
): InputMessage | null => {
  const kept = segments.flatMap(seg => seg.content.map(pieceToInputPart));
  if (kept.length === 0 && !summary) return null;

  const summaryPart: InputPart | undefined = summary
    ? { kind: 'text', text: `[Conversation summary]\n${summary}` }
    : undefined;

  let total = (summaryPart ? partTokens(summaryPart) : 0)
    + kept.reduce((acc, p) => acc + partTokens(p), 0);
  while (total > maxTokens && kept.length > 1)
    total -= partTokens(kept.shift()!);

  return {
    kind: 'message',
    role: 'user',
    parts: summaryPart ? [summaryPart, ...kept] : kept,
  };
};
