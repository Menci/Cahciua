import type { AcpClientPool, LoopbackMcpServer } from '@cahciua/acp';
import type { AgentSession, ImageDescriber } from '@cahciua/contracts';
import type { AgentSessionStore } from '@cahciua/db';
import type { Logger } from '@guiiai/logg';

import { createAcpAgentSession } from './acp-session';
import { createLlmAgentSession } from './llm-session';
import type { AgentBackendConfig } from '../config/config';
import type { CahciuaTool } from '../tools';

export interface AcpRuntimeResources {
  acpPool: AcpClientPool;
  mcpServer: LoopbackMcpServer;
}

interface AgentSessionDeps {
  chatId: string;
  subagentId?: string;
  backend: AgentBackendConfig;
  maxContextEstTokens: number;
  store: AgentSessionStore;
  acpResources?: AcpRuntimeResources;
  describeImage?: ImageDescriber;
  logger: Logger;
}

export const createAgentSession = (deps: AgentSessionDeps): AgentSession<CahciuaTool> => {
  if (deps.backend.kind === 'acp') {
    if (!deps.acpResources) {
      const target = deps.subagentId ? ` for subagent ${deps.subagentId}` : '';
      throw new Error(`Chat ${deps.chatId}: ACP resources were not initialized${target}`);
    }
    return createAcpAgentSession({
      chatId: deps.chatId,
      ...(deps.subagentId ? { subagentId: deps.subagentId } : {}),
      client: deps.acpResources.acpPool.getClient(deps.backend.acp),
      mcpServer: deps.acpResources.mcpServer,
      store: deps.store,
      ...(deps.describeImage ? { describeImage: deps.describeImage } : {}),
      logger: deps.logger,
    });
  }
  return createLlmAgentSession({
    chatId: deps.chatId,
    ...(deps.subagentId ? { subagentId: deps.subagentId } : {}),
    endpoint: deps.backend.model,
    maxContextEstTokens: deps.maxContextEstTokens,
    store: deps.store,
    ...(deps.describeImage ? { describeImage: deps.describeImage } : {}),
    logger: deps.logger,
  });
};
