import { createAgent, createSerialExecutor } from '@cahciua/agent';
import type {
  Agent,
  AgentHistory,
  ContextSource,
  FallbackSliceOptions,
  SerialExecutor,
} from '@cahciua/agent';
import {
  contentToToolResultParts,
  el,
  formatTimestamp,
  reduceSubagentEvents,
  renderTimelinePrompt,
  renderXmlText,
} from '@cahciua/context';
import type {
  RunningBackgroundTaskSummary,
  SubagentRecord,
} from '@cahciua/contracts';
import {
  renderSubagentSystemPrompt,
  renderSubagentVolatileTail,
  SUBAGENT_COMPACTION_PROMPTS,
} from '@cahciua/prompts';
import { createSubagentTools, DEFAULT_MAX_TOOL_TEXT_BYTES } from '@cahciua/tools';
import type { Logger } from '@guiiai/logg';

import type { ChatEnv } from '../env';

const MAX_COMPLETION_REMINDERS = 2;
const SUBAGENT_COMPLETION_REMINDER = [
  '[SYSTEM REMINDER] You ended your turn with plain text without calling `message_main` or `finalize_subagent`, and you have no running background tasks.',
  'The main agent cannot see your plain-text output.',
  'Call `finalize_subagent` if your task is complete, `message_main` if you need to report progress or ask a question, or continue using tools to finish the task.',
].join(' ');

export const isExternalSubagentEvent = (type: string): boolean =>
  type === 'start' || type === 'instruction' || type === 'status_request' || type === 'task_completed';

const renderMissionHeader = (record: SubagentRecord): string => {
  const lines = [record.task];
  if (record.context) lines.push('', 'Context:', record.context);
  if (record.expectedOutput) lines.push('', 'Expected output:', record.expectedOutput);
  return renderXmlText(el('mailbox-message', {
    id: 0,
    from: 'main',
    to: record.subagentId,
    type: 'task',
    t: formatTimestamp(Math.floor(record.createdAt / 1000), 0),
  }, lines.join('\n'), { block: true }));
};

export interface MountedSubagent {
  readonly subagentId: string;
  readonly agent: Agent;
  readonly lane: SerialExecutor;
  readonly stopAndDispose: (closeRemote: boolean) => Promise<void>;
}

export interface MountSubagentRunnerParams {
  readonly env: ChatEnv;
  readonly record: SubagentRecord;
  readonly isDisposed: () => boolean;
  readonly emitReportToMain: (
    subagentId: string,
    messageType: 'update' | 'question' | 'result' | 'error',
    content: string,
    final: boolean,
  ) => void;
  readonly onUnmounted: (subagentId: string) => void;
  readonly log: Logger;
}

const createSubagentHistory = (
  env: ChatEnv,
  subagentId: string,
  missionHeader: string,
): AgentHistory => ({
  advanceCursor: eventId => {
    const current = env.stores.subagents.load(subagentId);
    if (!current) return;
    env.stores.subagents.update(subagentId, {
      lastProcessedEventId: Math.max(current.lastProcessedEventId, eventId),
    });
  },

  appendToolCall: call => {
    env.stores.subagents.appendEvent(subagentId, {
      type: 'tool_call',
      callId: call.callId,
      name: call.name,
      args: call.args,
      ...(call.result !== undefined
        ? { result: contentToToolResultParts(call.result, env.stores.persistMediaBlob) }
        : {}),
    });
  },

  appendAssistantText: text => {
    env.stores.subagents.appendEvent(subagentId, {
      type: 'assistant',
      text,
    });
  },

  selectCompaction: ({ mode, lastFedCursor }) => {
    const current = env.stores.subagents.load(subagentId);
    if (!current) return null;
    const events = env.stores.subagents.loadEventsFromId(subagentId, current.cursorEventId);
    if (events.length === 0) return null;

    // Pre-turn threshold compaction evicts only already-fed events so the newly
    // arrived instruction/completion remains verbatim and Phase 1 hits KV cache.
    const evictedEvents = mode === 'overflow'
      ? events
      : events.filter(e => e.id <= lastFedCursor);
    if (evictedEvents.length === 0) return null;

    const nextCursor = evictedEvents.at(-1)!.id + 1;
    const unseenExternal = evictedEvents.some(
      e => e.id > lastFedCursor && isExternalSubagentEvent(e.payload.type),
    );
    let evictedTimeline: ReturnType<typeof reduceSubagentEvents> | null = null;
    const getEvictedTimeline = () => {
      evictedTimeline ??= reduceSubagentEvents(evictedEvents, { subagentId });
      return evictedTimeline;
    };

    return {
      nextCursor,
      allowLive: !unseenExternal,
      livePrompt: SUBAGENT_COMPACTION_PROMPTS.livePrompt,
      buildFallbackSlice: (sliceOpts?: FallbackSliceOptions) => {
        const timeline = getEvictedTimeline();
        const sliceItems = sliceOpts?.range
          ? timeline.items.slice(sliceOpts.range.start, sliceOpts.range.end)
          : timeline.items;
        const summary = sliceOpts?.summaryOverride ?? current.windowSummary ?? undefined;
        const prompt = renderTimelinePrompt(
          { items: sliceItems, lastCursor: timeline.lastCursor, hasExternalContent: true },
          {
            chatId: env.chatId,
            lookupCustomEmoji: env.stores.lookupCustomEmoji,
            lookupMediaBlob: env.stores.lookupMediaBlob,
            header: missionHeader,
            ...(summary ? { summary } : {}),
          },
        );
        return { prompt, itemCount: sliceItems.length };
      },
    };
  },

  commitCompaction: ({ nextCursor, summary }) => {
    env.stores.subagents.update(subagentId, {
      cursorEventId: nextCursor,
      windowSummary: summary,
    });
  },
});

const createSubagentContextSource = (params: {
  readonly env: ChatEnv;
  readonly record: SubagentRecord;
  readonly model: string;
  readonly missionHeader: string;
  readonly getRunningTasks: () => RunningBackgroundTaskSummary[];
}): ContextSource => {
  const { env, record, model, missionHeader, getRunningTasks } = params;
  const buildVolatileTail = (): Promise<string> =>
    renderSubagentVolatileTail({
      model,
      nowMs: Date.now(),
      utcOffsetMin: -new Date().getTimezoneOffset(),
      activeTasks: getRunningTasks(),
    });

  return {
    loadFullWindow: async () => {
      const current = env.stores.subagents.load(record.subagentId) ?? record;
      const events = env.stores.subagents.loadEventsFromId(record.subagentId, current.cursorEventId);
      const timeline = reduceSubagentEvents(events, { subagentId: record.subagentId });
      const prompt = renderTimelinePrompt(timeline, {
        chatId: env.chatId,
        lookupCustomEmoji: env.stores.lookupCustomEmoji,
        lookupMediaBlob: env.stores.lookupMediaBlob,
        header: missionHeader,
        ...(current.windowSummary ? { summary: current.windowSummary } : {}),
        volatileTail: await buildVolatileTail(),
      });
      return { cursor: timeline.lastCursor, prompt };
    },
    loadDelta: async afterCursor => {
      const current = env.stores.subagents.load(record.subagentId) ?? record;
      const events = env.stores.subagents.loadEventsFromId(record.subagentId, current.cursorEventId);
      const timeline = reduceSubagentEvents(events, {
        subagentId: record.subagentId,
        slice: { afterEventId: afterCursor, excludeSelfGenerated: true },
      });
      const prompt = renderTimelinePrompt(timeline, {
        chatId: env.chatId,
        lookupCustomEmoji: env.stores.lookupCustomEmoji,
        lookupMediaBlob: env.stores.lookupMediaBlob,
        volatileTail: await buildVolatileTail(),
      });
      return {
        cursor: timeline.lastCursor,
        prompt,
        hasExternalContent: timeline.hasExternalContent,
      };
    },
  };
};

/** Mounts a live subagent `Agent` + `SerialExecutor` + background-task scope for an active record. */
export const mountSubagentRunner = async (
  params: MountSubagentRunnerParams,
): Promise<MountedSubagent> => {
  const { env, record, isDisposed, emitReportToMain, onUnmounted, log } = params;
  const role = `subagent:${record.subagentId}` as const;
  const driver = env.services.createDriver(record.configSnapshot.backendRef, {
    chatId: env.chatId,
    role,
    logger: env.logger,
  });

  // Immutable for the lifetime of this subagent.
  const missionHeader = renderMissionHeader(record);
  const systemPrompt = await renderSubagentSystemPrompt({
    subagentId: record.subagentId,
    model: driver.model,
    ...(record.preset ? { preset: record.preset } : {}),
  });

  const liveAfterRender = env.stores.subagents.load(record.subagentId);
  if (isDisposed() || !liveAfterRender || liveAfterRender.status !== 'active') {
    await driver.dispose();
    throw new Error(`Subagent ${record.subagentId} was stopped during startup`);
  }

  let runnerClosed = false;
  let cleanupPromise: Promise<void> | null = null;
  let reportCounter = 0;
  let reportsBeforeTurn = 0;

  const taskScope = env.services.tasks.createScope({
    toolOutputStore: env.stores.toolOutputs,
    logger: env.logger,
    onCompleted: completion => {
      if (runnerClosed || isDisposed()) return;
      const latest = env.stores.subagents.load(record.subagentId);
      if (!latest || latest.status !== 'active') return;
      env.stores.subagents.appendEvent(record.subagentId, {
        type: 'task_completed',
        ...completion,
      });
      agent.notifyNewEvents();
      lane.wake();
    },
  });

  const getRunningTasks = (): RunningBackgroundTaskSummary[] =>
    taskScope.list().filter(
      (t): t is RunningBackgroundTaskSummary => t.status === 'running',
    );

  const tools = createSubagentTools({
    chatId: env.chatId,
    platform: env.services.platform,
    eventStore: env.stores.events,
    toolOutputStore: env.stores.toolOutputs,
    taskScope,
    runtime: env.services.runtime,
    toolsConfig: env.config.tools,
    maxToolTextBytes: DEFAULT_MAX_TOOL_TEXT_BYTES,
    blockedUserIds: env.config.blockedUserIds,
    lookupCustomEmoji: env.stores.lookupCustomEmoji,
    lookupMediaBlob: env.stores.lookupMediaBlob,
    contactNames: env.services.contactNames,
    downloadPreviewImage: env.services.downloadPreviewImage,
    logger: env.logger,
    allowedInternalTools: record.configSnapshot.toolNames,
    messageMain: ({ type, message }) => {
      const current = env.stores.subagents.load(record.subagentId);
      if (!current || current.status !== 'active')
        return { error: `Subagent ${record.subagentId} is no longer active.` };
      reportCounter += 1;
      emitReportToMain(record.subagentId, type, message, false);
      return { ok: true };
    },
    finalizeSubagent: ({ message, result }) => {
      const current = env.stores.subagents.load(record.subagentId);
      if (!current || current.status !== 'active')
        return { error: `Subagent ${record.subagentId} is already ${current?.status ?? 'missing'}.` };
      reportCounter += 1;
      env.stores.subagents.update(record.subagentId, {
        status: 'finalized',
        errorMessage: null,
        finalizedAt: Date.now(),
      });
      const reportBody = result && result.trim().length > 0
        ? `${message.trim()}\n\n${result.trim()}`
        : message.trim();
      emitReportToMain(record.subagentId, 'result', reportBody, true);
      log.withFields({ subagentId: record.subagentId }).log('Subagent finalized');
      return { ok: true, status: 'finalized' };
    },
  });

  const agent = createAgent(
    {
      role,
      systemPrompt,
      tools,
      compaction: {
        maxContextTokens: env.config.compaction.maxContextTokens,
        eager: false,
        fallbackSystemPrompt: SUBAGENT_COMPACTION_PROMPTS.systemPrompt,
        fallbackInstruction: SUBAGENT_COMPACTION_PROMPTS.coldPrompt,
      },
      completionGuard: remindersSent => {
        if (remindersSent >= MAX_COMPLETION_REMINDERS) return null;
        const current = env.stores.subagents.load(record.subagentId);
        if (!current || current.status !== 'active') return null;
        if (reportCounter > reportsBeforeTurn) return null;
        if (getRunningTasks().length > 0) return null;
        return SUBAGENT_COMPLETION_REMINDER;
      },
    },
    {
      driver,
      sessionStore: env.stores.session(role),
      toolOutputStore: env.stores.toolOutputs,
      history: createSubagentHistory(env, record.subagentId, missionHeader),
      backgroundTasks: taskScope,
      describeImage: env.describeImage,
      logger: env.logger,
    },
  );

  const subagentContext = createSubagentContextSource({
    env,
    record,
    model: driver.model,
    missionHeader,
    getRunningTasks,
  });

  const cleanupResources = (closeRemote: boolean): Promise<void> => {
    if (cleanupPromise) return cleanupPromise;
    runnerClosed = true;
    cleanupPromise = (async () => {
      try {
        await taskScope.dispose();
        await agent.dispose({ closeRemote });
      } finally {
        onUnmounted(record.subagentId);
      }
    })();
    return cleanupPromise;
  };

  const lane = createSerialExecutor({
    onWake: async signal => {
      if (runnerClosed || isDisposed()) return;
      const current = env.stores.subagents.load(record.subagentId);
      if (!current || current.status !== 'active') return;

      const events = env.stores.subagents.loadEventsFromId(record.subagentId, current.cursorEventId);
      const hasPendingExternal = events.some(
        e => e.id > current.lastProcessedEventId && isExternalSubagentEvent(e.payload.type),
      );
      if (!agent.hasUnfinishedTurn() && !hasPendingExternal) return;

      try {
        reportsBeforeTurn = reportCounter;
        const outcome = await agent.runTurn({ context: subagentContext, signal });
        if (outcome.status !== 'completed') return;
        if (env.stores.subagents.load(record.subagentId)?.status !== 'active') {
          lane.halt();
          await cleanupResources(true);
        }
      } catch (error) {
        if (signal.aborted || runnerClosed || isDisposed()) return;
        const errMsg = error instanceof Error ? error.message : String(error);
        log.withError(error).withFields({ subagentId: record.subagentId }).error('Subagent turn failed');
        env.stores.subagents.update(record.subagentId, {
          status: 'failed',
          errorMessage: errMsg,
          finalizedAt: Date.now(),
        });
        emitReportToMain(record.subagentId, 'error', `Subagent ${record.subagentId} failed: ${errMsg}`, true);
        lane.halt();
        await cleanupResources(true);
      }
    },
    onError: error => {
      if (!runnerClosed && !isDisposed())
        log.withError(error).withFields({ subagentId: record.subagentId }).error('Unexpected subagent lane error');
    },
  });

  return {
    subagentId: record.subagentId,
    agent,
    lane,
    async stopAndDispose(closeRemote: boolean): Promise<void> {
      runnerClosed = true;
      await lane.dispose();
      await cleanupResources(closeRemote);
    },
  };
};
