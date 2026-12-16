import { reduceChatEvents, renderTimelinePrompt } from '@cahciua/context';
import type { TimelineResult, TimelineSliceOptions } from '@cahciua/context';
import type { PromptEnvelope, StoredChatEvent, WindowStickerPacksSnapshot } from '@cahciua/contracts';

import type { ChatEnv } from '../env';

export interface ReduceChatWindowParams {
  readonly env: ChatEnv;
  readonly cursorEventId: number;
  readonly events?: readonly StoredChatEvent[];
  readonly frozenCheckpoints?: readonly number[];
  readonly slice?: TimelineSliceOptions;
}

/**
 * Single shared reduction helper for Primary full/delta context, Primary
 * compaction slices, and stateless Probe so every chat-window consumer uses
 * identical profile, avatar, snapshot, and link-preview wiring.
 */
export const reduceChatWindow = (params: ReduceChatWindowParams): TimelineResult => {
  const { env, cursorEventId, frozenCheckpoints, slice } = params;
  const events = params.events ?? env.stores.events.loadEventsFromId(cursorEventId);
  const initialChatProfile = cursorEventId > 0
    ? env.stores.events.loadChatProfileBeforeEventId(cursorEventId)
    : undefined;
  const initialChatMemory = cursorEventId > 0
    ? env.stores.memories.loadChatBeforeEventId(cursorEventId)
    : undefined;
  return reduceChatEvents(events, {
    botUserId: env.services.platform.botUserId,
    blockedUserIds: env.config.blockedUserIds,
    ...(frozenCheckpoints ? { frozenCheckpoints } : {}),
    ...(slice ? { slice } : {}),
    initialChatProfile,
    initialChatMemory,
    lookupAvatar: env.stores.lookupAvatar,
    lookupUserMemory: revId => env.stores.memories.lookupUserRevision(revId),
    lookupMessageSnapshot: (msgId, beforeEventId) => env.stores.events.loadMessageSnapshot(msgId, beforeEventId),
    lookupMessageLinkPreviews: (msgId, beforeEventId) => env.stores.events.loadMessageLinkPreviews(msgId, beforeEventId),
  });
};

export const renderChatWindowPrompt = (
  env: ChatEnv,
  timeline: TimelineResult,
  options?: {
    readonly summary?: string;
    readonly stickerPacks?: WindowStickerPacksSnapshot;
    readonly volatileTail?: string;
  },
): PromptEnvelope =>
  renderTimelinePrompt(timeline, {
    chatId: env.chatId,
    lookupCustomEmoji: env.stores.lookupCustomEmoji,
    lookupMediaBlob: env.stores.lookupMediaBlob,
    contactNames: env.services.contactNames,
    memoryLimits: env.services.memoryLimits,
    ...(options?.summary ? { summary: options.summary } : {}),
    ...(options?.stickerPacks ? { stickerPacks: options.stickerPacks } : {}),
    ...(options?.volatileTail ? { volatileTail: options.volatileTail } : {}),
  });
