import type { AgentTurnHooks } from '@cahciua/contracts';
import { formatToolResultText } from '@cahciua/llm';
import type { ToolResult } from '@cahciua/llm';

export const reportToolCallOutcome = (
  hooks: AgentTurnHooks,
  params: {
    requestedAtMs: number;
    callId: string;
    name: string;
    args: string;
    result: ToolResult;
  },
): void => {
  if (params.name === 'send_message') {
    hooks.onSendMessageCompleted(params.result.requiresFollowUp);
    return;
  }
  hooks.onToolCall({
    requestedAtMs: params.requestedAtMs,
    callId: params.callId,
    name: params.name,
    args: params.args,
    result: formatToolResultText(params.result.payload),
  });
};
