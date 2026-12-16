import { createAgent, createSerialExecutor } from '@cahciua/agent';
import type {
  Agent,
  AgentHistory,
  ContextSource,
  FallbackSliceOptions,
  SerialExecutor,
} from '@cahciua/agent';
import {
  el,
  formatTimestamp,
  reduceSubagentEvents,
  renderTimelinePrompt,
  renderXmlText,
} from '@cahciua/context';
import { previewForLog, SUBAGENT_INTERNAL_TOOL_NAMES } from '@cahciua/contracts';
import type {
  ActiveSubagentInfo,
  ChatEvent,
  KillSubagentResult,
  MessageSubagentInput,
  MessageSubagentResult,
  RunningBackgroundTaskSummary,
  StartSubagentInput,
  StartSubagentResult,
  SubagentControl,
  SubagentInfo,
  SubagentRecord,
} from '@cahciua/contracts';
import {
  renderSubagentSystemPrompt,
  renderSubagentVolatileTail,
  SUBAGENT_COMPACTION_PROMPTS,
} from '@cahciua/prompts';
import { createSubagentTools, DEFAULT_MAX_TOOL_TEXT_BYTES } from '@cahciua/tools';

import type { ResolvedSubagentsConfig } from '../config/config';
import type { ChatEnv } from '../env';

export interface CreateSubagentManagerParams {
  readonly env: ChatEnv;
  readonly config: ResolvedSubagentsConfig;
  readonly onSubagentReport: (eventId: number, event: ChatEvent) => void;
}

export interface SubagentManager extends SubagentControl {
  readonly listActiveInfo: () => ActiveSubagentInfo[];
  readonly rehydrateOnStart: () => Promise<void>;
  readonly killAllActive: () => Promise<void>;
  readonly dispose: () => Promise<void>;
}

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

const isExternalSubagentEvent = (type: string): boolean =>
  type === 'start' || type === 'instruction' || type === 'status_request' || type === 'task_completed';

interface MountedSubagent {
  readonly subagentId: string;
  readonly agent: Agent;
  readonly lane: SerialExecutor;
  readonly stopAndDispose: (closeRemote: boolean) => Promise<void>;
}

export const createSubagentManager = (params: CreateSubagentManagerParams): SubagentManager => {
  const { env, config, onSubagentReport } = params;
  const log = env.logger.withContext('subagents');
  const runners = new Map<string, MountedSubagent>();
  const mounting = new Map<string, Promise<MountedSubagent>>();
  let disposed = false;

  const emitReportToMain = (
    subagentId: string,
    messageType: 'update' | 'question' | 'result' | 'error',
    content: string,
    final: boolean,
  ): void => {
    const now = Date.now();
    const event: ChatEvent = {
      chatId: env.chatId,
      receivedAtMs: now,
      timestampSec: Math.floor(now / 1000),
      utcOffsetMin: -new Date(now).getTimezoneOffset(),
      payload: {
        type: 'agent_message',
        fromAgentId: subagentId,
        messageType,
        content,
        final,
      },
    };
    const { id } = env.stores.events.persistEvent(event);
    onSubagentReport(id, event);
  };

  const MAX_COMPLETION_REMINDERS = 2;
  const SUBAGENT_COMPLETION_REMINDER = [
    '[SYSTEM REMINDER] You ended your turn with plain text without calling `message_main` or `finalize_subagent`, and you have no running background tasks.',
    'The main agent cannot see your plain-text output.',
    'Call `finalize_subagent` if your task is complete, `message_main` if you need to report progress or ask a question, or continue using tools to finish the task.',
  ].join(' ');

  const mountRunner = async (record: SubagentRecord): Promise<MountedSubagent> => {
    const existing = runners.get(record.subagentId);
    if (existing) return existing;
    const inflight = mounting.get(record.subagentId);
    if (inflight) return await inflight;

    const promise = (async (): Promise<MountedSubagent> => {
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
      if (disposed || !liveAfterRender || liveAfterRender.status !== 'active') {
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
          if (runnerClosed || disposed) return;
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

      const history: AgentHistory = {
        advanceCursor: eventId => {
          const current = env.stores.subagents.load(record.subagentId);
          if (!current) return;
          env.stores.subagents.update(record.subagentId, {
            lastProcessedEventId: Math.max(current.lastProcessedEventId, eventId),
          });
        },

        appendToolCall: call => {
          env.stores.subagents.appendEvent(record.subagentId, {
            type: 'tool_call',
            callId: call.callId,
            name: call.name,
            args: call.args,
            ...(call.result !== undefined ? { result: [...call.result] } : {}),
          });
        },

        appendAssistantText: text => {
          env.stores.subagents.appendEvent(record.subagentId, {
            type: 'assistant',
            text,
          });
        },

        selectCompaction: ({ mode, lastFedCursor }) => {
          const current = env.stores.subagents.load(record.subagentId);
          if (!current) return null;
          const events = env.stores.subagents.loadEventsFromId(record.subagentId, current.cursorEventId);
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
            evictedTimeline ??= reduceSubagentEvents(evictedEvents, { subagentId: record.subagentId });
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
                  header: missionHeader,
                  ...(summary ? { summary } : {}),
                },
              );
              return { prompt, itemCount: sliceItems.length };
            },
          };
        },

        commitCompaction: ({ nextCursor, summary }) => {
          env.stores.subagents.update(record.subagentId, {
            cursorEventId: nextCursor,
            windowSummary: summary,
          });
        },
      };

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
          history,
          backgroundTasks: taskScope,
          describeImage: env.describeImage,
          logger: env.logger,
        },
      );

      const buildVolatileTail = (): Promise<string> =>
        renderSubagentVolatileTail({
          model: driver.model,
          nowMs: Date.now(),
          utcOffsetMin: -new Date().getTimezoneOffset(),
          activeTasks: getRunningTasks(),
        });

      const subagentContext: ContextSource = {
        loadFullWindow: async () => {
          const current = env.stores.subagents.load(record.subagentId) ?? record;
          const events = env.stores.subagents.loadEventsFromId(record.subagentId, current.cursorEventId);
          const timeline = reduceSubagentEvents(events, { subagentId: record.subagentId });
          const prompt = renderTimelinePrompt(timeline, {
            chatId: env.chatId,
            lookupCustomEmoji: env.stores.lookupCustomEmoji,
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
            volatileTail: await buildVolatileTail(),
          });
          return {
            cursor: timeline.lastCursor,
            prompt,
            hasExternalContent: timeline.hasExternalContent,
          };
        },
      };

      const cleanupResources = (closeRemote: boolean): Promise<void> => {
        if (cleanupPromise) return cleanupPromise;
        runnerClosed = true;
        cleanupPromise = (async () => {
          try {
            await taskScope.dispose();
            await agent.dispose({ closeRemote });
          } finally {
            runners.delete(record.subagentId);
          }
        })();
        return cleanupPromise;
      };

      const lane = createSerialExecutor({
        onWake: async signal => {
          if (runnerClosed || disposed) return;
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
            if (signal.aborted || runnerClosed || disposed) return;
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
          if (!runnerClosed && !disposed)
            log.withError(error).withFields({ subagentId: record.subagentId }).error('Unexpected subagent lane error');
        },
      });

      const runner: MountedSubagent = {
        subagentId: record.subagentId,
        agent,
        lane,
        async stopAndDispose(closeRemote: boolean): Promise<void> {
          runnerClosed = true;
          await lane.dispose();
          await cleanupResources(closeRemote);
        },
      };

      runners.set(record.subagentId, runner);
      return runner;
    })();

    mounting.set(record.subagentId, promise);
    try {
      return await promise;
    } finally {
      mounting.delete(record.subagentId);
    }
  };

  const toSubagentInfo = (record: SubagentRecord): SubagentInfo => {
    const backendLabel = `${record.configSnapshot.backendRef.kind}:${record.configSnapshot.backendRef.key}`;
    const base = {
      subagentId: record.subagentId,
      ...(record.preset ? { preset: record.preset } : {}),
      backend: backendLabel,
      task: record.task,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };

    if (record.status === 'active') {
      const activity = runners.get(record.subagentId)?.agent.getActivity();
      if (activity?.running) {
        return {
          ...base,
          status: 'running',
          startedAt: activity.startedAt ?? record.updatedAt,
          ...(activity.currentTool ? { currentTool: activity.currentTool } : {}),
          ...(activity.lastTool ? { lastTool: activity.lastTool } : {}),
          toolCallCount: activity.toolCallCount,
          ...(record.errorMessage ? { errorMessage: record.errorMessage } : {}),
        };
      }
      return {
        ...base,
        status: 'idle',
        ...(activity?.lastTool ? { lastTool: activity.lastTool } : {}),
        toolCallCount: activity?.toolCallCount ?? 0,
        ...(record.errorMessage ? { errorMessage: record.errorMessage } : {}),
      };
    }

    if (record.status === 'failed') {
      return {
        ...base,
        status: 'failed',
        errorMessage: record.errorMessage,
        finalizedAt: record.finalizedAt,
      };
    }

    return {
      ...base,
      status: record.status,
      finalizedAt: record.finalizedAt,
    };
  };

  return {
    presets: [...config.presets.values()].map(p => ({
      name: p.name,
      ...(p.description ? { description: p.description } : {}),
    })),

    async start(input: StartSubagentInput): Promise<StartSubagentResult> {
      if (disposed) return { error: 'Subagent manager is shutting down.' };

      const activeRecords = env.stores.subagents.loadByStatuses(['active']);
      if (activeRecords.length >= config.maxConcurrent) {
        return {
          error: `Maximum concurrent subagents (${config.maxConcurrent}) reached. Kill or wait for an active subagent to finish first.`,
        };
      }

      const presetCfg = input.preset ? config.presets.get(input.preset) : undefined;
      if (input.preset && !presetCfg) {
        const available = [...config.presets.keys()].join(', ') || 'none';
        return { error: `Unknown subagent preset "${input.preset}". Available presets: ${available}.` };
      }

      const backendCfg = presetCfg?.backend ?? config.backend;
      const toolNames = presetCfg?.tools
        ? [...presetCfg.tools]
        : [...SUBAGENT_INTERNAL_TOOL_NAMES];

      const subagentId = env.stores.subagents.nextSubagentId();
      const record = env.stores.subagents.create({
        subagentId,
        preset: presetCfg?.name ?? null,
        configSnapshot: {
          backendRef: { kind: backendCfg.kind, key: backendCfg.key },
          toolNames,
        },
        task: input.task,
        context: input.context ?? null,
        expectedOutput: input.expectedOutput ?? null,
      });

      let runner: MountedSubagent;
      try {
        runner = await mountRunner(record);
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error);
        env.stores.subagents.update(subagentId, {
          status: 'failed',
          errorMessage: errMsg,
          finalizedAt: Date.now(),
        });
        env.stores.session(`subagent:${subagentId}`).clear();
        throw error;
      }
      log.withFields({
        subagentId,
        ...(presetCfg ? { preset: presetCfg.name } : {}),
        backend: `${backendCfg.kind}:${backendCfg.key}`,
        task: previewForLog(input.task, 140),
      }).log('Subagent started');
      runner.lane.wake();
      return { subagentId, status: 'running' };
    },

    async message(input: MessageSubagentInput): Promise<MessageSubagentResult> {
      const record = env.stores.subagents.load(input.subagentId);
      if (!record) return { error: `Unknown subagent "${input.subagentId}".` };
      if (record.status !== 'active')
        return { error: `Subagent "${input.subagentId}" is already ${record.status}.` };

      if (input.type === 'instruction') {
        env.stores.subagents.appendEvent(input.subagentId, {
          type: 'instruction',
          message: input.message,
        });
      } else {
        env.stores.subagents.appendEvent(input.subagentId, {
          type: 'status_request',
          ...(input.message ? { message: input.message } : {}),
        });
      }

      const runner = await mountRunner(record);
      log.withFields({ subagentId: input.subagentId, type: input.type }).log('Subagent messaged');
      runner.agent.notifyNewEvents();
      runner.lane.wake();
      return { ok: true, status: runner.agent.getActivity().running ? 'running' : 'idle' };
    },

    list(): SubagentInfo[] {
      return env.stores.subagents.loadRecent(20).map(toSubagentInfo);
    },

    listActiveInfo(): ActiveSubagentInfo[] {
      return env.stores.subagents
        .loadByStatuses(['active'])
        .map(toSubagentInfo)
        .filter((info): info is ActiveSubagentInfo => info.status === 'running' || info.status === 'idle');
    },

    async kill(subagentId: string): Promise<KillSubagentResult> {
      const record = env.stores.subagents.load(subagentId);
      if (!record) return { error: `Unknown subagent "${subagentId}".` };
      if (record.status !== 'active')
        return { error: `Subagent "${subagentId}" is already ${record.status}.` };

      env.stores.subagents.update(subagentId, {
        status: 'killed',
        errorMessage: null,
        finalizedAt: Date.now(),
      });
      log.withFields({ subagentId }).log('Subagent killed');
      const inflight = mounting.get(subagentId);
      if (inflight) await inflight.catch(() => undefined);
      const runner = runners.get(subagentId);
      if (runner) await runner.stopAndDispose(true);
      else env.stores.session(`subagent:${subagentId}`).clear();
      return { ok: true };
    },

    async rehydrateOnStart(): Promise<void> {
      // Sweep any orphaned `agent_sessions` left behind by a crash between finalize/kill and cleanup.
      for (const recent of env.stores.subagents.loadRecent(50)) {
        if (recent.status === 'active') continue;
        const staleSession = env.stores.session(`subagent:${recent.subagentId}`);
        if (staleSession.load()) staleSession.clear();
      }

      const active = env.stores.subagents.loadByStatuses(['active']);
      if (active.length === 0) return;
      log.withFields({ count: active.length, ids: active.map(r => r.subagentId) }).log('Rehydrating active subagents');
      await Promise.all(active.map(async record => {
        let runner: MountedSubagent;
        try {
          runner = await mountRunner(record);
        } catch (error) {
          const errMsg = error instanceof Error ? error.message : String(error);
          log.withError(error).withFields({ subagentId: record.subagentId }).error('Failed to rehydrate active subagent');
          env.stores.subagents.update(record.subagentId, {
            status: 'failed',
            errorMessage: errMsg,
            finalizedAt: Date.now(),
          });
          env.stores.session(`subagent:${record.subagentId}`).clear();
          emitReportToMain(record.subagentId, 'error', `Subagent ${record.subagentId} failed on restart: ${errMsg}`, true);
          return;
        }
        const events = env.stores.subagents.loadEventsFromId(record.subagentId, record.cursorEventId);
        const hasPendingExternal = events.some(
          e => e.id > record.lastProcessedEventId && isExternalSubagentEvent(e.payload.type),
        );
        if (runner.agent.hasUnfinishedTurn() || hasPendingExternal)
          runner.lane.wake();
      }));
    },

    async killAllActive(): Promise<void> {
      const active = env.stores.subagents.loadByStatuses(['active']);
      await Promise.all(active.map(async record => {
        env.stores.subagents.update(record.subagentId, {
          status: 'killed',
          errorMessage: null,
          finalizedAt: Date.now(),
        });
        const inflight = mounting.get(record.subagentId);
        if (inflight) await inflight.catch(() => undefined);
        const runner = runners.get(record.subagentId);
        if (runner) await runner.stopAndDispose(true);
        else env.stores.session(`subagent:${record.subagentId}`).clear();
      }));
    },

    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      await Promise.allSettled([...mounting.values()]);
      const activeRunners = [...runners.values()];
      await Promise.allSettled(activeRunners.map(r => r.stopAndDispose(false)));
    },
  };
};
