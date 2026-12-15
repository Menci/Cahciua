import type { BackgroundTaskManager } from '@cahciua/agent';
import type {
  AgentDriver,
  AgentSessionRole,
  BackendRef,
  ChatPlatform,
  ImageDescriber,
  MemoryLimits,
  PreviewImageDownloader,
  RuntimeConfig,
} from '@cahciua/contracts';
import type { ChatStores } from '@cahciua/db';
import type { Logger } from '@guiiai/logg';

import type { ResolvedChatConfig } from './config/config';
import type { StickerPackService } from './sticker-packs';

export interface DriverScope {
  readonly chatId: string;
  readonly role: AgentSessionRole;
  readonly logger: Logger;
}

/** Process-wide singletons constructed once by `createChatRuntime`. */
export interface RuntimeServices {
  readonly platform: ChatPlatform;
  readonly runtime: RuntimeConfig;
  readonly tasks: BackgroundTaskManager;
  readonly memoryLimits: MemoryLimits;
  readonly stickerPacks: StickerPackService;
  readonly createDriver: (ref: BackendRef, scope: DriverScope) => AgentDriver;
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
