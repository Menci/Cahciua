import { createAgent } from '@cahciua/agent';
import type {
  Agent,
  AgentHistory,
  AgentTurnOutcome,
  ContextSource,
} from '@cahciua/agent';
import {
  contentToToolResultParts,
  estimateSubagentEventsTokens,
  estimateTextTokens,
  measureSubagentEventTokenCosts,
  reduceSubagentEvents,
  renderTimelinePrompt,
} from '@cahciua/context';
import type {
  AgentCollabControl,
  RunningCodeCellSummary,
  SubagentEventPayload,
  SubagentRecord,
  SubagentRole,
  SubagentSummary,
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

export const subagentSessionRole = (record: Pick<SubagentRecord, 'id' | 'agentPath'>): SubagentRole =>
  `subagent:${record.id}:${record.agentPath.slice(1).replaceAll('/', '.')}`;

export const isExternalSubagentEvent = (type: SubagentEventPayload['type']): boolean =>
  type === 'agent_message' || type === 'task_completed';

export interface MountedSubagent {
  readonly agentPath: string;
  readonly agent: Agent;
  readonly listActiveCells: () => RunningCodeCellSummary[];
  readonly runTurn: (signal: AbortSignal) => Promise<AgentTurnOutcome>;
  readonly dispose: (options: { readonly closeRemote: boolean; readonly clearStore: boolean }) => Promise<void>;
}

export interface MountSubagentRunnerParams {
  readonly env: ChatEnv;
  readonly record: SubagentRecord;
  readonly collab: AgentCollabControl;
  readonly isDisposed: () => boolean;
  readonly getActiveDescendants: () => SubagentSummary[];
  readonly onExternalEvent: () => void;
  readonly log: Logger;
}

const createSubagentHistory = (
  env: ChatEnv,
  rowId: number,
): AgentHistory => ({
  advanceCursor: eventId => {
    const current = env.stores.subagents.loadById(rowId);
    env.stores.subagents.update(rowId, {
      lastProcessedEventId: Math.max(current.lastProcessedEventId, eventId),
    });
  },

  appendToolCall: call => {
    env.stores.subagents.appendEvent(rowId, {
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
    env.stores.subagents.appendEvent(rowId, {
      type: 'assistant',
      text,
    });
  },

  estimateWindowTokens: ({ staticOverheadTokens, maxImagesAllowed, warmSession }) => {
    const current = env.stores.subagents.loadById(rowId);
    if (warmSession) {
      const deltaEvents = env.stores.subagents.loadEventsFromId(
        rowId,
        Math.max(current.cursorEventId, warmSession.lastFedCursor + 1),
      );
      return warmSession.lastInputTokens + estimateSubagentEventsTokens(deltaEvents, {
        ...(maxImagesAllowed !== undefined ? { maxImagesAllowed } : {}),
        existingImageCount: warmSession.activeImageCount,
        excludeSelfGenerated: true,
      });
    }
    const events = env.stores.subagents.loadEventsFromId(rowId, current.cursorEventId);
    const summaryTokens = current.windowSummary ? estimateTextTokens(current.windowSummary) : 0;
    return staticOverheadTokens + summaryTokens + estimateSubagentEventsTokens(events, {
      ...(maxImagesAllowed !== undefined ? { maxImagesAllowed } : {}),
    });
  },

  selectCompaction: ({ mode, lastFedCursor, coldBatchTokenBudget, maxImagesAllowed }) => {
    const current = env.stores.subagents.loadById(rowId);
    const events = env.stores.subagents.loadEventsFromId(rowId, current.cursorEventId);
    if (events.length === 0) return null;

    // Pre-turn threshold compaction on a warm session evicts only already-fed events so
    // newly arrived messages or cell completions remain verbatim and Phase 1 hits KV cache.
    const evictedEvents = mode === 'overflow' || lastFedCursor === 0
      ? events
      : events.filter(e => e.id <= lastFedCursor);
    if (evictedEvents.length === 0) return null;

    const fullNextCursor = evictedEvents.at(-1)!.id + 1;
    const unseenExternal = evictedEvents.some(
      e => e.id > lastFedCursor && isExternalSubagentEvent(e.payload.type),
    );

    const overheadTokens = (current.windowSummary ? estimateTextTokens(current.windowSummary) : 0)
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
        const timeline = reduceSubagentEvents(sliceEvents, {
          utcOffsetMin: -new Date().getTimezoneOffset(),
        });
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
            ...(summary ? { summary } : {}),
          },
        );
        return { nextCursor, prompt, eventCount: count };
      },
    };
  },

  commitCompaction: ({ nextCursor, summary }) => {
    env.stores.subagents.update(rowId, {
      cursorEventId: nextCursor,
      windowSummary: summary,
    });
  },
});

const createSubagentContextSource = (params: {
  readonly env: ChatEnv;
  readonly record: SubagentRecord;
  readonly model: string;
  readonly getRunningTasks: () => RunningCodeCellSummary[];
  readonly getActiveDescendants: () => SubagentSummary[];
}): ContextSource => {
  const { env, record, model, getRunningTasks, getActiveDescendants } = params;
  const buildVolatileTail = (nowMs: number, utcOffsetMin: number): Promise<string> =>
    renderSubagentVolatileTail({
      model,
      nowMs,
      utcOffsetMin,
      activeTasks: getRunningTasks(),
      activeSubagents: getActiveDescendants(),
    });

  return {
    loadFullWindow: async () => {
      const nowMs = Date.now();
      const utcOffsetMin = -new Date(nowMs).getTimezoneOffset();
      const current = env.stores.subagents.loadById(record.id);
      const events = env.stores.subagents.loadEventsFromId(record.id, current.cursorEventId);
      const timeline = reduceSubagentEvents(events, { utcOffsetMin });
      const prompt = renderTimelinePrompt(timeline, {
        chatId: env.chatId,
        lookupCustomEmoji: env.stores.lookupCustomEmoji,
        lookupMediaBlob: env.stores.lookupMediaBlob,
        ...(current.windowSummary ? { summary: current.windowSummary } : {}),
        volatileTail: await buildVolatileTail(nowMs, utcOffsetMin),
      });
      return { cursor: timeline.lastCursor, prompt };
    },

    loadDelta: async afterCursor => {
      const nowMs = Date.now();
      const utcOffsetMin = -new Date(nowMs).getTimezoneOffset();
      const current = env.stores.subagents.loadById(record.id);
      const events = env.stores.subagents.loadEventsFromId(record.id, current.cursorEventId);
      const timeline = reduceSubagentEvents(events, {
        utcOffsetMin,
        slice: { afterEventId: afterCursor, excludeSelfGenerated: true },
      });
      const prompt = renderTimelinePrompt(timeline, {
        chatId: env.chatId,
        lookupCustomEmoji: env.stores.lookupCustomEmoji,
        lookupMediaBlob: env.stores.lookupMediaBlob,
        volatileTail: await buildVolatileTail(nowMs, utcOffsetMin),
      });
      return {
        cursor: timeline.lastCursor,
        prompt,
        hasExternalContent: timeline.hasExternalContent,
      };
    },
  };
};

/** Mounts an in-memory `Agent` + codemode toolset for a live persisted subagent record. */
export const mountSubagentRunner = async (
  params: MountSubagentRunnerParams,
): Promise<MountedSubagent> => {
  const { env, record, collab, isDisposed, getActiveDescendants, onExternalEvent, log } = params;
  const role = subagentSessionRole(record);
  const driver = env.services.createDriver(record.configSnapshot.backendRef, {
    chatId: env.chatId,
    role,
    logger: env.logger,
  });

  const systemPrompt = await renderSubagentSystemPrompt({
    agentPath: record.agentPath,
    parentPath: record.parentPath,
    depth: record.depth,
    maxDepth: collab.maxDepth,
    model: driver.model,
  });

  if (isDisposed()) {
    await driver.dispose();
    throw new Error(`Subagent ${record.agentPath} startup aborted during shutdown`);
  }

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
    collab,
    kvStore: env.stores.codemodeStore(role),
    onNotify: ({ cellId, callId, text }) => {
      if (isDisposed()) return;
      const delivered = agent.injectToolNotification({
        callId,
        cellId,
        toolName: 'exec',
        text,
      });
      if (!delivered) {
        log.withFields({ agentPath: record.agentPath, cellId, callId })
          .warn('Dropped code cell notify: no active turn');
      }
    },
    onUnobservedCompletion: completion => {
      if (isDisposed()) return;
      const payload = formatUnobservedCellCompletion(completion, env.stores.toolOutputs, DEFAULT_MAX_TOOL_TEXT_BYTES);
      env.stores.subagents.appendEvent(record.id, {
        type: 'task_completed',
        ...payload,
      });
      onExternalEvent();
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
    },
    {
      driver,
      sessionStore: env.stores.session(role),
      toolOutputStore: env.stores.toolOutputs,
      history: createSubagentHistory(env, record.id),
      describeImage: env.describeImage,
      logger: env.logger,
    },
  );

  const subagentContext = createSubagentContextSource({
    env,
    record,
    model: driver.model,
    getRunningTasks,
    getActiveDescendants,
  });

  return {
    agentPath: record.agentPath,
    agent,
    listActiveCells: getRunningTasks,
    runTurn: signal => agent.runTurn({ context: subagentContext, signal }),
    dispose: async options => {
      await toolset.dispose();
      if (options.clearStore) await toolset.clearStore();
      await agent.dispose({ closeRemote: options.closeRemote });
    },
  };
};
