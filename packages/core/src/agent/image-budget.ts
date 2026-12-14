import type { ContextPiece, ImageDescriber } from '@cahciua/contracts';
import type { InputPart } from '@cahciua/llm';

import { formatImageDescriptionText } from '../context';
import type { ExecutedToolResult } from '../tools';

export interface SessionImageBudget {
  maxImagesAllowed: number;
  describeImage: ImageDescriber;
}

export const resolveSessionImageBudget = (params: {
  chatId: string;
  endpointLabel: string;
  maxImagesAllowed: number | undefined;
  describeImage: ImageDescriber | undefined;
}): SessionImageBudget | undefined => {
  if (params.maxImagesAllowed === undefined) return undefined;
  if (!params.describeImage) {
    throw new Error(
      `Chat ${params.chatId}: describeImage is required when ${params.endpointLabel} sets maxImagesAllowed=${params.maxImagesAllowed}`,
    );
  }
  return { maxImagesAllowed: params.maxImagesAllowed, describeImage: params.describeImage };
};

export const remainingImageBudget = (
  budget: SessionImageBudget | undefined,
  usedImages: number,
): SessionImageBudget | undefined =>
  budget
    ? { maxImagesAllowed: Math.max(0, budget.maxImagesAllowed - usedImages), describeImage: budget.describeImage }
    : undefined;

export const countImageParts = (parts: readonly InputPart[]): number => {
  let count = 0;
  for (const part of parts) {
    if (part.kind === 'image') count++;
  }
  return count;
};

const describeImagePart = async (
  part: Extract<InputPart, { kind: 'image' }>,
  describeImage: ImageDescriber,
): Promise<string> =>
  formatImageDescriptionText(await describeImage({
    buffer: part.data,
    ...(part.detail ? { detail: part.detail } : {}),
  }));

/**
 * Caps native image blocks inside a chronological `ContextPiece[]` turn input
 * by downgrading the oldest overflowing images before ACP block encoding.
 */
export const enforceContextPiecesImageBudget = async (
  pieces: readonly ContextPiece[],
  budget?: SessionImageBudget,
): Promise<{ pieces: ContextPiece[]; keptImages: number }> => {
  const imageSlots: Array<{ index: number; data: Buffer }> = [];
  for (const [index, piece] of pieces.entries()) {
    if (piece.type === 'image') imageSlots.push({ index, data: piece.data });
  }
  if (!budget || imageSlots.length <= budget.maxImagesAllowed)
    return { pieces: [...pieces], keptImages: imageSlots.length };

  const toDowngrade = imageSlots.slice(0, imageSlots.length - budget.maxImagesAllowed);
  const downgraded = await Promise.all(toDowngrade.map(async slot => ({
    index: slot.index,
    text: formatImageDescriptionText(await budget.describeImage({ buffer: slot.data })),
  })));

  const nextPieces = [...pieces];
  for (const { index, text } of downgraded)
    nextPieces[index] = { type: 'text', text };
  return { pieces: nextPieces, keptImages: budget.maxImagesAllowed };
};

/**
 * Caps native image blocks inside a chronological `InputPart[]` turn input
 * (seed or warm delta) by downgrading the oldest overflowing images before wire
 * serialization. `ChatSession` keeps inputs within budget on the normal path;
 * this preserves the hard limit when a session is driven directly.
 */
export const enforceInputPartsImageBudget = async (
  parts: readonly InputPart[],
  budget?: SessionImageBudget,
): Promise<{ parts: InputPart[]; keptImages: number }> => {
  const imageSlots: Array<{ index: number; part: Extract<InputPart, { kind: 'image' }> }> = [];
  for (const [index, part] of parts.entries()) {
    if (part.kind === 'image') imageSlots.push({ index, part });
  }
  if (!budget || imageSlots.length <= budget.maxImagesAllowed)
    return { parts: [...parts], keptImages: imageSlots.length };

  const toDowngrade = imageSlots.slice(0, imageSlots.length - budget.maxImagesAllowed);
  const downgraded = await Promise.all(toDowngrade.map(async slot => ({
    index: slot.index,
    text: await describeImagePart(slot.part, budget.describeImage),
  })));

  const nextParts = [...parts];
  for (const { index, text } of downgraded)
    nextParts[index] = { kind: 'text', text };
  return { parts: nextParts, keptImages: budget.maxImagesAllowed };
};

interface ToolImageSlot {
  resultIdx: number;
  result: ExecutedToolResult;
  payload: readonly InputPart[];
  partIdx: number;
  part: Extract<InputPart, { kind: 'image' }>;
}

/**
 * Keeps the first `budget.maxImagesAllowed` native images across `results` in
 * call order and downgrades trailing overflow before protocol serialization so
 * downgraded tool results stay plain text.
 */
export const enforceToolResultsImageBudget = async (
  results: readonly ExecutedToolResult[],
  budget?: SessionImageBudget,
): Promise<{ results: ExecutedToolResult[]; keptImages: number }> => {
  const slots: ToolImageSlot[] = [];
  for (const [resultIdx, result] of results.entries()) {
    const { payload } = result;
    if (!Array.isArray(payload)) continue;
    for (const [partIdx, part] of payload.entries()) {
      if (part.kind === 'image') slots.push({ resultIdx, result, payload, partIdx, part });
    }
  }
  if (!budget || slots.length <= budget.maxImagesAllowed)
    return { results: [...results], keptImages: slots.length };

  const toDowngrade = slots.slice(budget.maxImagesAllowed);
  const downgraded = await Promise.all(toDowngrade.map(async slot => ({
    slot,
    text: await describeImagePart(slot.part, budget.describeImage),
  })));

  const nextResults = [...results];
  const clonedPayloads = new Map<number, InputPart[]>();
  for (const { slot, text } of downgraded) {
    let payload = clonedPayloads.get(slot.resultIdx);
    if (!payload) {
      payload = [...slot.payload];
      clonedPayloads.set(slot.resultIdx, payload);
      nextResults[slot.resultIdx] = { ...slot.result, payload };
    }
    payload[slot.partIdx] = { kind: 'text', text };
  }

  return { results: nextResults, keptImages: budget.maxImagesAllowed };
};
