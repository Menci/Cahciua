import type { AgentTurnHooks, ToolCallResultPart } from '@cahciua/contracts';
import { generateThumbnail } from '@cahciua/media';

import type { ExecutedToolResult } from '../tools';

const serializeToolResultParts = async (
  payload: ExecutedToolResult['payload'],
): Promise<ToolCallResultPart[]> => {
  if (typeof payload === 'string')
    return [{ type: 'text', text: payload }];
  const parts: ToolCallResultPart[] = [];
  for (const part of payload) {
    if (part.kind === 'text') {
      parts.push({ type: 'text', text: part.text });
    } else {
      const { thumbnailWebp } = await generateThumbnail(part.data);
      parts.push({ type: 'image', thumbnailWebp });
    }
  }
  return parts;
};

export const reportToolCallOutcome = async (
  hooks: AgentTurnHooks,
  params: {
    requestedAtMs: number;
    callId: string;
    name: string;
    args: string;
    result: ExecutedToolResult;
  },
): Promise<void> => {
  hooks.onToolCompleted?.(params.result.requiresFollowUp);
  if (params.name === 'send_message') return;
  if (!hooks.onToolCall) return;
  const result = await serializeToolResultParts(params.result.payload);
  hooks.onToolCall({
    requestedAtMs: params.requestedAtMs,
    callId: params.callId,
    name: params.name,
    args: params.args,
    result,
  });
};
