import type { AgentBackend, BackgroundTaskManager } from '@cahciua/agent';
import type {
  AgentSessionRole,
  BackendRef,
  ChatPlatform,
  ImageDescriber,
  PreviewImageDownloader,
  RuntimeConfig,
} from '@cahciua/contracts';
import type { ChatStores } from '@cahciua/db';
import type { Logger } from '@guiiai/logg';

import type { ResolvedChatConfig } from './config/config';

export interface BackendScope {
  readonly chatId: string;
  readonly role: AgentSessionRole;
  readonly logger: Logger;
}

/** Process-wide singletons constructed once by `createChatRuntime`. */
export interface RuntimeServices {
  readonly platform: ChatPlatform;
  readonly runtime: RuntimeConfig;
  readonly tasks: BackgroundTaskManager;
  readonly createBackend: (ref: BackendRef, scope: BackendScope) => AgentBackend | null;
  readonly downloadPreviewImage?: PreviewImageDownloader;
  readonly contactNames?: ReadonlyMap<string, string>;
  readonly logger: Logger;
}

/** Cohesive per-chat environment shared across `ChatController`, `SubagentManager`, and `runProbe`. */
export interface ChatEnv {
  readonly chatId: string;
  readonly config: ResolvedChatConfig;
  readonly services: RuntimeServices;
  readonly stores: ChatStores;
  readonly describeImage?: ImageDescriber;
  readonly logger: Logger;
}
