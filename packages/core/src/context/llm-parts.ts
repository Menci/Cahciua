import type { ContextPiece } from '@cahciua/contracts';
import type { InputPart } from '@cahciua/llm';

export const pieceToInputPart = (piece: ContextPiece): InputPart =>
  piece.type === 'text'
    ? { kind: 'text', text: piece.text }
    : { kind: 'image', data: piece.data, mimeType: piece.mimeType, detail: piece.detail ?? 'low' };

export const inputPartToPiece = (part: InputPart): ContextPiece =>
  part.kind === 'text'
    ? { type: 'text', text: part.text }
    : { type: 'image', data: part.data, mimeType: part.mimeType, ...(part.detail ? { detail: part.detail } : {}) };
