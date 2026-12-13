import type { ToolResult } from '@cahciua/llm';
import type { Logger } from '@guiiai/logg';

import type { CahciuaTool } from './types';

export interface ExecutedToolResult extends ToolResult {
  requiresFollowUp: boolean;
}

const toolError = (id: string, message: string): ExecutedToolResult => ({
  callId: id,
  payload: JSON.stringify({ error: message }),
  requiresFollowUp: true,
});

export const executeToolCall = async (
  id: string,
  name: string,
  args: string,
  tools: CahciuaTool[],
  log: Logger,
): Promise<ExecutedToolResult> => {
  const tool = tools.find(candidate => candidate.name === name);
  if (!tool) return toolError(id, `Unknown tool: ${name}`);

  let parsed: unknown;
  if (args.trim() === '') {
    parsed = {};
  } else {
    try {
      parsed = JSON.parse(args);
    } catch {
      log.withFields({ tool: name, args }).error('Tool call has invalid JSON args');
      return toolError(id, `Invalid JSON in tool arguments: ${args.slice(0, 200)}`);
    }
  }

  const validation = tool.validate(parsed);
  if (!validation.valid) {
    log.withFields({ tool: name, errors: validation.errors }).error('Tool call args failed schema validation');
    return toolError(id, `Arguments do not match schema: ${validation.errors.join('; ')}`);
  }

  try {
    const { content, requiresFollowUp } = await tool.execute(validation.value);
    return {
      callId: id,
      payload: content,
      requiresFollowUp,
    };
  } catch (error) {
    log.withError(error).error(`Tool ${name} failed`);
    return toolError(id, tool.failureMessage ?? String(error));
  }
};
