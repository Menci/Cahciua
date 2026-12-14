import type { ContextPiece, ContextSegment } from '@cahciua/contracts';
import type { InputPart } from '@cahciua/llm';

import { buildFlattenedPieces } from './format';

export const pieceToInputPart = (piece: ContextPiece): InputPart =>
  piece.type === 'text'
    ? { kind: 'text', text: piece.text }
    : { kind: 'image', data: piece.data, mimeType: piece.mimeType, detail: 'low' };

export const buildFlattenedParts = (
  segments: readonly ContextSegment[],
  maxTokens: number,
  summary?: string,
): InputPart[] | null => {
  const pieces = buildFlattenedPieces(segments, maxTokens, summary);
  return pieces ? pieces.map(pieceToInputPart) : null;
};
