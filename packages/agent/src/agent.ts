import { createHash } from 'node:crypto';

import { contentToToolResultParts } from '@cahciua/context';

import { compactAgentWindow, runWithOverflowRecovery } from './compaction';
import type { CompactionTrigger } from './compaction';
import { createSessionLedger } from './session-ledger';
import { createToolExecutor, DEFAULT_MAX_TOOL_TEXT_BYTES } from './tool-executor';
import type {
  Agent,
  AgentActivity,
  AgentConfig,
  AgentDeps,
  AgentStats,
  AgentTurnOutcome,
  RunAgentTurnOptions,
} from './types';

const hashSystemPrompt = (systemPrompt: string): string =>
  createHash('sha256').update(systemPrompt).digest('hex');

/**
 * Unified role-agnostic agent runtime shared identically by Primary and
 * Subagents. Binds all static invariants (`systemPrompt`, `systemHash`, `tools`,
 * `backend`) once at construction time, and owns crash-interrupted tool
 * recovery, pre-turn (+ optional eager post-turn) compaction, overflow recovery,
 * live activity tracking, and structured lifecycle logging.
 */
export const createAgent = (config: AgentConfig, deps: AgentDeps): Agent => {
  const { role, systemPrompt, tools, compaction } = config;
  const { backend, sessionStore, toolOutputStore, history, backgroundTasks, describeImage, logger } = deps;
  const maxToolTextBytes = config.maxToolTextBytes ?? DEFAULT_MAX_TOOL_TEXT_BYTES;
  const systemHash = hashSystemPrompt(systemPrompt);
  const log = logger.withContext(`agent:${role}`);

  const ledger = createSessionLedger({
    role,
    backendKind: backend.kind,
    model: backend.model,
    systemHash,
    maxImagesAllowed: backend.maxImagesAllowed,
    sessionStore,
    describeImage,
    logger: log,
  });

  const toolExecutor = createToolExecutor({
    tools,
    toolOutputStore,
    maxToolTextBytes,
    ...(backgroundTasks ? { backgroundTasks } : {}),
    logger,
  });

  let running = false;
  let startedAt: number | undefined;
  let currentTool: string | undefined;
  let lastTool: string | undefined;
  let toolCallCount = 0;

  const resetSession = async (): Promise<void> => {
    const existing = sessionStore.load();
    await backend.reset(existing?.backendState ?? null);
    sessionStore.clear();
  };

  const compact = (trigger: CompactionTrigger, signal?: AbortSignal): Promise<boolean> =>
    compactAgentWindow({
      label: role,
      trigger,
      backend,
      ledger,
      systemPrompt,
      toolSchemas: toolExecutor.schemas,
      config: compaction,
      history,
      resetSession,
      signal,
      logger,
    });

  const getStats = (): AgentStats => {
    const row = sessionStore.load();
    return {
      warm: ledger.isRowCompatible(row),
      lastFedCursor: row?.lastFedCursor ?? 0,
      lastInputTokens: row?.lastInputTokens ?? 0,
      activeImageCount: row?.activeImageCount ?? 0,
      stepCount: row?.stepCount ?? 0,
    };
  };

  const getActivity = (): AgentActivity => ({
    running,
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(currentTool !== undefined ? { currentTool } : {}),
    ...(lastTool !== undefined ? { lastTool } : {}),
    toolCallCount,
  });

  return {
    role,
    backendKind: backend.kind,
    model: backend.model,
    hasWarmSession: () => ledger.isRowCompatible(sessionStore.load()),
    hasUnfinishedTurn: () => sessionStore.load()?.turnState.status === 'running',
    getStats,
    getActivity,

    async runTurn(options: RunAgentTurnOptions): Promise<AgentTurnOutcome> {
      const turnStartedAt = Date.now();
      const stepsBefore = sessionStore.load()?.stepCount ?? 0;
      running = true;
      startedAt = turnStartedAt;
      currentTool = undefined;
      options.onWorkingChange?.(true);

      log.withFields({
        ...(options.triggerLabel ? { trigger: options.triggerLabel } : {}),
        backend: backend.kind,
        model: backend.model,
      }).log('Turn started');

      try {
        // Recover interrupted tools from a prior process crash before any compaction resets the session.
        const existing = sessionStore.load();
        if (existing?.turnState.status === 'running') {
          if (existing.turnState.pendingTools.length > 0) {
            log.withFields({ tools: existing.turnState.pendingTools.map(t => t.name) })
              .warn('Recovered interrupted tools from prior run');
            const now = Date.now();
            for (const tool of existing.turnState.pendingTools) {
              history.appendToolCall({
                callId: tool.callId,
                name: tool.name,
                args: tool.args,
                requestedAtMs: now,
              });
            }
          }
          await resetSession();
        }

        // Pre-turn threshold compaction (instant O(1) no-op for cold or under-budget sessions).
        await compact({ mode: 'threshold', maxContextTokens: compaction.maxContextTokens }, options.signal);
        if (options.signal?.aborted) {
          log.withFields({ status: 'aborted', ms: Date.now() - turnStartedAt }).log('Turn completed');
          return { status: 'aborted' };
        }

        const outcome = await runWithOverflowRecovery({
          label: role,
          logger,
          run: () => backend.runTurn({
            systemPrompt,
            ledger,
            toolExecutor,
            context: options.context,
            resetSession,
            signal: options.signal,
            hooks: {
              onToolStart: (_callId, name) => {
                currentTool = name;
                toolCallCount += 1;
                options.onWorkingChange?.(true);
              },
              onToolEnd: executed => {
                lastTool = executed.name;
                currentTool = undefined;
                if (executed.turnControl !== 'continue') options.onWorkingChange?.(false);
                if (executed.recordEvent) {
                  history.appendToolCall({
                    callId: executed.callId,
                    name: executed.name,
                    args: executed.args,
                    requestedAtMs: executed.requestedAtMs,
                    result: contentToToolResultParts(executed.content),
                  });
                }
              },
              ...(history.appendAssistantText
                ? { onAssistantText: text => history.appendAssistantText!(text) }
                : {}),
            },
          }),
          onOverflow: () => compact({ mode: 'overflow' }, options.signal),
        });

        const ms = Date.now() - turnStartedAt;
        if (outcome.status === 'completed') {
          if (outcome.lastFedCursor > 0) history.advanceCursor(outcome.lastFedCursor);
          const stats = getStats();
          log.withFields({
            status: 'completed',
            ms,
            steps: Math.max(0, stats.stepCount - stepsBefore),
            in: outcome.usage.inputTokens,
            out: outcome.usage.outputTokens,
            ...(outcome.usage.cacheReadTokens > 0 ? { cacheRead: outcome.usage.cacheReadTokens } : {}),
            ...(outcome.usage.cacheWriteTokens > 0 ? { cacheWrite: outcome.usage.cacheWriteTokens } : {}),
            images: stats.activeImageCount,
            cursor: outcome.lastFedCursor,
          }).log('Turn completed');

          if (compaction.eager && !outcome.terminated && !options.signal?.aborted)
            await compact({ mode: 'threshold', maxContextTokens: compaction.maxContextTokens }, options.signal);
        } else {
          log.withFields({ status: 'aborted', ms }).log('Turn completed');
        }

        return outcome;
      } catch (error) {
        if (options.signal?.aborted) {
          log.withFields({ status: 'aborted', ms: Date.now() - turnStartedAt }).log('Turn completed');
          return { status: 'aborted' };
        }
        throw error;
      } finally {
        running = false;
        currentTool = undefined;
        options.onWorkingChange?.(false);
      }
    },

    compact,
    notifyNewEvents: () => backend.notifyNewEvents(),
    reset: resetSession,

    async dispose(options?: { readonly closeRemote?: boolean }): Promise<void> {
      if (options?.closeRemote) await resetSession();
      else await backend.dispose({ closeRemote: false });
    },
  };
};
