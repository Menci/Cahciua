import type { ImageDescriber } from '@cahciua/contracts';
import type { InputPart } from '@cahciua/llm';

import { formatImageDescriptionText } from '../context';
import type { ExecutedToolResult } from '../tools';

interface SessionImageBudget {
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
    text: formatImageDescriptionText(await budget.describeImage({
      buffer: slot.part.data,
      ...(slot.part.detail ? { detail: slot.part.detail } : {}),
    })),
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
