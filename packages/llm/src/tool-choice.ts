import type { ForceToolChoice, ForceToolChoiceSupport, LlmEndpoint, ToolSchema } from './types';

export const resolveForcing = (
  endpoint: LlmEndpoint,
  requested: ForceToolChoice | undefined,
  tools: ToolSchema[] | undefined,
): { forceToolChoice: ForceToolChoice | undefined; tools: ToolSchema[] | undefined } => {
  const offeredTools = tools && tools.length > 0 ? tools : undefined;
  if (!requested) return { forceToolChoice: undefined, tools: offeredTools };
  if (!offeredTools) throw new Error('forceToolChoice requires at least one tool');

  const support: ForceToolChoiceSupport = endpoint.forceToolChoiceSupport ?? 'full';
  if (support === 'none') return { forceToolChoice: undefined, tools: offeredTools };

  if (support === 'anyToolOnly') {
    if (requested === 'any') return { forceToolChoice: requested, tools: offeredTools };
    const only = offeredTools.filter(tool => tool.name === requested.name);
    if (only.length === 0) throw new Error(`forceToolChoice names unknown tool ${requested.name}`);
    return { forceToolChoice: 'any', tools: only };
  }

  return { forceToolChoice: requested, tools: offeredTools };
};
