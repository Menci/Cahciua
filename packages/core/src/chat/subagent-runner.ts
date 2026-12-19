import { createAgent, createSerialExecutor } from '@cahciua/agent';
import type {
  Agent,
  AgentHistory,
  ContextSource,
  SerialExecutor,
} from '@cahciua/agent';
import {
  contentToToolResultParts,
  el,
  estimateSubagentEventsTokens,
  estimateTextTokens,
  formatTimestamp,
  measureSubagentEventTokenCosts,
  reduceSubagentEvents,
  renderTimelinePrompt,
  renderXmlText,
} from '@cahciua/context';
import type {
  RunningCodeCellSummary,
  SubagentRecord,
} from '@cahciua/contracts';
import {
  renderSubagentSystemPrompt,
  renderSubagentVolatileTail,
  SUBAGENT_COMPACTION_PROMPTS,
} from '@cahciua/prompts';
import {
  createSubagentToolset,
  DEFAULT_MAX_TOOL_TEXT_BYTES,
  formatUnobservedCellCompletion,
} from '@cahciua/tools';
import type { Logger } from '@guiiai/logg';

import { createImageGenControl } from './image-gen';
import type { ChatEnv } from '../env';

const MAX_COMPLETION_REMINDERS = 2;
const SUBAGENT_COMPLETION_REMINDER = [
  '[SYSTEM REMINDER] You ended your turn with plain text without calling `message_main` or `finalize_subagent`, and you have no running code cells.',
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

  estimateWindowTokens: ({ staticOverheadTokens, maxImagesAllowed, warmSession }) => {
    const current = env.stores.subagents.load(subagentId);
    if (!current) return staticOverheadTokens;
    if (warmSession) {
      const deltaEvents = env.stores.subagents.loadEventsFromId(
        subagentId,
        Math.max(current.cursorEventId, warmSession.lastFedCursor + 1),
      );
      return warmSession.lastInputTokens + estimateSubagentEventsTokens(deltaEvents, {
        ...(maxImagesAllowed !== undefined ? { maxImagesAllowed } : {}),
        existingImageCount: warmSession.activeImageCount,
        excludeSelfGenerated: true,
      });
    }
    const events = env.stores.subagents.loadEventsFromId(subagentId, current.cursorEventId);
    const headerTokens = estimateTextTokens(missionHeader)
      + (current.windowSummary ? estimateTextTokens(current.windowSummary) : 0);
    return staticOverheadTokens + headerTokens + estimateSubagentEventsTokens(events, {
      ...(maxImagesAllowed !== undefined ? { maxImagesAllowed } : {}),
    });
  },

  selectCompaction: ({ mode, lastFedCursor, coldBatchTokenBudget, maxImagesAllowed }) => {
    const current = env.stores.subagents.load(subagentId);
    if (!current) return null;
    const events = env.stores.subagents.loadEventsFromId(subagentId, current.cursorEventId);
    if (events.length === 0) return null;

    // Pre-turn threshold compaction on a warm session evicts only already-fed events so
    // the newly arrived instruction/completion remains verbatim and Phase 1 hits KV cache.
    const evictedEvents = mode === 'overflow' || lastFedCursor === 0
      ? events
      : events.filter(e => e.id <= lastFedCursor);
    if (evictedEvents.length === 0) return null;

    const fullNextCursor = evictedEvents.at(-1)!.id + 1;
    const unseenExternal = evictedEvents.some(
      e => e.id > lastFedCursor && isExternalSubagentEvent(e.payload.type),
    );

    const overheadTokens = estimateTextTokens(missionHeader)
      + (current.windowSummary ? estimateTextTokens(current.windowSummary) : 0)
      + estimateTextTokens(SUBAGENT_COMPACTION_PROMPTS.systemPrompt)
      + estimateTextTokens(SUBAGENT_COMPACTION_PROMPTS.coldPrompt);
    const eventBudget = Math.max(1_000, coldBatchTokenBudget - overheadTokens);
    const { perEvent } = measureSubagentEventTokenCosts(evictedEvents, {
      ...(maxImagesAllowed !== undefined ? { maxImagesAllowed } : {}),
    });

    let batchCount = evictedEvents.length;
    let acc = 0;
    for (let i = 0; i < evictedEvents.length; i++) {
      acc += perEvent[i]!;
      if (acc > eventBudget) {
        batchCount = Math.max(1, i);
        break;
      }
    }

    return {
      nextCursor: fullNextCursor,
      allowLive: !unseenExternal,
      livePrompt: SUBAGENT_COMPACTION_PROMPTS.livePrompt,
      hasMoreColdBatches: batchCount < evictedEvents.length,
      buildColdBatch: (maxEvents?: number) => {
        const count = maxEvents !== undefined
          ? Math.max(1, Math.min(maxEvents, batchCount))
          : batchCount;
        const sliceEvents = evictedEvents.slice(0, count);
        if (sliceEvents.length === 0) return null;
        const nextCursor = count === evictedEvents.length
          ? fullNextCursor
          : evictedEvents[count]!.id;
        const timeline = reduceSubagentEvents(sliceEvents, { subagentId });
        const summary = current.windowSummary ?? undefined;
        if (timeline.items.length === 0) {
          return {
            nextCursor,
            prompt: { stableGroups: [] },
            eventCount: count,
            skipSummary: summary ?? '',
          };
        }
        const prompt = renderTimelinePrompt(
          timeline,
          {
            chatId: env.chatId,
            lookupCustomEmoji: env.stores.lookupCustomEmoji,
            lookupMediaBlob: env.stores.lookupMediaBlob,
            header: missionHeader,
            ...(summary ? { summary } : {}),
          },
        );
        return { nextCursor, prompt, eventCount: count };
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
  readonly getRunningTasks: () => RunningCodeCellSummary[];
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

/** Mounts a live subagent `Agent` + `SerialExecutor` + codemode toolset for an active record. */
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

  const imageGen = env.imageGen ?? (
    env.config.imageGen
      ? createImageGenControl({ chatId: env.chatId, models: env.config.imageGen, logger: env.logger })
      : undefined
  );
  const toolset = createSubagentToolset({
    chatId: env.chatId,
    platform: env.services.platform,
    eventStore: env.stores.events,
    toolOutputStore: env.stores.toolOutputs,
    generatedImages: env.stores.generatedImages,
    stickerPacks: env.services.stickerPacks.control,
    runtime: env.services.runtime,
    toolsConfig: env.config.tools,
    maxToolTextBytes: DEFAULT_MAX_TOOL_TEXT_BYTES,
    blockedUserIds: env.config.blockedUserIds,
    lookupCustomEmoji: env.stores.lookupCustomEmoji,
    lookupMediaBlob: env.stores.lookupMediaBlob,
    downloadPreviewImage: env.services.downloadPreviewImage,
    ...(imageGen ? { imageGen } : {}),
    logger: env.logger,
    allowedInternalTools: record.configSnapshot.toolNames,
    kvStore: env.stores.codemodeStore(role),
    onNotify: ({ cellId, callId, text }) => {
      if (runnerClosed || isDisposed()) return;
      const delivered = agent.injectToolNotification({
        callId,
        cellId,
        toolName: 'exec',
        text,
      });
      if (!delivered) {
        log.withFields({ subagentId: record.subagentId, cellId, callId })
          .warn('Dropped code cell notify: no active turn');
      }
    },
    onUnobservedCompletion: completion => {
      if (runnerClosed || isDisposed()) return;
      const latest = env.stores.subagents.load(record.subagentId);
      if (!latest || latest.status !== 'active') return;
      const payload = formatUnobservedCellCompletion(completion, env.stores.toolOutputs, DEFAULT_MAX_TOOL_TEXT_BYTES);
      env.stores.subagents.appendEvent(record.subagentId, {
        type: 'task_completed',
        ...payload,
      });
      agent.notifyNewEvents();
      lane.wake();
    },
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

  const getRunningTasks = (): RunningCodeCellSummary[] => toolset.listActiveCells();

  const agent = createAgent(
    {
      role,
      systemPrompt,
      tools: toolset.tools,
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
        await toolset.dispose();
        if (closeRemote) await toolset.clearStore();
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
