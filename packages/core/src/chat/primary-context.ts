import type { AgentHistory, ContextSource, FallbackSliceOptions } from '@cahciua/agent';
import { contentToToolResultParts } from '@cahciua/context';
import type { ActiveSubagentInfo, ChatEvent, RunningBackgroundTaskSummary } from '@cahciua/contracts';
import { renderPrimaryLiveCompactionPrompt, renderPrimaryVolatileTail } from '@cahciua/prompts';
import type { PrimaryTurnTrigger } from '@cahciua/prompts';

import { selectCompactionBreakpoint } from './compaction-breakpoint';
import { classifyEventWakeup } from './wakeup';
import type { WakeupPolicy } from './wakeup';
import { reduceChatWindow, renderChatWindowPrompt } from './window-prompt';
import type { ChatEnv } from '../env';

export interface PrimaryHistoryDeps {
  readonly env: ChatEnv;
  readonly wakeupPolicy: WakeupPolicy;
  readonly isSlashCommandEvent: (event: ChatEvent) => boolean;
  readonly getPrimaryModel: () => string;
}

/**
 * Primary chat-window `AgentHistory` implementation bridging window epochs,
 * tool-call event recording, and breakpoint-based live/cold compaction.
 */
export const createPrimaryHistory = (deps: PrimaryHistoryDeps): AgentHistory => {
  const { env, wakeupPolicy, isSlashCommandEvent, getPrimaryModel } = deps;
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

    selectCompaction: async ({ mode, lastFedCursor }) => {
      const window = stores.window.load();
      const events = stores.events.loadEventsFromId(window.cursorEventId);
      if (events.every(e => isSlashCommandEvent(e.event))) return null;

      const bp = selectCompactionBreakpoint(events, config.compaction, {
        force: mode === 'overflow' || mode === 'manual',
        blockedUserIds: config.blockedUserIds,
        botUserId: services.platform.botUserId,
      });
      if (!bp) return null;

      const evictedEvents = events.filter(e => e.id < bp.nextCursorEventId);
      if (evictedEvents.length === 0) return null;

      const hasUnseenExternal = evictedEvents.some(
        e => e.id > lastFedCursor && classifyEventWakeup(e.event, wakeupPolicy) !== 'silent',
      );
      const anchor = bp.nextCursorEventId <= lastFedCursor ? bp.anchor : undefined;
      let evictedTimeline: ReturnType<typeof reduceChatWindow> | null = null;
      const getEvictedTimeline = () => {
        evictedTimeline ??= reduceChatWindow({
          env,
          cursorEventId: window.cursorEventId,
          events: evictedEvents,
        });
        return evictedTimeline;
      };

      return {
        nextCursor: bp.nextCursorEventId,
        // Partial-window live compaction requires an explicit anchor so kept messages are not duplicated into summary.
        allowLive: !hasUnseenExternal && (bp.nextCursorEventId > lastFedCursor || anchor !== undefined),
        livePrompt: await renderPrimaryLiveCompactionPrompt({ model: getPrimaryModel(), anchor }),
        buildFallbackSlice: (sliceOpts?: FallbackSliceOptions) => {
          const timeline = getEvictedTimeline();
          const sliceItems = sliceOpts?.range
            ? timeline.items.slice(sliceOpts.range.start, sliceOpts.range.end)
            : timeline.items;
          const summary = sliceOpts?.summaryOverride ?? window.summary ?? undefined;
          const prompt = renderChatWindowPrompt(
            env,
            { items: sliceItems, lastCursor: timeline.lastCursor, hasExternalContent: true },
            summary ? { summary } : undefined,
          );
          return { prompt, itemCount: sliceItems.length };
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
