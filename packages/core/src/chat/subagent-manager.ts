import { previewForLog } from '@cahciua/contracts';
import type {
  AgentCollabControl,
  AgentLiveStatus,
  AgentMessageType,
  ChatEvent,
  ListAgentsResult,
  MessageAgentInput,
  MessageAgentResult,
  SpawnAgentInput,
  SpawnAgentResult,
  StopAgentResult,
  SubagentRecord,
  SubagentSummary,
} from '@cahciua/contracts';

import {
  getAgentDepth,
  getRootSubtreeKey,
  isDescendantAgentPath,
  joinAgentPath,
  matchesAgentPathPrefix,
  resolveAgentTarget,
  ROOT_AGENT_PATH,
} from './agent-path';
import {
  isExternalSubagentEvent,
  mountSubagentRunner,
  subagentSessionRole,
} from './subagent-runner';
import type { MountedSubagent } from './subagent-runner';
import type { ResolvedSubagentsConfig } from '../config/config';
import type { ChatEnv } from '../env';

const DEFAULT_MAX_MOUNTED_RUNNERS = 16;

export interface CreateSubagentManagerParams {
  readonly env: ChatEnv;
  readonly config: ResolvedSubagentsConfig;
  readonly onSubagentReport: (eventId: number, event: ChatEvent) => void;
  /** Soft cap on mounted runners; excess idle runners are unloaded in LRU order while keeping live slots and persisted state intact. */
  readonly maxMountedRunnersForTesting?: number;
  readonly now?: () => number;
}

export interface SubagentManager {
  readonly rootCollab: AgentCollabControl;
  /** Returns only running or queued workers. */
  readonly listActiveSummaries: () => SubagentSummary[];
  readonly rehydrateOnStart: () => Promise<void>;
  /** Stops active workers, retires all live name slots, and clears their session and codemode stores while keeping `subagents` rows and event traces intact. */
  readonly clearAll: () => Promise<void>;
  readonly dispose: () => Promise<void>;
}

interface RunningTurn {
  readonly agentPath: string;
  readonly abort: AbortController;
  readonly done: Promise<void>;
  readonly markMessageSent: () => void;
}

export const createSubagentManager = (params: CreateSubagentManagerParams): SubagentManager => {
  const { env, config, onSubagentReport } = params;
  const maxMountedRunners = params.maxMountedRunnersForTesting ?? DEFAULT_MAX_MOUNTED_RUNNERS;
  const nowFn = params.now ?? Date.now;
  const log = env.logger.withContext('subagents');

  // All runtime maps are keyed by `subagents.id` (`rowId`) so retiring and re-spawning
  // the same `agentPath` never collides with an earlier generation's runner or session.
  const runners = new Map<number, MountedSubagent>();
  const evicting = new Map<number, Promise<void>>();
  const running = new Map<number, RunningTurn>();
  const queued = new Map<number, string>();
  const requeueAfterTurn = new Set<number>();

  let clearing = false;
  let disposed = false;

  const touchRunner = (rowId: number): void => {
    const runner = runners.get(rowId);
    if (!runner) return;
    runners.delete(rowId);
    runners.set(rowId, runner);
  };

  const getLiveStatus = (rowId: number): AgentLiveStatus => {
    if (running.has(rowId)) return 'running';
    if (queued.has(rowId)) return 'queued';
    return 'idle';
  };

  const isWorkerBusy = (rowId: number): boolean =>
    running.has(rowId)
    || queued.has(rowId)
    || (runners.get(rowId)?.listActiveCells().length ?? 0) > 0;

  const hasPendingExternalEvents = (record: SubagentRecord): boolean => {
    const events = env.stores.subagents.loadEventsFromId(
      record.id,
      Math.max(record.cursorEventId, record.lastProcessedEventId + 1),
    );
    return events.some(e => isExternalSubagentEvent(e.payload.type));
  };

  const hasActiveDescendants = (agentPath: string): boolean => {
    for (const turn of running.values()) {
      if (isDescendantAgentPath(turn.agentPath, agentPath)) return true;
    }
    for (const path of queued.values()) {
      if (isDescendantAgentPath(path, agentPath)) return true;
    }
    return false;
  };

  const clearWorkerStores = (record: SubagentRecord): void => {
    const role = subagentSessionRole(record);
    env.stores.session(role).clear();
    env.stores.codemodeStore(role).clear();
  };

  const detachAndDisposeRunner = (
    rowId: number,
    runner: MountedSubagent,
    options: { readonly closeRemote: boolean; readonly clearStore: boolean },
    failureMessage: string,
  ): void => {
    runners.delete(rowId);
    evicting.set(
      rowId,
      runner.dispose(options)
        .catch(error => {
          log.withError(error).withFields({ agentPath: runner.agentPath, rowId }).warn(failureMessage);
        })
        .finally(() => {
          evicting.delete(rowId);
        }),
    );
  };

  const disposeRetiredRunner = (record: SubagentRecord): void => {
    const runner = runners.get(record.id);
    if (runner) {
      detachAndDisposeRunner(
        record.id,
        runner,
        { closeRemote: true, clearStore: true },
        'Failed to dispose retired subagent runner',
      );
    } else {
      clearWorkerStores(record);
    }
  };

  const pruneExpiredSubtrees = (): void => {
    if (disposed || clearing) return;
    const liveRecords = env.stores.subagents.loadAllLive();
    if (liveRecords.length === 0) return;

    const byRootSubtree = new Map<string, SubagentRecord[]>();
    for (const record of liveRecords) {
      const key = getRootSubtreeKey(record.agentPath);
      const list = byRootSubtree.get(key);
      if (list) list.push(record);
      else byRootSubtree.set(key, [record]);
    }

    const nowMs = nowFn();
    const expiredRecords: SubagentRecord[] = [];
    for (const members of byRootSubtree.values()) {
      let busy = false;
      let lastActiveAt = 0;
      for (const m of members) {
        if (isWorkerBusy(m.id)) {
          busy = true;
          break;
        }
        if (m.updatedAt > lastActiveAt) lastActiveAt = m.updatedAt;
      }
      if (!busy && nowMs - lastActiveAt >= config.idleTtlMs)
        expiredRecords.push(...members);
    }

    if (expiredRecords.length === 0) return;
    env.stores.subagents.retireByIds(expiredRecords.map(r => r.id), nowMs);
    for (const record of expiredRecords)
      disposeRetiredRunner(record);
    log.withFields({
      count: expiredRecords.length,
      paths: expiredRecords.map(r => r.agentPath),
    }).log('Retired expired idle subagent subtrees');
  };

  const listActiveSummaries = (ancestorPath?: string): SubagentSummary[] => {
    const records = env.stores.subagents.loadAllLive();
    const summaries: SubagentSummary[] = [];
    for (const record of records) {
      if (ancestorPath !== undefined && !isDescendantAgentPath(record.agentPath, ancestorPath)) continue;
      const status = getLiveStatus(record.id);
      if (status === 'idle') continue;
      const activity = runners.get(record.id)?.agent.getActivity();
      const backend = `${record.configSnapshot.backendRef.kind}:${record.configSnapshot.backendRef.key}`;
      summaries.push({
        agentPath: record.agentPath,
        status,
        backend,
        taskPreview: record.initialTask,
        ...(status === 'running' ? { startedAt: activity?.startedAt ?? record.updatedAt } : {}),
        updatedAt: record.updatedAt,
        ...(status === 'running' && activity?.currentTool ? { currentTool: activity.currentTool } : {}),
        ...(activity?.lastTool ? { lastTool: activity.lastTool } : {}),
        toolCallCount: activity?.toolCallCount ?? 0,
      });
    }
    return summaries;
  };

  const evictIdleRunners = (): void => {
    if (disposed || clearing || runners.size <= maxMountedRunners) return;
    for (const [rowId, runner] of [...runners.entries()]) {
      if (runners.size <= maxMountedRunners) break;
      if (isWorkerBusy(rowId)) continue;
      detachAndDisposeRunner(
        rowId,
        runner,
        { closeRemote: false, clearStore: false },
        'Failed to dispose evicted subagent runner',
      );
    }
  };

  const deliverAgentMessage = (
    fromAgentPath: string,
    targetPath: string,
    messageType: Exclude<AgentMessageType, 'task'>,
    content: string,
  ): void => {
    if (targetPath === ROOT_AGENT_PATH) {
      const nowMs = nowFn();
      const event: ChatEvent = {
        chatId: env.chatId,
        receivedAtMs: nowMs,
        timestampSec: Math.floor(nowMs / 1000),
        utcOffsetMin: -new Date(nowMs).getTimezoneOffset(),
        payload: {
          type: 'agent_message',
          fromAgentPath,
          messageType,
          content,
        },
      };
      const { id: eventId } = env.stores.events.persistEvent(event);
      onSubagentReport(eventId, event);
      return;
    }

    const targetRecord = env.stores.subagents.loadLive(targetPath);
    if (!targetRecord)
      throw new Error(`Live target agent "${targetPath}" not found for message from "${fromAgentPath}"`);
    env.stores.subagents.appendEvent(targetRecord.id, {
      type: 'agent_message',
      fromAgentPath,
      messageType,
      content,
    });
    schedule(targetRecord.id, targetRecord.agentPath);
  };

  const mountRunner = async (record: SubagentRecord): Promise<MountedSubagent> => {
    const pendingEvict = evicting.get(record.id);
    if (pendingEvict) await pendingEvict;

    const existing = runners.get(record.id);
    if (existing) {
      touchRunner(record.id);
      return existing;
    }

    const runner = await mountSubagentRunner({
      env,
      record,
      collab: createCollabControl(record.agentPath, record.id),
      isDisposed: () => disposed || clearing,
      getActiveDescendants: () => listActiveSummaries(record.agentPath),
      onExternalEvent: () => schedule(record.id, record.agentPath),
      log,
    });
    runners.set(record.id, runner);
    return runner;
  };

  const launchTurn = (rowId: number, agentPath: string): void => {
    requeueAfterTurn.delete(rowId);
    const record = env.stores.subagents.loadById(rowId);
    if (record.retiredAt !== null) return;

    const abort = new AbortController();
    let sentMessage = false;
    let shouldRequeue = false;

    const done = (async (): Promise<void> => {
      try {
        let runner: MountedSubagent;
        try {
          runner = await mountRunner(record);
        } catch (error) {
          if (disposed || clearing || abort.signal.aborted) return;
          const errMsg = error instanceof Error ? error.message : String(error);
          log.withError(error).withFields({ agentPath, rowId }).error('Failed to mount subagent runner');
          deliverAgentMessage(agentPath, record.parentPath, 'error', `Worker ${agentPath} failed to start: ${errMsg}`);
          return;
        }

        if (disposed || clearing || abort.signal.aborted) return;
        if (!runner.agent.hasUnfinishedTurn() && !hasPendingExternalEvents(record)) return;

        try {
          const outcome = await runner.runTurn(abort.signal);
          if (abort.signal.aborted || disposed || clearing) return;
          if (outcome.status !== 'completed') return;

          const after = env.stores.subagents.loadById(rowId);
          requeueAfterTurn.delete(rowId);
          if (hasPendingExternalEvents(after)) {
            shouldRequeue = true;
            return;
          }

          const hasChildren = hasActiveDescendants(agentPath);
          const hasCells = runner.listActiveCells().length > 0;

          // Report directly to the parent when a worker finishes without sending a message and has no remaining wakeup source.
          if (!sentMessage && !hasChildren && !hasCells) {
            const trimmed = outcome.finalText.trim();
            if (trimmed.length > 0) {
              deliverAgentMessage(agentPath, after.parentPath, 'result', trimmed);
            } else {
              deliverAgentMessage(
                agentPath,
                after.parentPath,
                'error',
                'Worker ended its turn without sending a message or output.',
              );
            }
          }
        } catch (error) {
          if (abort.signal.aborted || disposed || clearing) return;
          const errMsg = error instanceof Error ? error.message : String(error);
          log.withError(error).withFields({ agentPath, rowId }).error('Subagent turn failed');
          deliverAgentMessage(agentPath, record.parentPath, 'error', `Worker ${agentPath} failed: ${errMsg}`);
        }
      } finally {
        running.delete(rowId);
        touchRunner(rowId);

        const postStopRequeue = requeueAfterTurn.delete(rowId);
        if (shouldRequeue || postStopRequeue)
          queued.set(rowId, agentPath);

        pruneExpiredSubtrees();
        evictIdleRunners();
        pumpQueue();
      }
    })();

    running.set(rowId, {
      agentPath,
      abort,
      done,
      markMessageSent: () => { sentMessage = true; },
    });
  };

  const pumpQueue = (): void => {
    while (!disposed && !clearing && running.size < config.maxConcurrent && queued.size > 0) {
      const next = queued.entries().next().value;
      if (!next) break;
      const [rowId, agentPath] = next;
      queued.delete(rowId);
      launchTurn(rowId, agentPath);
    }
  };

  const schedule = (rowId: number, agentPath: string): void => {
    if (disposed || clearing) return;
    if (running.has(rowId)) {
      requeueAfterTurn.add(rowId);
      runners.get(rowId)?.agent.notifyNewEvents();
      return;
    }
    queued.set(rowId, agentPath);
    pumpQueue();
  };

  const drainActiveWork = async (reason: string): Promise<void> => {
    queued.clear();
    requeueAfterTurn.clear();

    const activeTurns = [...running.values()];
    for (const turn of activeTurns) turn.abort.abort(new Error(reason));
    await Promise.all(activeTurns.map(turn => turn.done.catch(error => {
      log.withError(error).withFields({ agentPath: turn.agentPath }).warn('Subagent turn failed during teardown');
    })));
    await Promise.all([...evicting.values()]);
  };

  const disposeMountedRunners = async (
    options: { readonly closeRemote: boolean; readonly clearStore: boolean },
    failureMessage: string,
  ): Promise<void> => {
    const mounted = [...runners.values()];
    runners.clear();
    await Promise.all(mounted.map(runner => runner.dispose(options).catch(error => {
      log.withError(error).withFields({ agentPath: runner.agentPath }).warn(failureMessage);
    })));
  };

  const createCollabControl = (callerPath: string, callerRowId: number | null): AgentCollabControl => {
    const depth = getAgentDepth(callerPath);

    return {
      callerPath,
      depth,
      maxDepth: config.maxDepth,

      async spawnAgent(input: SpawnAgentInput): Promise<SpawnAgentResult> {
        if (disposed || clearing)
          return { error: 'Subagent manager is shutting down.' };
        pruneExpiredSubtrees();

        if (input.message.trim().length === 0)
          return { error: 'Empty message cannot be sent to a new agent.' };

        const joined = joinAgentPath(callerPath, input.taskName);
        if (!joined.ok) return { error: joined.error };
        const childPath = joined.path;

        if (env.stores.subagents.loadLive(childPath)) {
          return {
            error: `Agent "${childPath}" already exists. Use message_agent to send follow-up messages or choose a different task_name.`,
          };
        }

        const created = env.stores.subagents.create({
          agentPath: childPath,
          parentPath: callerPath,
          depth: depth + 1,
          configSnapshot: {
            backendRef: { kind: config.backend.kind, key: config.backend.key },
            toolNames: [...config.tools],
          },
          initialTask: input.message,
        });

        log.withFields({
          rowId: created.id,
          agentPath: childPath,
          parentPath: callerPath,
          depth: depth + 1,
          backend: `${config.backend.kind}:${config.backend.key}`,
          task: previewForLog(input.message, 140),
        }).log('Subagent spawned');

        schedule(created.id, childPath);
        return { agentPath: childPath };
      },

      async messageAgent(input: MessageAgentInput): Promise<MessageAgentResult> {
        if (disposed || clearing)
          return { error: 'Subagent manager is shutting down.' };
        pruneExpiredSubtrees();

        if (input.message.trim().length === 0)
          return { error: 'Empty message cannot be sent to an agent.' };

        const resolved = resolveAgentTarget(callerPath, input.target);
        if (!resolved.ok) return { error: resolved.error };
        const targetPath = resolved.path;

        if (targetPath === callerPath)
          return { error: 'An agent cannot send a message to itself.' };
        if (targetPath !== ROOT_AGENT_PATH && !env.stores.subagents.loadLive(targetPath))
          return { error: `Live agent path "${targetPath}" not found.` };

        if (callerRowId !== null)
          running.get(callerRowId)?.markMessageSent();
        deliverAgentMessage(callerPath, targetPath, 'message', input.message);
        log.withFields({ from: callerPath, target: targetPath }).log('Agent message sent');
        return { target: targetPath };
      },

      async stopAgent(target: string): Promise<StopAgentResult> {
        if (disposed || clearing)
          return { error: 'Subagent manager is shutting down.' };
        pruneExpiredSubtrees();

        const resolved = resolveAgentTarget(callerPath, target);
        if (!resolved.ok) return { error: resolved.error };
        const targetPath = resolved.path;

        if (targetPath === ROOT_AGENT_PATH)
          return { error: 'root is not a spawned worker and cannot be stopped.' };

        if (targetPath === callerPath)
          return { ok: true, selfStop: true };

        const targetRecord = env.stores.subagents.loadLive(targetPath);
        if (!targetRecord)
          return { error: `Live agent path "${targetPath}" not found.` };

        queued.delete(targetRecord.id);
        requeueAfterTurn.delete(targetRecord.id);
        const active = running.get(targetRecord.id);
        if (active) {
          active.abort.abort(new Error(`Stopped by ${callerPath}`));
          await active.done;
        }
        log.withFields({ by: callerPath, target: targetPath }).log('Subagent stopped');
        return { ok: true };
      },

      listAgents(pathPrefix?: string): ListAgentsResult {
        pruneExpiredSubtrees();
        let resolvedPrefix: string | undefined;
        if (pathPrefix !== undefined) {
          const resolved = resolveAgentTarget(callerPath, pathPrefix);
          if (!resolved.ok) return { error: resolved.error };
          resolvedPrefix = resolved.path;
        }
        const agents = env.stores.subagents.loadAllLive()
          .filter(r => resolvedPrefix === undefined || matchesAgentPathPrefix(r.agentPath, resolvedPrefix))
          .map(r => ({
            agentPath: r.agentPath,
            status: getLiveStatus(r.id),
          }));
        return { agents };
      },
    };
  };

  const rootCollab = createCollabControl(ROOT_AGENT_PATH, null);

  return {
    rootCollab,

    listActiveSummaries: () => listActiveSummaries(),

    async rehydrateOnStart(): Promise<void> {
      if (disposed) return;
      pruneExpiredSubtrees();
      const live = env.stores.subagents.loadAllLive();
      if (live.length === 0) return;

      const toResume: SubagentRecord[] = [];
      for (const record of live) {
        const role = subagentSessionRole(record);
        const hasCrashedTurn = env.stores.session(role).load()?.turnState.status === 'running';
        if (hasCrashedTurn || hasPendingExternalEvents(record))
          toResume.push(record);
      }

      if (toResume.length === 0) return;
      log.withFields({ count: toResume.length, paths: toResume.map(r => r.agentPath) })
        .log('Rehydrating pending subagents');
      for (const record of toResume)
        schedule(record.id, record.agentPath);
    },

    async clearAll(): Promise<void> {
      if (disposed) return;
      clearing = true;
      try {
        await drainActiveWork('Chat cleared');
        const retiredRecords = env.stores.subagents.retireAllLive(nowFn());
        await disposeMountedRunners(
          { closeRemote: true, clearStore: true },
          'Failed to dispose cleared subagent runner',
        );
        for (const record of retiredRecords)
          clearWorkerStores(record);
      } finally {
        clearing = false;
      }
    },

    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      await drainActiveWork('Subagent manager disposed');
      await disposeMountedRunners(
        { closeRemote: false, clearStore: false },
        'Failed to dispose subagent runner during shutdown',
      );
    },
  };
};
