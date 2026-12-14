import { anthropicMessagesProtocol } from './anthropic-messages';
import { openaiChatProtocol } from './openai-chat';
import { openaiResponsesProtocol } from './openai-responses';
import type {
  LlmCallParams,
  LlmCallResult,
  LlmProtocol,
  ProviderFormat,
} from '../types';

const protocols: Record<ProviderFormat, LlmProtocol> = {
  'anthropic-messages': anthropicMessagesProtocol,
  responses: openaiResponsesProtocol,
  'openai-chat': openaiChatProtocol,
};

export const getLlmProtocol = (format: ProviderFormat): LlmProtocol => protocols[format];

export const callLlm = async (params: LlmCallParams): Promise<LlmCallResult> => {
  const protocol = getLlmProtocol(params.endpoint.apiFormat);
  return await protocol.call({
    endpoint: params.endpoint,
    entries: [protocol.makeUserMessage(params.userParts)],
    system: params.system,
    ...(params.tools ? { tools: params.tools } : {}),
    ...(params.forceToolChoice ? { forceToolChoice: params.forceToolChoice } : {}),
    ...(params.signal ? { signal: params.signal } : {}),
    log: params.log,
    label: params.label,
    ...(params.dumpId !== undefined ? { dumpId: params.dumpId } : {}),
    ...(params.promptCacheKey !== undefined ? { promptCacheKey: params.promptCacheKey } : {}),
  });
};
