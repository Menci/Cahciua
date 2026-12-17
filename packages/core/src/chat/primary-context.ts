import type { AgentHistory, ContextSource } from '@cahciua/agent';
import {
  contentToToolResultParts,
  estimateChatEventsTokens,
  estimateTextTokens,
  measureChatEventTokenCosts,
} from '@cahciua/context';
import type { ActiveSubagentInfo, ChatEvent, RunningBackgroundTaskSummary } from '@cahciua/contracts';
import { renderPrimaryLiveCompactionPrompt, renderPrimaryVolatileTail } from '@cahciua/prompts';
import type { PrimaryTurnTrigger } from '@cahciua/prompts';

import { selectColdCompactionPrefix, selectCompactionBreakpoint } from './compaction-breakpoint';
import { classifyEventWakeup } from './wakeup';
import type { WakeupPolicy } from './wakeup';
import { reduceChatWindow, renderChatWindowPrompt } from './window-prompt';
import type { ChatEnv } from '../env';

const MIN_COLD_BATCH_EVENT_TOKENS = 1_000;

export interface PrimaryHistoryDeps {
  readonly env: ChatEnv;
  readonly wakeupPolicy: WakeupPolicy;
  readonly isSlashCommandEvent: (event: ChatEvent) => boolean;
  readonly getPrimaryModel: () => string;
  readonly getColdCompactionOverheadTokens: () => number;
}

/**
 * Primary chat-window `AgentHistory` implementation bridging window epochs,
 * tool-call event recording, local token estimation, and breakpoint-based
 * live / prefix-batched cold compaction.
 */
export const createPrimaryHistory = (deps: PrimaryHistoryDeps): AgentHistory => {
  const { env, wakeupPolicy, isSlashCommandEvent, getPrimaryModel, getColdCompactionOverheadTokens } = deps;
  const { config, services, stores } = env;

  return {
    getEpoch: () => stores.window.load().windowEpochId,

    advanceCursor: eventId => stores.window.advanceLastProcessedEventId(eventId),

    appendToolCall: call => {
      const now = call.requestedAtMs;
      stores.events.persistEvent({
        receivedAtMs: now,
        timestampSec: Math.floor(now / 1000),
        utcOffsetMin: -new Date(now).getTimezoneOffset(),
        payload: {
          type: 'tool_call',
          callId: call.callId,
          name: call.name,
          args: call.args,
          ...(call.result !== undefined
            ? { result: contentToToolResultParts(call.result, stores.persistMediaBlob) }
            : {}),
        },
      });
    },

    estimateWindowTokens: ({ staticOverheadTokens, maxImagesAllowed, warmSession }) => {
      const window = stores.window.load();
      if (warmSession) {
        const deltaEvents = stores.events.loadEventsFromId(
          Math.max(window.cursorEventId, warmSession.lastFedCursor + 1),
        );
        const deltaTokens = estimateChatEventsTokens(deltaEvents, {
          ...(maxImagesAllowed !== undefined ? { maxImagesAllowed } : {}),
          existingImageCount: warmSession.activeImageCount,
          blockedUserIds: config.blockedUserIds,
          botUserId: services.platform.botUserId,
          excludeSelfGenerated: true,
        });
        return warmSession.lastInputTokens + deltaTokens;
      }

      const events = stores.events.loadEventsFromId(window.cursorEventId);
      const summaryTokens = window.summary ? estimateTextTokens(window.summary) : 0;
      const chatMemoryTokens = estimateTextTokens(stores.memories.readChat());
      const eventsTokens = estimateChatEventsTokens(events, {
        ...(maxImagesAllowed !== undefined ? { maxImagesAllowed } : {}),
        blockedUserIds: config.blockedUserIds,
        botUserId: services.platform.botUserId,
      });
      return staticOverheadTokens + summaryTokens + chatMemoryTokens + eventsTokens;
    },

    selectCompaction: async ({ mode, lastFedCursor, coldBatchTokenBudget, maxImagesAllowed }) => {
      const window = stores.window.load();
      const events = stores.events.loadEventsFromId(window.cursorEventId);
      if (events.every(e => isSlashCommandEvent(e.event))) return null;

      const tokenOptions = {
        ...(maxImagesAllowed !== undefined ? { maxImagesAllowed } : {}),
        blockedUserIds: config.blockedUserIds,
        botUserId: services.platform.botUserId,
      };
      const { perEvent } = measureChatEventTokenCosts(events, tokenOptions);

      const bp = selectCompactionBreakpoint(events, config.compaction, {
        force: mode === 'overflow' || mode === 'manual',
        ...tokenOptions,
        eventTokenCosts: perEvent,
      });
      if (!bp) return null;

      const evictedEvents = events.filter(e => e.id < bp.nextCursorEventId);
      if (evictedEvents.length === 0) return null;

      const hasUnseenExternal = evictedEvents.some(
        e => e.id > lastFedCursor && classifyEventWakeup(e.event, wakeupPolicy) !== 'silent',
      );
      const anchor = bp.nextCursorEventId <= lastFedCursor ? bp.anchor : undefined;

      const summaryTokens = window.summary ? estimateTextTokens(window.summary) : 0;
      const eventBudget = Math.max(
        MIN_COLD_BATCH_EVENT_TOKENS,
        coldBatchTokenBudget - getColdCompactionOverheadTokens() - summaryTokens,
      );
      const prefix = selectColdCompactionPrefix(evictedEvents, eventBudget, {
        ...tokenOptions,
        eventTokenCosts: perEvent.slice(0, evictedEvents.length),
      });

      return {
        nextCursor: bp.nextCursorEventId,
        // Partial-window live compaction requires an explicit anchor so kept messages are not duplicated into summary.
        allowLive: !hasUnseenExternal && (bp.nextCursorEventId > lastFedCursor || anchor !== undefined),
        livePrompt: await renderPrimaryLiveCompactionPrompt({ model: getPrimaryModel(), anchor }),
        hasMoreColdBatches: prefix.count < evictedEvents.length,
        buildColdBatch: (maxEvents?: number) => {
          const count = maxEvents !== undefined ? prefix.resolveCut(maxEvents) : prefix.count;
          if (count <= 0) return null;
          const sliceEvents = evictedEvents.slice(0, count);
          const nextCursor = count === evictedEvents.length
            ? bp.nextCursorEventId
            : evictedEvents[count]!.id;
          const timeline = reduceChatWindow({
            env,
            cursorEventId: window.cursorEventId,
            events: sliceEvents,
          });
          if (timeline.items.length === 0) {
            return {
              nextCursor,
              prompt: { stableGroups: [] },
              eventCount: count,
              skipSummary: window.summary ?? '',
            };
          }
          const prompt = renderChatWindowPrompt(
            env,
            timeline,
            window.summary ? { summary: window.summary } : undefined,
          );
          return { nextCursor, prompt, eventCount: count };
        },
      };
    },

    commitCompaction: ({ nextCursor, summary, usage, modelName }) => {
      stores.window.advanceWindow({ cursorEventId: nextCursor, summary, usage, modelName });
    },
  };
};

export interface PrimaryContextDeps {
  readonly env: ChatEnv;
  readonly getPrimaryModel: () => string;
  readonly getRunningTasks: () => RunningBackgroundTaskSummary[];
  readonly getActiveSubagents: () => ActiveSubagentInfo[];
}

export const createPrimaryContextSource = (
  deps: PrimaryContextDeps,
  trigger: PrimaryTurnTrigger,
): ContextSource => {
  const { env, getPrimaryModel, getRunningTasks, getActiveSubagents } = deps;
  const { chatId, services, stores } = env;

  return {
    loadFullWindow: async () => {
      const window = stores.window.load();
      const timeline = reduceChatWindow({ env, cursorEventId: window.cursorEventId });
      const stickerPacks = stores.window.ensureStickerPacksSnapshot(
        () => services.stickerPacks.buildWindowSnapshot(chatId),
      );
      const nowMs = Date.now();
      const volatileTail = await renderPrimaryVolatileTail({
        model: getPrimaryModel(),
        nowMs,
        utcOffsetMin: -new Date(nowMs).getTimezoneOffset(),
        activeTasks: getRunningTasks(),
        activeSubagents: getActiveSubagents(),
        trigger,
      });
      return {
        cursor: timeline.lastCursor,
        prompt: renderChatWindowPrompt(env, timeline, {
          ...(window.summary ? { summary: window.summary } : {}),
          stickerPacks,
          volatileTail,
        }),
      };
    },

    loadDelta: async (afterCursor, reason) => {
      const window = stores.window.load();
      const timeline = reduceChatWindow({
        env,
        cursorEventId: window.cursorEventId,
        slice: { afterEventId: afterCursor, excludeSelfGenerated: true },
      });
      const nowMs = Date.now();
      const volatileTail = await renderPrimaryVolatileTail({
        model: getPrimaryModel(),
        nowMs,
        utcOffsetMin: -new Date(nowMs).getTimezoneOffset(),
        activeTasks: getRunningTasks(),
        activeSubagents: getActiveSubagents(),
        ...(reason === 'turn_start' ? { trigger } : {}),
      });
      return {
        cursor: timeline.lastCursor,
        prompt: renderChatWindowPrompt(env, timeline, { volatileTail }),
        hasExternalContent: timeline.hasExternalContent,
      };
    },
  };
};
