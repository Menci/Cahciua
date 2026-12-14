import type { Logger } from '@guiiai/logg';

import { createAgyProvider } from './agy-provider';
import { createAcpClient } from './client';
import type { AcpClient } from './client';
import type { AcpEndpoint, AcpProviderAdapter, AcpProviderKind } from './types';

export { AGY_MAX_PROMPT_BYTES, createAgyProvider } from './agy-provider';
export { createAcpClient } from './client';
export type { AcpClient, AcpClientDeps, AcpRunTurnOptions, AcpSessionParams } from './client';
export { truncateUtf8HeadTail } from '../text-slice';
export {
  AcpRpcError,
  AcpSessionNotFoundError,
  addAcpUsage,
  createEmptyAcpUsage,
} from './types';
export type {
  AcpContentBlock,
  AcpEndpoint,
  AcpImageBlock,
  AcpMcpServerConfig,
  AcpPromptResult,
  AcpProviderAdapter,
  AcpProviderKind,
  AcpSessionUpdate,
  AcpSpawnSpec,
  AcpTextBlock,
  AcpUsage,
} from './types';

export const createAcpProvider = (kind: AcpProviderKind): AcpProviderAdapter => {
  switch (kind) {
  case 'agy':
    return createAgyProvider();
  }
};

export const createAcpClientPool = (deps: { logger: Logger }) => {
  const clients = new Map<string, AcpClient>();

  const getClient = (endpoint: AcpEndpoint): AcpClient => {
    const existing = clients.get(endpoint.name);
    if (existing) return existing;
    const provider = createAcpProvider(endpoint.provider);
    const client = createAcpClient({ endpoint, provider, logger: deps.logger });
    clients.set(endpoint.name, client);
    return client;
  };

  const disposeAll = async (): Promise<void> => {
    const all = [...clients.values()];
    clients.clear();
    await Promise.all(all.map(client => client.dispose()));
  };

  return {
    getClient,
    disposeAll,
  };
};

export type AcpClientPool = ReturnType<typeof createAcpClientPool>;
