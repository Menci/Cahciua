import type { AgentTurnHooks } from '@cahciua/contracts';

import type { ExecutedToolResult } from '../tools';

const formatToolResultText = (payload: ExecutedToolResult['payload']): string =>
  typeof payload === 'string'
    ? payload
    : payload.map(part => (part.kind === 'text' ? part.text : '[image]')).join('\n');

export const reportToolCallOutcome = (
  hooks: AgentTurnHooks,
  params: {
    requestedAtMs: number;
    callId: string;
    name: string;
    args: string;
    result: ExecutedToolResult;
  },
): void => {
  if (params.name === 'send_message') {
    hooks.onSendMessageCompleted?.(params.result.requiresFollowUp);
    return;
  }
  if (!hooks.onToolCall) return;
  hooks.onToolCall({
    requestedAtMs: params.requestedAtMs,
    callId: params.callId,
    name: params.name,
    args: params.args,
    result: formatToolResultText(params.result.payload),
  });
};
