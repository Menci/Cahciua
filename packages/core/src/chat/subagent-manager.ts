import { previewForLog, SUBAGENT_INTERNAL_TOOL_NAMES } from '@cahciua/contracts';
import type {
  ActiveSubagentInfo,
  ChatEvent,
  KillSubagentResult,
  MessageSubagentInput,
  MessageSubagentResult,
  StartSubagentInput,
  StartSubagentResult,
  SubagentControl,
  SubagentInfo,
  SubagentRecord,
} from '@cahciua/contracts';

import { isExternalSubagentEvent, mountSubagentRunner } from './subagent-runner';
import type { MountedSubagent } from './subagent-runner';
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

export const createSubagentManager = (params: CreateSubagentManagerParams): SubagentManager => {
  const { env, config, onSubagentReport } = params;
  const log = env.logger.withContext('subagents');
  const runners = new Map<string, MountedSubagent>();
  const mounting = new Map<string, Promise<MountedSubagent>>();
  let rehydrating: Promise<void> | null = null;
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

  const mountRunner = async (record: SubagentRecord): Promise<MountedSubagent> => {
    const existing = runners.get(record.subagentId);
    if (existing) return existing;
    const inflight = mounting.get(record.subagentId);
    if (inflight) return await inflight;

    const promise = mountSubagentRunner({
      env,
      record,
      isDisposed: () => disposed,
      emitReportToMain,
      onUnmounted: subagentId => { runners.delete(subagentId); },
      log,
    }).then(runner => {
      runners.set(record.subagentId, runner);
      return runner;
    });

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

  const stopOneSubagent = async (subagentId: string): Promise<void> => {
    const inflight = mounting.get(subagentId);
    if (inflight) await inflight.catch(() => undefined);
    const runner = runners.get(subagentId);
    if (runner) await runner.stopAndDispose(true);
    else env.stores.session(`subagent:${subagentId}`).clear();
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
        if (!disposed) {
          const current = env.stores.subagents.load(subagentId);
          if (current?.status === 'active') {
            const errMsg = error instanceof Error ? error.message : String(error);
            env.stores.subagents.update(subagentId, {
              status: 'failed',
              errorMessage: errMsg,
              finalizedAt: Date.now(),
            });
            env.stores.session(`subagent:${subagentId}`).clear();
          }
        }
        throw error;
      }
      if (disposed || env.stores.subagents.load(subagentId)?.status !== 'active')
        return { error: `Subagent "${subagentId}" was stopped while starting.` };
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
      if (disposed || env.stores.subagents.load(input.subagentId)?.status !== 'active')
        return { error: `Subagent "${input.subagentId}" is no longer active.` };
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
      await stopOneSubagent(subagentId);
      return { ok: true };
    },

    async rehydrateOnStart(): Promise<void> {
      if (disposed) return;
      const task = (async (): Promise<void> => {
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
            if (disposed) return;
            const current = env.stores.subagents.load(record.subagentId);
            if (current?.status !== 'active') return;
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
          if (disposed || env.stores.subagents.load(record.subagentId)?.status !== 'active') return;
          const events = env.stores.subagents.loadEventsFromId(record.subagentId, record.cursorEventId);
          const hasPendingExternal = events.some(
            e => e.id > record.lastProcessedEventId && isExternalSubagentEvent(e.payload.type),
          );
          if (runner.agent.hasUnfinishedTurn() || hasPendingExternal)
            runner.lane.wake();
        }));
      })();
      rehydrating = task;
      try {
        await task;
      } finally {
        if (rehydrating === task) rehydrating = null;
      }
    },

    async killAllActive(): Promise<void> {
      const active = env.stores.subagents.loadByStatuses(['active']);
      await Promise.all(active.map(async record => {
        env.stores.subagents.update(record.subagentId, {
          status: 'killed',
          errorMessage: null,
          finalizedAt: Date.now(),
        });
        await stopOneSubagent(record.subagentId);
      }));
    },

    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      if (rehydrating) await rehydrating.catch(() => undefined);
      await Promise.allSettled([...mounting.values()]);
      const activeRunners = [...runners.values()];
      await Promise.allSettled(activeRunners.map(r => r.stopAndDispose(false)));
    },
  };
};
