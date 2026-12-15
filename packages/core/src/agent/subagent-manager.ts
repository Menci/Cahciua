import type { AcpEndpoint } from '@cahciua/acp';
import type {
  ActiveSubagentInfo,
  AgentMessagePayload,
  AgentSeedContext,
  AgentSession,
  AgentSessionRecord,
  AgentTurnDelta,
  ChatEvent,
  ImageDescriber,
  MainToSubagentMessageType,
  SubagentBackendRef,
  SubagentConfigSnapshot,
  SubagentRecord,
  SubagentRole,
  SubagentStatus,
  SubagentToMainMessageType,
} from '@cahciua/contracts';
import type { AgentSessionStore, SubagentStore } from '@cahciua/db';
import { isContextOverflowError } from '@cahciua/llm';
import type { LlmEndpoint } from '@cahciua/llm';
import type { Logger } from '@guiiai/logg';

import { compactSubagent, shouldCompactSubagentSession } from './compaction';
import { createAgentSession } from './create-session';
import type { AcpRuntimeResources } from './create-session';
import { extractPersistedSessionSegments } from './session-transcript';
import { formatSubagentOwnerKey } from '../background-task';
import type { BackgroundTaskCompletion } from '../background-task';
import type {
  AgentBackendConfig,
  ResolvedSubagentPresetConfig,
  ResolvedSubagentsConfig,
} from '../config/config';
import { formatTimestamp, renderMailboxMessageXml, renderMailboxSegments, renderTaskCompletedXml } from '../context';
import { renderSubagentSystemPrompt } from '../prompt';
import { createSubagentRuntimeTools, filterSubagentInternalTools } from '../tools';
import type { CahciuaTool } from '../tools';

const SUBAGENT_ID_PATTERN = /^sa-(\d+)$/;
const TASK_EXCERPT_MAX_CHARS = 160;
const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [1_000, 3_000];
const TRANSIENT_ERROR_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'ECONNREFUSED',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ECONNABORTED',
  'ESOCKETTIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
]);
const TRANSIENT_HTTP_STATUS_PATTERN = /(?:(?:Messages|Responses|Chat Completions) API|(?:HTTP|status(?:\s*code)?|error|upstream|gateway|server)\s*:?)\s*(?:408|429|5\d{2})\b|\b(?:408|429|500|502|503|504|52[0-9])\s+(?:Request Timeout|Too Many Requests|Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout)/i;
const TRANSIENT_MESSAGE_PATTERN = /fetch failed|network|socket hang up|econnreset|etimedout|econnrefused|epipe|eai_again|enotfound|ss:\s*eof|unexpected eof|\beof\b|timed out|timeout|aborted|acp subprocess exited|acp connection closed|acp json-rpc error|acp turn timed out/i;

export interface StartSubagentInput {
  task: string;
  context?: string;
  expectedOutput?: string;
  preset?: string;
}

export type StartSubagentResult =
  | { ok: true; subagentId: string; status: 'running'; preset?: string }
  | { error: string };

export interface MessageSubagentInput {
  subagentId: string;
  type: MainToSubagentMessageType;
  message: string;
}

export type MessageSubagentResult =
  | { ok: true; subagentId: string; status: 'running' }
  | { error: string };

export interface SubagentListItem {
  subagentId: string;
  status: SubagentStatus;
  preset?: string;
  backend: string;
  taskExcerpt: string;
  createdAt: number;
  updatedAt: number;
  finalizedAt?: number;
  error?: string;
  startedAt?: number;
  currentTool?: string;
  lastTool?: string;
  toolCallCount?: number;
}

export type KillSubagentResult =
  | { ok: true; subagentId: string; status: 'killed' }
  | { error: string };

export interface SubagentManagerDeps {
  chatId: string;
  config: ResolvedSubagentsConfig;
  maxContextEstTokens: number;
  models: ReadonlyMap<string, LlmEndpoint>;
  acp?: { endpoints: ReadonlyMap<string, AcpEndpoint> } & AcpRuntimeResources;
  describeImage?: ImageDescriber;
  createInternalTools: (ownerKey: string) => readonly CahciuaTool[];
  reapBackgroundTasks?: (ownerKey: string) => void;
  retryDelaysMs?: readonly number[];
  subagentStore: SubagentStore;
  createSessionStore: (role: SubagentRole) => AgentSessionStore;
  onAgentMessageEvent: (event: ChatEvent<AgentMessagePayload>) => void;
  logger: Logger;
}

export interface SubagentManager {
  readonly presets: ReadonlyArray<{ name: string; description?: string }>;
  start: () => void;
  startSubagent: (input: StartSubagentInput) => StartSubagentResult;
  messageSubagent: (input: MessageSubagentInput) => Promise<MessageSubagentResult>;
  listSubagents: () => SubagentListItem[];
  killSubagent: (subagentId: string) => Promise<KillSubagentResult>;
  onBackgroundTaskCompleted: (subagentId: string, completion: BackgroundTaskCompletion) => Promise<void>;
  getActiveSubagents: () => ActiveSubagentInfo[];
  getLoadedRuntimeIdsForTesting: () => string[];
  dispose: () => Promise<void>;
}

type RuntimeStatus = 'running' | 'finalized' | 'killed';

interface LoadedSubagentRuntime {
  subagentId: string;
  preset?: string;
  backend: AgentBackendConfig;
  task: string;
  context: string | null;
  expectedOutput: string | null;
  sessionStore: AgentSessionStore;
  session: AgentSession<CahciuaTool>;
  tools: CahciuaTool[];
  status: RuntimeStatus;
  sentToMainDuringTurn: boolean;
  retryAbort: AbortController;
  startedAt: number;
  currentTool?: string;
  lastTool?: string;
  toolCallCount: number;
}

interface QueuedSubagentResume {
  record: SubagentRecord;
  resumeAfterRestart: boolean;
}

type TurnLoopOutcome =
  | { kind: 'aborted' }
  | { kind: 'finalized' }
  | { kind: 'idle' }
  | { kind: 'turn_error'; errorMessage: string };

const parseMaxSubagentNumber = (subagentIds: readonly string[], chatId: string): number => {
  let maxNum = 0;
  for (const subagentId of subagentIds) {
    const match = SUBAGENT_ID_PATTERN.exec(subagentId);
    if (!match)
      throw new Error(`Malformed subagent_id "${subagentId}" for chat ${chatId}`);
    const parsed = Number.parseInt(match[1]!, 10);
    if (parsed > maxNum) maxNum = parsed;
  }
  return maxNum;
};

const toSubagentRole = (subagentId: string): SubagentRole => `subagent:${subagentId}`;

const formatBackendLabel = (backend: AgentBackendConfig): string => {
  if (backend.kind === 'llm') return `llm:${backend.model.model}`;
  return backend.acp.model ? `acp:${backend.acp.name}/${backend.acp.model}` : `acp:${backend.acp.name}`;
};

const toBackendRef = (backend: AgentBackendConfig): SubagentBackendRef =>
  backend.kind === 'llm'
    ? { kind: 'llm', modelKey: backend.modelKey }
    : { kind: 'acp', acpKey: backend.acp.name };

const formatTaskExcerpt = (task: string): string => {
  const clean = task.replace(/\s+/g, ' ').trim();
  return clean.length > TASK_EXCERPT_MAX_CHARS ? `${clean.slice(0, TASK_EXCERPT_MAX_CHARS)}...` : clean;
};

const formatInitialTaskMessage = (
  task: string,
  context?: string,
  expectedOutput?: string,
): string => {
  const parts = [task.trim()];
  if (context?.trim()) parts.push(`Context:\n${context.trim()}`);
  if (expectedOutput?.trim()) parts.push(`Expected output:\n${expectedOutput.trim()}`);
  return parts.join('\n\n');
};

const readRuntimeStatus = (runtime: LoadedSubagentRuntime): RuntimeStatus => runtime.status;

const isTransientTurnError = (error: unknown): boolean => {
  if (isContextOverflowError(error)) return false;
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current != null; depth++) {
    if (typeof current === 'object') {
      const obj = current as {
        name?: unknown;
        code?: unknown;
        status?: unknown;
        statusCode?: unknown;
        message?: unknown;
        cause?: unknown;
      };
      if (obj.name === 'AbortError' || obj.name === 'TimeoutError') return true;
      const status = typeof obj.status === 'number'
        ? obj.status
        : (typeof obj.statusCode === 'number' ? obj.statusCode : undefined);
      if (status !== undefined && (status === 408 || status === 429 || (status >= 500 && status <= 599)))
        return true;
      if (typeof obj.code === 'string' && TRANSIENT_ERROR_CODES.has(obj.code)) return true;
      if (typeof obj.message === 'string') {
        if (TRANSIENT_HTTP_STATUS_PATTERN.test(obj.message) || TRANSIENT_MESSAGE_PATTERN.test(obj.message))
          return true;
      }
      current = obj.cause;
      continue;
    }
    if (typeof current === 'string') {
      return TRANSIENT_HTTP_STATUS_PATTERN.test(current) || TRANSIENT_MESSAGE_PATTERN.test(current);
    }
    break;
  }
  return false;
};

const sleepWithAbort = (delayMs: number, signal: AbortSignal): Promise<boolean> => {
  if (signal.aborted) return Promise.resolve(false);
  if (delayMs <= 0) return Promise.resolve(true);
  return new Promise<boolean>(resolve => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, delayMs);
    signal.addEventListener('abort', onAbort, { once: true });
  });
};

const wrapToolForProgress = (tool: CahciuaTool, runtime: LoadedSubagentRuntime): CahciuaTool => ({
  ...tool,
  execute: async input => {
    runtime.toolCallCount++;
    runtime.currentTool = tool.name;
    try {
      return await tool.execute(input);
    } finally {
      if (runtime.currentTool === tool.name) runtime.currentTool = undefined;
      runtime.lastTool = tool.name;
    }
  },
});

const extractRuntimeProgress = (
  record: SubagentRecord,
  runtime: LoadedSubagentRuntime | undefined,
): Pick<ActiveSubagentInfo, 'startedAt' | 'currentTool' | 'lastTool' | 'toolCallCount'> => {
  if (!runtime || record.status !== 'running') return {};
  return {
    startedAt: runtime.startedAt,
    ...(runtime.currentTool !== undefined ? { currentTool: runtime.currentTool } : {}),
    ...(runtime.lastTool !== undefined ? { lastTool: runtime.lastTool } : {}),
    toolCallCount: runtime.toolCallCount,
  };
};

const toSubagentListItem = (
  record: SubagentRecord,
  runtime: LoadedSubagentRuntime | undefined,
): SubagentListItem => ({
  subagentId: record.subagentId,
  status: record.status,
  ...(record.preset !== null ? { preset: record.preset } : {}),
  backend: record.backend,
  taskExcerpt: formatTaskExcerpt(record.task),
  createdAt: record.createdAt,
  updatedAt: record.updatedAt,
  ...(record.finalizedAt !== null ? { finalizedAt: record.finalizedAt } : {}),
  ...(record.errorMessage !== null ? { error: record.errorMessage } : {}),
  ...extractRuntimeProgress(record, runtime),
});

export const createSubagentManager = (deps: SubagentManagerDeps): SubagentManager => {
  const log = deps.logger.withContext(`subagents:${deps.chatId}`);
  const retryDelaysMs = deps.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const presets = [...deps.config.presets.values()].map(p => ({
    name: p.name,
    ...(p.description !== undefined ? { description: p.description } : {}),
  }));
  const loadedRuntimes = new Map<string, LoadedSubagentRuntime>();
  const resumeQueue = new Map<string, QueuedSubagentResume>();
  const inFlightLoops = new Set<Promise<void>>();
  const pendingTransitions = new Map<string, Promise<void>>();

  let nextSubagentNumber = parseMaxSubagentNumber(deps.subagentStore.loadIds(), deps.chatId) + 1;
  let started = false;
  let disposed = false;

  const assertNotDisposed = (): void => {
    if (disposed) throw new Error(`Subagent manager for chat ${deps.chatId} has been disposed`);
  };

  const reapOwnerTasks = (subagentId: string): void => {
    deps.reapBackgroundTasks?.(formatSubagentOwnerKey(deps.chatId, subagentId));
  };

  // Serialize per-subagent lifecycle transitions (unload/dispose, wakeup, kill,
  // and task-completion delivery) so concurrent operations never spawn a
  // duplicate runtime or collide on an active MCP endpoint while disposing.
  const runSubagentTransition = async <T>(
    subagentId: string,
    op: () => Promise<T>,
  ): Promise<T> => {
    const previous = pendingTransitions.get(subagentId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const tail = previous.then(() => gate);
    pendingTransitions.set(subagentId, tail);

    await previous;
    try {
      return await op();
    } finally {
      release();
      if (pendingTransitions.get(subagentId) === tail)
        pendingTransitions.delete(subagentId);
    }
  };

  const countRunningRuntimes = (): number => {
    let count = 0;
    for (const runtime of loadedRuntimes.values())
      if (runtime.status === 'running') count++;
    return count;
  };

  const checkConcurrencyCapacity = (): { error: string } | null =>
    countRunningRuntimes() + resumeQueue.size >= deps.config.maxConcurrent
      ? {
          error: `Maximum concurrent running subagents (${deps.config.maxConcurrent}) reached. Wait for one to finish or call kill_subagent first.`,
        }
      : null;

  const emitToMain = (
    subagentId: string,
    messageType: SubagentToMainMessageType,
    content: string,
    final: boolean,
  ): void => {
    const nowMs = Date.now();
    const event: ChatEvent<AgentMessagePayload> = {
      chatId: deps.chatId,
      receivedAtMs: nowMs,
      timestampSec: Math.floor(nowMs / 1000),
      utcOffsetMin: -new Date(nowMs).getTimezoneOffset(),
      payload: {
        type: 'agent_message',
        fromAgentId: subagentId,
        messageType,
        content,
        final,
      },
    };
    deps.onAgentMessageEvent(event);
  };

  const resolveBackendFromSnapshot = (
    subagentId: string,
    snapshot: SubagentConfigSnapshot,
  ): { ok: true; backend: AgentBackendConfig } | { ok: false; error: string } => {
    const ref = snapshot.backendRef;
    if (ref.kind === 'llm') {
      const model = deps.models.get(ref.modelKey);
      if (!model) {
        return {
          ok: false,
          error: `Subagent "${subagentId}" cannot resume because model "${ref.modelKey}" is no longer configured.`,
        };
      }
      return { ok: true, backend: { kind: 'llm', modelKey: ref.modelKey, model } };
    }
    const acp = deps.acp?.endpoints.get(ref.acpKey);
    if (!acp) {
      return {
        ok: false,
        error: `Subagent "${subagentId}" cannot resume because ACP backend "${ref.acpKey}" is no longer configured.`,
      };
    }
    return { ok: true, backend: { kind: 'acp', acp } };
  };

  const archiveActiveSessionRow = (sessionStore: AgentSessionStore): void => {
    const saved = sessionStore.loadActive();
    if (saved) sessionStore.update(saved.id, { active: false, interrupted: false, activationAction: null });
  };

  const closeAndArchivePersistedSession = async (
    record: SubagentRecord,
    sessionStore: AgentSessionStore,
  ): Promise<void> => {
    const saved = sessionStore.loadActive();
    if (!saved) return;
    try {
      if (saved.providerSessionId && record.configSnapshot.backendRef.kind === 'acp') {
        const acpEndpoint = deps.acp?.endpoints.get(record.configSnapshot.backendRef.acpKey);
        if (acpEndpoint) {
          await deps.acp!.acpPool.getClient(acpEndpoint).closeSession(saved.providerSessionId);
        }
      }
    } finally {
      archiveActiveSessionRow(sessionStore);
    }
  };

  const failSnapshotResolution = (subagentId: string, errorMessage: string): void => {
    log.withFields({ subagentId, error: errorMessage }).error('Subagent backend snapshot resolution failed');
    deps.subagentStore.update(subagentId, {
      status: 'failed',
      errorMessage,
      finalizedAt: Date.now(),
    });
    archiveActiveSessionRow(deps.createSessionStore(toSubagentRole(subagentId)));
    reapOwnerTasks(subagentId);
  };

  const drainResumeQueue = (): void => {
    while (!disposed && countRunningRuntimes() < deps.config.maxConcurrent && resumeQueue.size > 0) {
      const [subagentId, entry] = resumeQueue.entries().next().value!;
      resumeQueue.delete(subagentId);
      const resolved = resolveBackendFromSnapshot(entry.record.subagentId, entry.record.configSnapshot);
      if (!resolved.ok) {
        failSnapshotResolution(entry.record.subagentId, resolved.error);
        emitToMain(entry.record.subagentId, 'error', resolved.error, true);
        continue;
      }
      launchRuntime(entry.record, resolved.backend, entry.resumeAfterRestart);
    }
  };

  const launchTurnLoop = (runtime: LoadedSubagentRuntime, resumeAfterRestart: boolean): void => {
    let pendingRestartNotice = resumeAfterRestart;

    const executeTurns = async (): Promise<TurnLoopOutcome> => {
      let retryIndex = 0;
      let overflowRecovered = false;

      const runCompact = async (
        activeSession: AgentSessionRecord,
        systemPrompt: string,
      ): Promise<void> => {
        await compactSubagent({
          chatId: deps.chatId,
          subagentId: runtime.subagentId,
          task: runtime.task,
          context: runtime.context,
          expectedOutput: runtime.expectedOutput,
          maxContextEstTokens: deps.maxContextEstTokens,
          activeSession,
          sessionStore: runtime.sessionStore,
          subagentStore: deps.subagentStore,
          agentSession: runtime.session,
          getLiveContext: () => ({ systemPrompt, tools: runtime.tools }),
          log,
        });
      };

      while (true) {
        try {
          runtime.sentToMainDuringTurn = false;
          let fedMessageId = runtime.session.getLastFedEventId();

          const nowMs = Date.now();
          const utcOffsetMin = -new Date(nowMs).getTimezoneOffset();
          const timeNow = formatTimestamp(Math.floor(nowMs / 1000), utcOffsetMin);
          const systemPrompt = await renderSubagentSystemPrompt({
            subagentId: runtime.subagentId,
            modelName: runtime.session.modelDisplayName,
            ...(runtime.preset ? { preset: runtime.preset } : {}),
          });
          if (disposed || readRuntimeStatus(runtime) === 'killed')
            return { kind: 'aborted' };

          const isRestartContinuation = pendingRestartNotice;
          const envelopeText = isRestartContinuation
            ? `[${timeNow}] subagent=${runtime.subagentId} status=resumed_after_restart\nProcess restarted while your previous turn was in progress. Any in-flight tool call may have been interrupted with unknown state (check tool results and current state before continuing).`
            : `[${timeNow}] subagent=${runtime.subagentId} status=running`;

          const getDelta = async (): Promise<AgentTurnDelta> => {
            const lastFed = runtime.session.getLastFedEventId();
            const incoming = deps.subagentStore.loadMessages(runtime.subagentId, lastFed);
            const latestId = incoming.length > 0 ? incoming[incoming.length - 1]!.id : lastFed;
            fedMessageId = latestId;
            return {
              pieces: incoming.map(m => ({
                type: 'text',
                text: renderMailboxMessageXml(m, utcOffsetMin),
              })),
              lastFedEventId: latestId,
              hasExternalContent: incoming.length > 0,
            };
          };

          const getSeedContext = async (): Promise<AgentSeedContext> => {
            const activeSession = runtime.sessionStore.loadActive();
            const summary = activeSession?.seedSummary ?? undefined;

            // Subagent mailbox storage omits assistant turns and tool calls/results;
            // carry forward the prior LLM transcript when switching provider backends.
            if (activeSession && activeSession.adapterKind !== runtime.session.adapterKind) {
              const transcriptSegments = extractPersistedSessionSegments(activeSession, runtime.sessionStore);
              if (transcriptSegments) {
                const pendingAfter = activeSession.lastFedEventId;
                const undelivered = deps.subagentStore.loadMessages(runtime.subagentId, pendingAfter);
                const latest = undelivered.at(-1);
                const seedLastFedId = latest ? latest.id : pendingAfter;
                fedMessageId = seedLastFedId;
                return {
                  ...(summary ? { summary } : {}),
                  segments: [...transcriptSegments, ...renderMailboxSegments(undelivered, utcOffsetMin)],
                  lastFedEventId: seedLastFedId,
                  cursorMs: 0,
                };
              }
            }

            const compactedUpTo = deps.subagentStore.load(runtime.subagentId)?.compactedUpToMessageId ?? 0;
            const history = deps.subagentStore.loadMessages(runtime.subagentId, compactedUpTo);
            const latest = history.at(-1);
            if (!latest && !summary)
              throw new Error(`Subagent ${runtime.subagentId} has no persisted inbox messages to seed`);
            const seedLastFedId = latest ? latest.id : compactedUpTo;
            fedMessageId = seedLastFedId;
            return {
              ...(summary ? { summary } : {}),
              segments: renderMailboxSegments(history, utcOffsetMin),
              lastFedEventId: seedLastFedId,
              cursorMs: 0,
            };
          };

          log.withFields({
            subagentId: runtime.subagentId,
            adapter: runtime.session.adapterKind,
            model: runtime.session.modelDisplayName,
            resumedAfterRestart: isRestartContinuation,
          }).log('Running subagent turn');

          const preTurnSession = runtime.sessionStore.loadActive();
          try {
            await runtime.session.runTurn({
              systemPrompt,
              tools: runtime.tools,
              getDelta,
              envelopeText,
              cursorMs: 0,
              getSeedContext,
              hooks: {
                checkInterrupt: () =>
                  readRuntimeStatus(runtime) === 'finalized'
                  || readRuntimeStatus(runtime) === 'killed'
                  || deps.subagentStore.loadPendingMessages(runtime.subagentId).some(m => m.id > fedMessageId)
                  || shouldCompactSubagentSession(runtime.sessionStore.loadActive(), deps.maxContextEstTokens),
                onProcessedEventId: processedId => {
                  deps.subagentStore.markMessagesDeliveredUpTo(runtime.subagentId, processedId);
                },
              },
            });
          } catch (error) {
            if (disposed || readRuntimeStatus(runtime) === 'killed')
              return { kind: 'aborted' };
            if (readRuntimeStatus(runtime) === 'finalized')
              return { kind: 'finalized' };

            const postTurnSession = runtime.sessionStore.loadActive();
            const sessionToCompact = postTurnSession && !postTurnSession.needsSeed
              ? postTurnSession
              : (preTurnSession && !preTurnSession.needsSeed ? preTurnSession : null);
            if (isContextOverflowError(error) && !overflowRecovered && sessionToCompact) {
              overflowRecovered = true;
              log.withError(error).withFields({
                subagentId: runtime.subagentId,
                sessionId: sessionToCompact.id,
              }).warn('Subagent turn hit context overflow; forcing compaction and retrying once');
              try {
                await runCompact(sessionToCompact, systemPrompt);
              } catch (compactError) {
                if (disposed || readRuntimeStatus(runtime) === 'killed')
                  return { kind: 'aborted' };
                const compactMsg = compactError instanceof Error ? compactError.message : String(compactError);
                log.withError(compactError).withFields({ subagentId: runtime.subagentId })
                  .error('Emergency subagent compaction failed; returning to recoverable idle');
                return { kind: 'turn_error', errorMessage: compactMsg };
              }
              if (disposed || readRuntimeStatus(runtime) === 'killed')
                return { kind: 'aborted' };
              continue;
            }
            throw error;
          }

          pendingRestartNotice = false;
          retryIndex = 0;
          overflowRecovered = false;

          const postTurnStatus = readRuntimeStatus(runtime);
          if (disposed || postTurnStatus === 'killed')
            return { kind: 'aborted' };
          if (postTurnStatus === 'finalized')
            return { kind: 'finalized' };

          const activeSession = runtime.sessionStore.loadActive();
          const wasInterrupted = activeSession?.interrupted ?? false;
          if (shouldCompactSubagentSession(activeSession, deps.maxContextEstTokens)) {
            await runCompact(activeSession, systemPrompt);
            if (disposed || readRuntimeStatus(runtime) === 'killed')
              return { kind: 'aborted' };
          }

          if (wasInterrupted || deps.subagentStore.loadPendingMessages(runtime.subagentId).length > 0)
            continue;

          return { kind: 'idle' };
        } catch (error) {
          if (disposed || readRuntimeStatus(runtime) === 'killed')
            return { kind: 'aborted' };
          if (readRuntimeStatus(runtime) === 'finalized')
            return { kind: 'finalized' };

          const errorMessage = error instanceof Error ? error.message : String(error);
          if (isTransientTurnError(error) && retryIndex < retryDelaysMs.length) {
            const delayMs = retryDelaysMs[retryIndex]!;
            retryIndex++;
            log.withError(error).withFields({
              subagentId: runtime.subagentId,
              attempt: retryIndex,
              maxRetries: retryDelaysMs.length,
              delayMs,
            }).warn('Transient subagent turn error; retrying after backoff');
            const waited = await sleepWithAbort(delayMs, runtime.retryAbort.signal);
            if (!waited || disposed || readRuntimeStatus(runtime) === 'killed')
              return { kind: 'aborted' };
            continue;
          }

          log.withError(error).withFields({ subagentId: runtime.subagentId })
            .error('Subagent turn failed; returning to recoverable idle');
          return { kind: 'turn_error', errorMessage };
        }
      }
    };

    const run = async (): Promise<void> => {
      while (true) {
        const outcome = await executeTurns();
        if (outcome.kind === 'aborted' || disposed) return;

        if (outcome.kind === 'finalized') {
          try {
            await runSubagentTransition(runtime.subagentId, async () => {
              reapOwnerTasks(runtime.subagentId);
              try {
                await runtime.session.dispose({ closeRemote: true });
              } finally {
                if (loadedRuntimes.get(runtime.subagentId) === runtime)
                  loadedRuntimes.delete(runtime.subagentId);
              }
            });
          } catch (teardownError) {
            log.withError(teardownError).withFields({ subagentId: runtime.subagentId })
              .error('Failed to dispose finalized subagent runtime');
          } finally {
            drainResumeQueue();
          }
          return;
        }

        if (outcome.kind === 'idle') {
          let continueTurns = false;
          let unloaded = false;
          try {
            await runSubagentTransition(runtime.subagentId, async () => {
              if (disposed || readRuntimeStatus(runtime) === 'killed') return;
              if (loadedRuntimes.get(runtime.subagentId) !== runtime) return;
              if (deps.subagentStore.loadPendingMessages(runtime.subagentId).length > 0) {
                continueTurns = true;
                return;
              }
              // Unload the idle runtime without closing the remote session so follow-up
              // messages can rehydrate the persisted LLM or ACP session.
              deps.subagentStore.update(runtime.subagentId, { status: 'idle' });
              try {
                await runtime.session.dispose();
              } finally {
                if (loadedRuntimes.get(runtime.subagentId) === runtime)
                  loadedRuntimes.delete(runtime.subagentId);
              }
              unloaded = true;
            });
          } catch (teardownError) {
            log.withError(teardownError).withFields({ subagentId: runtime.subagentId })
              .error('Failed to unload idle subagent runtime');
          }
          if (continueTurns) continue;
          if (
            !disposed
            && unloaded
            && !runtime.sentToMainDuringTurn
            && deps.subagentStore.load(runtime.subagentId)?.status === 'idle'
          ) {
            try {
              emitToMain(
                runtime.subagentId,
                'update',
                'Turn ended without calling message_main or finalize_subagent; subagent is now idle. Use message_subagent to follow up or kill_subagent to close.',
                false,
              );
            } catch (emitError) {
              log.withError(emitError).withFields({ subagentId: runtime.subagentId })
                .error('Failed to emit idle subagent update to main');
            }
          }
          drainResumeQueue();
          return;
        }

        let unloadedOnError = false;
        try {
          await runSubagentTransition(runtime.subagentId, async () => {
            if (disposed || readRuntimeStatus(runtime) === 'killed') return;
            if (loadedRuntimes.get(runtime.subagentId) !== runtime) return;
            deps.subagentStore.update(runtime.subagentId, {
              status: 'idle',
              errorMessage: outcome.errorMessage,
            });
            try {
              await runtime.session.dispose();
            } finally {
              if (loadedRuntimes.get(runtime.subagentId) === runtime)
                loadedRuntimes.delete(runtime.subagentId);
            }
            unloadedOnError = true;
          });
        } catch (teardownError) {
          log.withError(teardownError).withFields({ subagentId: runtime.subagentId })
            .error('Failed to unload subagent runtime after turn error');
        }
        if (!disposed && unloadedOnError && deps.subagentStore.load(runtime.subagentId)?.status === 'idle') {
          try {
            emitToMain(
              runtime.subagentId,
              'error',
              `Subagent encountered an error and returned to idle (recoverable): ${outcome.errorMessage}. Use message_subagent to retry or kill_subagent to terminate.`,
              false,
            );
          } catch (emitError) {
            log.withError(emitError).withFields({ subagentId: runtime.subagentId })
              .error('Failed to emit subagent error notification to main');
          }
        }
        drainResumeQueue();
        return;
      }
    };

    const loop = run();
    inFlightLoops.add(loop);
    const removeLoop = (): void => { inFlightLoops.delete(loop); };
    void loop.then(removeLoop, removeLoop);
  };

  const launchRuntime = (
    record: SubagentRecord,
    backend: AgentBackendConfig,
    resumeAfterRestart: boolean,
    precreatedInternalTools?: readonly CahciuaTool[],
  ): void => {
    const sessionStore = deps.createSessionStore(toSubagentRole(record.subagentId));
    const session = createAgentSession({
      chatId: deps.chatId,
      subagentId: record.subagentId,
      backend,
      maxContextEstTokens: deps.maxContextEstTokens,
      store: sessionStore,
      ...(deps.acp ? { acpResources: deps.acp } : {}),
      ...(deps.describeImage ? { describeImage: deps.describeImage } : {}),
      logger: deps.logger,
    });

    const ownerKey = formatSubagentOwnerKey(deps.chatId, record.subagentId);
    const allowedInternalTools = precreatedInternalTools
      ? [...precreatedInternalTools]
      : filterSubagentInternalTools(
          deps.createInternalTools(ownerKey),
          record.configSnapshot.toolNames,
        );

    const runtimeTools = createSubagentRuntimeTools({
      messageMain: ({ type, message }) => {
        if (runtime.status === 'finalized')
          return { error: `Subagent ${runtime.subagentId} is no longer active.` };
        runtime.sentToMainDuringTurn = true;
        emitToMain(runtime.subagentId, type, message, false);
        return { ok: true };
      },
      finalizeSubagent: ({ message, result }) => {
        if (runtime.status === 'finalized')
          return { error: `Subagent ${runtime.subagentId} is already finalized.` };
        runtime.status = 'finalized';
        const combined = result?.trim() ? `${message.trim()}\n\n${result.trim()}` : message.trim();
        deps.subagentStore.update(runtime.subagentId, {
          status: 'finalized',
          errorMessage: null,
          finalizedAt: Date.now(),
        });
        reapOwnerTasks(runtime.subagentId);
        emitToMain(runtime.subagentId, 'result', combined, true);
        return { ok: true, status: 'finalized' };
      },
    });

    const runtime: LoadedSubagentRuntime = {
      subagentId: record.subagentId,
      ...(record.preset !== null ? { preset: record.preset } : {}),
      backend,
      task: record.task,
      context: record.context,
      expectedOutput: record.expectedOutput,
      sessionStore,
      session,
      tools: [],
      status: 'running',
      sentToMainDuringTurn: false,
      retryAbort: new AbortController(),
      startedAt: Date.now(),
      toolCallCount: 0,
    };
    runtime.tools = [...runtimeTools, ...allowedInternalTools].map(tool => wrapToolForProgress(tool, runtime));

    loadedRuntimes.set(record.subagentId, runtime);
    launchTurnLoop(runtime, resumeAfterRestart);
  };

  const start = (): void => {
    if (started || disposed) return;
    started = true;

    const runningRecords = deps.subagentStore.loadRunning();
    if (runningRecords.length === 0) return;

    log.withFields({
      resuming: runningRecords.map(r => r.subagentId),
      maxConcurrent: deps.config.maxConcurrent,
    }).log('Auto-resuming running subagents after startup');

    for (const record of runningRecords)
      resumeQueue.set(record.subagentId, { record, resumeAfterRestart: true });
    drainResumeQueue();
  };

  const startSubagent = (input: StartSubagentInput): StartSubagentResult => {
    assertNotDisposed();

    let presetConfig: ResolvedSubagentPresetConfig | undefined;
    if (input.preset !== undefined) {
      presetConfig = deps.config.presets.get(input.preset);
      if (!presetConfig) {
        const available = [...deps.config.presets.keys()];
        const hint = available.length > 0 ? ` Available presets: ${available.join(', ')}.` : ' No presets are configured.';
        return { error: `Unknown subagent preset "${input.preset}".${hint}` };
      }
    }

    const capacityError = checkConcurrencyCapacity();
    if (capacityError) return capacityError;

    const subagentId = `sa-${nextSubagentNumber++}`;
    const backend = presetConfig?.backend ?? deps.config.backend;
    const ownerKey = formatSubagentOwnerKey(deps.chatId, subagentId);
    const allowedInternalTools = filterSubagentInternalTools(
      deps.createInternalTools(ownerKey),
      presetConfig?.tools,
    );
    const configSnapshot: SubagentConfigSnapshot = {
      backendRef: toBackendRef(backend),
      toolNames: allowedInternalTools.map(t => t.name),
    };

    const record = deps.subagentStore.create({
      subagentId,
      status: 'running',
      preset: presetConfig?.name ?? null,
      backend: formatBackendLabel(backend),
      configSnapshot,
      task: input.task,
      context: input.context ?? null,
      expectedOutput: input.expectedOutput ?? null,
    });

    deps.subagentStore.insertMessage({
      subagentId,
      messageType: 'task',
      content: formatInitialTaskMessage(input.task, input.context, input.expectedOutput),
    });

    launchRuntime(record, backend, false, allowedInternalTools);

    return {
      ok: true,
      subagentId,
      status: 'running',
      ...(presetConfig ? { preset: presetConfig.name } : {}),
    };
  };

  const messageSubagent = async (input: MessageSubagentInput): Promise<MessageSubagentResult> => {
    assertNotDisposed();

    return await runSubagentTransition(input.subagentId, async () => {
      assertNotDisposed();

      const record = deps.subagentStore.load(input.subagentId);
      if (!record) return { error: `Unknown subagent "${input.subagentId}".` };
      if (record.status !== 'running' && record.status !== 'idle')
        return { error: `Subagent "${input.subagentId}" is already ${record.status} and cannot receive messages.` };

      const loaded = loadedRuntimes.get(input.subagentId);
      if (loaded) {
        deps.subagentStore.insertMessage({
          subagentId: input.subagentId,
          messageType: input.type,
          content: input.message,
        });
        loaded.session.notifyNewEvents?.();
        return { ok: true, subagentId: input.subagentId, status: 'running' };
      }

      if (resumeQueue.has(input.subagentId)) {
        deps.subagentStore.insertMessage({
          subagentId: input.subagentId,
          messageType: input.type,
          content: input.message,
        });
        return { ok: true, subagentId: input.subagentId, status: 'running' };
      }

      const capacityError = checkConcurrencyCapacity();
      if (capacityError) return capacityError;

      // Resolve the backend snapshot before inserting the inbox message or setting
      // status to 'running' so a removed backend fails without persisting an undelivered row.
      const resolved = resolveBackendFromSnapshot(record.subagentId, record.configSnapshot);
      if (!resolved.ok) {
        failSnapshotResolution(record.subagentId, resolved.error);
        return { error: resolved.error };
      }

      deps.subagentStore.insertMessage({
        subagentId: record.subagentId,
        messageType: input.type,
        content: input.message,
      });
      deps.subagentStore.update(record.subagentId, { status: 'running', errorMessage: null });

      launchRuntime(record, resolved.backend, false);

      return { ok: true, subagentId: record.subagentId, status: 'running' };
    });
  };

  const onBackgroundTaskCompleted = async (
    subagentId: string,
    completion: BackgroundTaskCompletion,
  ): Promise<void> => {
    if (disposed) return;

    await runSubagentTransition(subagentId, async () => {
      if (disposed) return;
      const record = deps.subagentStore.load(subagentId);
      if (!record || (record.status !== 'running' && record.status !== 'idle'))
        return;

      const xml = renderTaskCompletedXml(
        completion.payload,
        completion.timestampSec,
        completion.utcOffsetMin,
      );
      deps.subagentStore.insertMessage({
        subagentId,
        messageType: 'task_completed',
        content: xml,
      });

      const loaded = loadedRuntimes.get(subagentId);
      if (loaded) {
        loaded.session.notifyNewEvents?.();
        return;
      }

      if (resumeQueue.has(subagentId)) return;

      const resolved = resolveBackendFromSnapshot(record.subagentId, record.configSnapshot);
      if (!resolved.ok) {
        failSnapshotResolution(record.subagentId, resolved.error);
        emitToMain(record.subagentId, 'error', resolved.error, true);
        return;
      }

      deps.subagentStore.update(record.subagentId, { status: 'running', errorMessage: null });
      const freshRecord = deps.subagentStore.load(record.subagentId)!;
      if (countRunningRuntimes() + resumeQueue.size >= deps.config.maxConcurrent) {
        resumeQueue.set(record.subagentId, { record: freshRecord, resumeAfterRestart: false });
        return;
      }
      launchRuntime(freshRecord, resolved.backend, false);
    });
  };

  const listSubagents = (): SubagentListItem[] =>
    deps.subagentStore.loadRecent().map(record => toSubagentListItem(record, loadedRuntimes.get(record.subagentId)));

  const killSubagent = async (subagentId: string): Promise<KillSubagentResult> => {
    assertNotDisposed();

    let shouldDrain = false;
    try {
      return await runSubagentTransition(subagentId, async () => {
        assertNotDisposed();

        const record = deps.subagentStore.load(subagentId);
        if (!record) return { error: `Unknown subagent "${subagentId}".` };
        if (record.status !== 'running' && record.status !== 'idle')
          return { error: `Subagent "${subagentId}" is already ${record.status}.` };

        resumeQueue.delete(subagentId);

        deps.subagentStore.update(subagentId, {
          status: 'killed',
          finalizedAt: Date.now(),
        });
        reapOwnerTasks(subagentId);

        const loaded = loadedRuntimes.get(subagentId);
        if (loaded) {
          loaded.status = 'killed';
          loaded.retryAbort.abort();
          shouldDrain = true;
          try {
            await loaded.session.dispose({ closeRemote: true });
          } finally {
            if (loadedRuntimes.get(subagentId) === loaded)
              loadedRuntimes.delete(subagentId);
            archiveActiveSessionRow(loaded.sessionStore);
          }
        } else {
          const sessionStore = deps.createSessionStore(toSubagentRole(subagentId));
          await closeAndArchivePersistedSession(record, sessionStore);
        }

        return { ok: true, subagentId, status: 'killed' };
      });
    } finally {
      if (shouldDrain) drainResumeQueue();
    }
  };

  const getActiveSubagents = (): ActiveSubagentInfo[] =>
    deps.subagentStore.loadActive().map(record => ({
      subagentId: record.subagentId,
      status: record.status,
      ...(record.preset !== null ? { preset: record.preset } : {}),
      backend: record.backend,
      task: record.task,
      updatedAt: record.updatedAt,
      ...extractRuntimeProgress(record, loadedRuntimes.get(record.subagentId)),
    }));

  const getLoadedRuntimeIdsForTesting = (): string[] => [...loadedRuntimes.keys()];

  const dispose = async (): Promise<void> => {
    disposed = true;
    resumeQueue.clear();

    const activeIds = new Set<string>([
      ...loadedRuntimes.keys(),
      ...deps.subagentStore.loadActive().map(record => record.subagentId),
    ]);
    for (const subagentId of activeIds) reapOwnerTasks(subagentId);

    const runtimes = [...loadedRuntimes.values()];
    loadedRuntimes.clear();
    for (const runtime of runtimes) runtime.retryAbort.abort();

    const disposeResults = await Promise.allSettled(
      runtimes.map(runtime => runtime.session.dispose()),
    );
    const loopResults = await Promise.allSettled([
      ...inFlightLoops,
      ...pendingTransitions.values(),
    ]);
    const errors = [...disposeResults, ...loopResults]
      .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
      .map(r => r.reason);
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, `Failed to dispose subagent manager for chat ${deps.chatId}`);
  };

  return {
    presets,
    start,
    startSubagent,
    messageSubagent,
    listSubagents,
    killSubagent,
    onBackgroundTaskCompleted,
    getActiveSubagents,
    getLoadedRuntimeIdsForTesting,
    dispose,
  };
};
