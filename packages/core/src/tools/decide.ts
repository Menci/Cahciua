import type { ToolCall } from '@cahciua/llm';
import * as v from 'valibot';

import { createTool } from './create-tool';
import type { CahciuaTool } from './types';

const DECIDE_TOOL_NAME = 'decide';

const DecideSchema = v.object({
  should_act: v.pipe(
    v.picklist(['send_message', 'any', 'no_action']),
    v.description(
      '`send_message`: You predict that the chatbot will send at least one message to the chatroom at this turn (optionally alongside reactions or other tool calls).\n'
      + '`any`: You predict that the chatbot will perform an action (such as a tool call or reaction) without needing to send a message, or where speaking is optional.\n'
      + '`no_action`: You predict that the chatbot will keep silent (no message, no reaction, no tool call) at this turn.',
    ),
  ),
  reason: v.pipe(
    v.string(),
    v.description('Explain your judgement in one sentence.'),
  ),
});

type DecideArgs = v.InferOutput<typeof DecideSchema>;

export const createDecideTool = (): CahciuaTool => createTool({
  name: DECIDE_TOOL_NAME,
  description: 'Submit your prediction of how the chatbot will act at this turn.',
  schema: DecideSchema,
  execute: () => ({ content: JSON.stringify({ ok: true }), requiresFollowUp: false }),
});

export const extractDecideResult = (toolCalls: ToolCall[]): DecideArgs | null => {
  for (const call of toolCalls) {
    if (call.name !== DECIDE_TOOL_NAME) continue;
    try {
      const result = v.safeParse(DecideSchema, JSON.parse(call.args));
      if (result.success) return result.output;
    } catch {
      continue;
    }
  }
  return null;
};
