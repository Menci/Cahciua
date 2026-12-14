import type {
  AgentCompactionResult,
  AgentSession,
  ContextPiece,
  ImageDescriber,
  TokenUsage,
} from '@cahciua/contracts';
import type { AgentSessionEntryRecord, AgentSessionStore } from '@cahciua/db';
import { getLlmProtocol, isContextOverflowError } from '@cahciua/llm';
import type {
  InputPart,
  LlmCallResult,
  LlmEndpoint,
  LlmProtocol,
  NativeEntry,
  ProviderFormat,
} from '@cahciua/llm';
import type { Logger } from '@guiiai/logg';

import {
  enforceInputPartsImageBudget,
  enforceToolResultsImageBudget,
  remainingImageBudget,
  resolveSessionImageBudget,
} from './image-budget';
import {
  createEmptyTokenUsage,
  createManagedAgentSession,
  MAX_COMPACTION_RETRIES,
} from './managed-session';
import type { ManagedCompactionContext, ManagedTurnContext } from './managed-session';
import { reportToolCallOutcome } from './tool-hooks';
import { buildFlattenedParts, CHARS_PER_TOKEN, coalesceTextPieces, pieceToInputPart } from '../context';
import { executeToolCall, toToolSchema } from '../tools';
import type { CahciuaTool, ExecutedToolResult, ToolExecutionMode } from '../tools';

const LLM_ADAPTER_KIND: Record<ProviderFormat, string> = {
  'anthropic-messages': 'llm:anthropic-messages',
  'responses': 'llm:openai-responses',
  'openai-chat': 'llm:openai-chat',
};

const COMPACT_TRANSCRIPT_MAX_CHARS = 200_000 * CHARS_PER_TOKEN;

const INTERRUPTED_TOOL_RESULT_ERROR =
  'Tool execution was interrupted by a process restart before completion; side effects and final state are unknown. Inspect current state before retrying.';

const materializeWorkingEntries = (
  rows: readonly AgentSessionEntryRecord[],
  currentModel: string,
  protocol: LlmProtocol,
): NativeEntry[] => {
  let entries: NativeEntry[] = [];
  for (const row of rows) {
    if (row.modelName !== 'input' && row.modelName !== 'tool' && row.modelName !== currentModel) {
      const stripped = protocol.stripReasoning(row.entry);
      if (stripped) entries.push(stripped);
      continue;
    }
    if (row.modelName === 'input')
      entries = protocol.appendUserMessage(entries, row.entry);
    else
      entries.push(row.entry);
  }
  return entries;
};

const resolveToolExecutionMode = (tool: CahciuaTool | undefined, rawArgs: string): ToolExecutionMode => {
  if (!tool?.resolveExecutionMode) return 'parallel';
  if (rawArgs.trim() === '') return tool.resolveExecutionMode({});
  try {
    return tool.resolveExecutionMode(JSON.parse(rawArgs));
  } catch {
    return tool.resolveExecutionMode(undefined);
  }
};

const buildTurnInputParts = (pieces: ContextPiece[], envelopeText: string): InputPart[] => {
  const parts: InputPart[] = coalesceTextPieces(pieces).map(pieceToInputPart);
  if (envelopeText.trim().length > 0) parts.push({ kind: 'text', text: envelopeText });
  if (parts.length === 0) parts.push({ kind: 'text', text: '[No new chatlog updates]' });
  return parts;
};

export interface LlmAgentSessionDeps {
  chatId: string;
  subagentId?: string;
  endpoint: LlmEndpoint;
  maxContextEstTokens: number;
  store: AgentSessionStore;
  describeImage?: ImageDescriber;
  logger: Logger;
}

export const createLlmAgentSession = (deps: LlmAgentSessionDeps): AgentSession<CahciuaTool> => {
  const imageBudget = resolveSessionImageBudget({
    chatId: deps.chatId,
    endpointLabel: `endpoint "${deps.endpoint.model}"`,
    maxImagesAllowed: deps.endpoint.maxImagesAllowed,
    describeImage: deps.describeImage,
  });

  const adapterKind = LLM_ADAPTER_KIND[deps.endpoint.apiFormat];
  const protocol = getLlmProtocol(deps.endpoint.apiFormat);
  const log = deps.logger.withContext(
    deps.subagentId ? `agent-llm:${deps.chatId}:${deps.subagentId}` : 'agent-llm',
  );
  const dumpId = deps.subagentId ? `${deps.chatId}.${deps.subagentId}` : deps.chatId;
  const promptCacheKey = deps.subagentId
    ? `cahciua:${deps.chatId}:subagent:${deps.subagentId}`
    : `cahciua:${deps.chatId}:primary`;
  let disposed = false;
  let activeAbort: AbortController | null = null;
  let cachedSessionId: number | null = null;
  let cachedImageCount = 0;

  const assertNotDisposed = (): void => {
    if (disposed) throw new Error(`LLM agent session for chat ${deps.chatId} has been disposed`);
  };

  const getSessionImageCount = (saved: { id: number }): number => {
    if (cachedSessionId !== saved.id) {
      cachedImageCount = protocol.countEntryImages(deps.store.loadEntries(saved.id).map(r => r.entry));
      cachedSessionId = saved.id;
    }
    return cachedImageCount;
  };

  const runTurn = async (ctx: ManagedTurnContext): Promise<void> => {
    if (disposed) return;

    const turnAbort = new AbortController();
    activeAbort = turnAbort;

    try {
      const { request, warmSession } = ctx;
      let sessionId: number | null;
      let persistedRows: AgentSessionEntryRecord[];
      let pendingPrefix: AgentSessionEntryRecord[];
      let targetLastFedEventId: number;
      let targetCursorMs: number;
      let targetSummary: string | null;
      let turnImageCount: number;

      if (!warmSession) {
        const seed = await request.getSeedContext();
        if (disposed) return;
        const historyParts = buildFlattenedParts(seed.segments, deps.maxContextEstTokens, seed.summary);
        if (!historyParts) return;

        sessionId = ctx.resolvePendingSeedRowId(seed.cursorMs);
        targetCursorMs = seed.cursorMs;
        targetSummary = seed.summary ?? null;
        targetLastFedEventId = seed.lastFedEventId;

        const budgetedSeed = await enforceInputPartsImageBudget(
          [...historyParts, { kind: 'text', text: request.envelopeText }],
          imageBudget,
        );
        if (disposed) return;

        persistedRows = [];
        pendingPrefix = [{ modelName: 'input', entry: protocol.makeUserMessage(budgetedSeed.parts) }];
        turnImageCount = budgetedSeed.keptImages;
      } else {
        const delta = await request.getDelta();
        if (disposed) return;
        persistedRows = ctx.store.loadEntries(warmSession.id);
        const history = materializeWorkingEntries(persistedRows, deps.endpoint.model, protocol);

        const pendingCalls = protocol.findPendingToolCalls(history);
        if (pendingCalls.length > 0) {
          const interruptedAtMs = Date.now();
          const errorPayload = JSON.stringify({ error: INTERRUPTED_TOOL_RESULT_ERROR });
          const syntheticEntries = protocol.makeToolResultEntries(
            pendingCalls.map(tc => ({ callId: tc.callId, payload: errorPayload })),
          );
          const syntheticRows = syntheticEntries.map(entry => ({ modelName: 'tool', entry }));
          ctx.store.appendEntries(warmSession.id, syntheticRows);
          persistedRows = [...persistedRows, ...syntheticRows];
          for (const tc of pendingCalls) {
            request.hooks.onToolCall?.({
              requestedAtMs: interruptedAtMs,
              callId: tc.callId,
              name: tc.name,
              args: tc.args,
              result: errorPayload,
            });
          }
        }

        const priorImages = protocol.countEntryImages(persistedRows.map(r => r.entry));
        cachedSessionId = warmSession.id;
        cachedImageCount = priorImages;

        const budgetedDelta = await enforceInputPartsImageBudget(
          buildTurnInputParts(delta.pieces, request.envelopeText),
          remainingImageBudget(imageBudget, priorImages),
        );
        if (disposed) return;

        sessionId = warmSession.id;
        targetCursorMs = warmSession.cursorMs;
        targetSummary = warmSession.seedSummary;
        pendingPrefix = [{ modelName: 'input', entry: protocol.makeUserMessage(budgetedDelta.parts) }];
        targetLastFedEventId = delta.lastFedEventId;
        turnImageCount = priorImages + budgetedDelta.keptImages;
      }

      let workingEntries = materializeWorkingEntries(
        [...persistedRows, ...pendingPrefix],
        deps.endpoint.model,
        protocol,
      );

      const toolSchemas = request.tools.map(toToolSchema);

      for (let step = 1; ; step++) {
        if (disposed) return;
        const stepRequestedAtMs = Date.now();
        let result: LlmCallResult;
        try {
          result = await protocol.call({
            endpoint: deps.endpoint,
            entries: workingEntries,
            system: request.systemPrompt,
            tools: toolSchemas,
            signal: turnAbort.signal,
            log,
            label: `step:${step}`,
            dumpId,
            promptCacheKey,
          });
        } catch (error) {
          if (disposed) return;
          throw error;
        }
        if (disposed) return;

        // Write-ahead durability: allocate the session row (if needed), persist
        // the seed/turn input + assistant message, and commit the step atomically
        // BEFORE executing any tool so a crash cannot leave an orphan empty row
        // or dangling unpersisted assistant state.
        const hasToolCalls = result.toolCalls.length > 0;
        const assistantBatch: AgentSessionEntryRecord[] = [
          ...pendingPrefix,
          ...result.entries.map(entry => ({ modelName: deps.endpoint.model, entry })),
        ];

        const activeSessionId = ctx.store.inTransaction(() => {
          const id = sessionId ?? ctx.createNeedsSeedRow({
            cursorMs: targetCursorMs,
            seedSummary: targetSummary,
          }).id;
          ctx.store.appendEntries(id, assistantBatch);
          ctx.commitSession({
            sessionId: id,
            cursorMs: targetCursorMs,
            seedSummary: targetSummary,
            lastFedEventId: targetLastFedEventId,
            lastInputTokens: result.usage.inputTokens,
            activeImageCount: turnImageCount,
            interrupted: hasToolCalls,
            activationAction: hasToolCalls ? (request.activationAction ?? null) : null,
          });
          return id;
        });
        sessionId = activeSessionId;
        persistedRows.push(...assistantBatch);
        pendingPrefix = [];
        cachedSessionId = activeSessionId;
        cachedImageCount = turnImageCount;
        request.hooks.onProcessedEventId(targetLastFedEventId);

        const toolResults: ExecutedToolResult[] = [];
        if (result.toolCalls.length > 0) {
          const toolByName = new Map(request.tools.map(t => [t.name, t]));
          const completedResults = new Array<ExecutedToolResult | undefined>(result.toolCalls.length);
          const committed = new Array<boolean>(result.toolCalls.length).fill(false);
          let nextCommitIdx = 0;
          let remainingToFinish = result.toolCalls.length;
          let commitChain: Promise<void> = Promise.resolve();
          let lastOrderedDone: Promise<void> | null = null;
          let abortedByError = false;
          const earlierParallelDone: Promise<void>[] = [];
          const scheduledTasks: Promise<void>[] = [];

          const commitToolAt = async (idx: number): Promise<void> => {
            const rawToolResult = completedResults[idx];
            if (!rawToolResult || committed[idx]) return;
            committed[idx] = true;
            const tc = result.toolCalls[idx]!;
            const budgetedSingle = await enforceToolResultsImageBudget(
              [rawToolResult],
              remainingImageBudget(imageBudget, turnImageCount),
            );
            const toolResult = budgetedSingle.results[0]!;
            turnImageCount += budgetedSingle.keptImages;
            // Persist completed tool results and report outcomes even if dispose()
            // fired while the tool was finishing so completed side effects are never
            // misreported as interrupted/unknown state on restart.
            const singleEntries = protocol.makeToolResultEntries([toolResult]);
            const singleRows = singleEntries.map(entry => ({ modelName: 'tool', entry }));
            ctx.store.appendEntries(activeSessionId, singleRows);
            if (budgetedSingle.keptImages > 0)
              ctx.store.update(activeSessionId, { activeImageCount: turnImageCount });
            persistedRows.push(...singleRows);
            if (!disposed) cachedImageCount = turnImageCount;
            const hasActiveOrFollowUpSiblings = remainingToFinish > 0
              || toolResults.some(item => item.requiresFollowUp)
              || completedResults.some((res, i) => i !== idx && res?.requiresFollowUp === true);
            const reportedResult = tc.name === 'send_message'
              && !rawToolResult.requiresFollowUp
              && hasActiveOrFollowUpSiblings
              ? { ...rawToolResult, requiresFollowUp: true }
              : rawToolResult;
            reportToolCallOutcome(request.hooks, {
              requestedAtMs: stepRequestedAtMs,
              callId: tc.callId,
              name: tc.name,
              args: tc.args,
              result: reportedResult,
            });
            toolResults.push(toolResult);
          };

          const enqueueCommitStep = (fn: () => Promise<void>): Promise<void> => {
            const next = commitChain.catch(() => {}).then(fn);
            commitChain = next;
            return next;
          };

          const drainReadyCommits = async (): Promise<void> => {
            while (nextCommitIdx < result.toolCalls.length && completedResults[nextCommitIdx] !== undefined)
              await commitToolAt(nextCommitIdx++);
          };

          for (let idx = 0; idx < result.toolCalls.length; idx++) {
            const tc = result.toolCalls[idx]!;
            const mode = resolveToolExecutionMode(toolByName.get(tc.name), tc.args);
            const depsToWait: Promise<void>[] = [];
            if (mode !== 'parallel') {
              if (lastOrderedDone) depsToWait.push(lastOrderedDone);
              if (mode === 'barrier' && earlierParallelDone.length > 0)
                depsToWait.push(...earlierParallelDone);
            }

            const task = (async () => {
              if (depsToWait.length > 0)
                await Promise.allSettled(depsToWait);
              if (disposed || abortedByError) {
                remainingToFinish--;
                return;
              }
              try {
                let rawToolResult: ExecutedToolResult;
                try {
                  request.hooks.onToolStart?.(tc.name);
                  rawToolResult = await executeToolCall(tc.callId, tc.name, tc.args, request.tools, log);
                } finally {
                  remainingToFinish--;
                }
                completedResults[idx] = rawToolResult;
                await enqueueCommitStep(drainReadyCommits);
              } catch (error) {
                abortedByError = true;
                throw error;
              }
            })();

            scheduledTasks.push(task);
            if (mode !== 'parallel')
              lastOrderedDone = task;
            else
              earlierParallelDone.push(task);
          }

          const settled = await Promise.allSettled(scheduledTasks);
          let flushError: unknown;
          try {
            await enqueueCommitStep(async () => {
              for (let idx = 0; idx < result.toolCalls.length; idx++)
                await commitToolAt(idx);
            });
          } catch (error) {
            flushError = error;
          }
          const firstRejected = settled.find(
            (item): item is PromiseRejectedResult => item.status === 'rejected',
          );
          if (firstRejected) throw firstRejected.reason;
          if (flushError !== undefined) throw flushError;
          if (disposed) return;
        }

        const anyRequiresFollowUp = toolResults.some(item => item.requiresFollowUp);
        const interruptedNow = hasToolCalls && anyRequiresFollowUp;

        log.withFields({
          chatId: deps.chatId,
          step,
          hasToolCalls,
          usage: result.usage,
        }).log('Step completed');

        if (!interruptedNow) {
          if (hasToolCalls) {
            ctx.commitSession({
              sessionId: activeSessionId,
              cursorMs: targetCursorMs,
              seedSummary: targetSummary,
              lastFedEventId: targetLastFedEventId,
              lastInputTokens: result.usage.inputTokens,
              activeImageCount: turnImageCount,
              interrupted: false,
              activationAction: null,
            });
            log.withFields({ chatId: deps.chatId, step }).log('All tool calls completed without follow-up');
          }
          break;
        }

        if (request.hooks.checkInterrupt?.()) {
          log.withFields({ chatId: deps.chatId, step }).log('Turn interrupted before next step');
          break;
        }

        workingEntries = materializeWorkingEntries(persistedRows, deps.endpoint.model, protocol);
      }
    } finally {
      if (activeAbort === turnAbort) activeAbort = null;
    }
  };

  const compact = async (ctx: ManagedCompactionContext): Promise<AgentCompactionResult> => {
    assertNotDisposed();
    if (activeAbort)
      throw new Error(`LLM agent session for chat ${deps.chatId} already has an in-flight operation`);

    const compactAbort = new AbortController();
    activeAbort = compactAbort;

    try {
      const { request, activeSession, store } = ctx;
      const usage = createEmptyTokenUsage();
      const addUsage = (delta: TokenUsage): void => {
        usage.inputTokens += delta.inputTokens;
        usage.outputTokens += delta.outputTokens;
        usage.cacheReadTokens += delta.cacheReadTokens;
        usage.cacheWriteTokens += delta.cacheWriteTokens;
      };
      const logScope = {
        chatId: deps.chatId,
        ...(deps.subagentId ? { subagentId: deps.subagentId } : {}),
      };
      const labelBase = deps.subagentId ? `compact:${deps.chatId}:${deps.subagentId}` : `compact:${deps.chatId}`;
      const compactDumpId = `${dumpId}.compact`;

      const persistedRows = activeSession ? store.loadEntries(activeSession.id) : [];
      const liveEntries = materializeWorkingEntries(persistedRows, deps.endpoint.model, protocol);

      // Live compaction preserves the KV-cache prefix (matching system, tools, and
      // persisted entries) while keeping the compaction prompt in memory so the store stays untouched.
      if (liveEntries.length > 0) {
        const pendingCalls = protocol.findPendingToolCalls(liveEntries);
        if (pendingCalls.length > 0) {
          log.withFields({ ...logScope, pendingToolCalls: pendingCalls.length })
            .warn('Skipping live-prefix compaction due to pending tool calls; using fallback');
        } else {
          const liveContext = await ctx.resolveLiveContext();
          assertNotDisposed();
          if (liveContext) {
            const attempt1Entries = protocol.appendUserMessage(
              liveEntries,
              protocol.makeUserMessage([{ kind: 'text', text: request.prompt }]),
            );
            let result: LlmCallResult | null = null;
            try {
              result = await protocol.call({
                endpoint: deps.endpoint,
                entries: attempt1Entries,
                system: liveContext.systemPrompt,
                tools: liveContext.tools.map(toToolSchema),
                signal: compactAbort.signal,
                log,
                label: `${labelBase}:live`,
                dumpId: compactDumpId,
                promptCacheKey,
              });
            } catch (error) {
              if (isContextOverflowError(error)) {
                log.withError(error).withFields(logScope)
                  .warn('Live-prefix compaction hit context overflow; falling back to tool-less compaction');
              } else {
                throw error;
              }
            }
            assertNotDisposed();
            if (result) {
              addUsage(result.usage);
              const summary = result.text.trim();
              if (result.toolCalls.length === 0 && summary.length > 0)
                return { summary, usage, usedFallback: false };

              const reason = result.toolCalls.length > 0 ? 'tool_calls' : 'empty_output';
              log.withFields({
                ...logScope,
                reason,
                ...(result.toolCalls.length > 0 ? { tools: result.toolCalls.map(tc => tc.name) } : {}),
              }).warn('Live-prefix compaction rejected; falling back to tool-less compaction');
            }
          }
        }
      }

      // Tool-less fallback & cold-start path: Anthropic rejects 400 when raw
      // `tool_use`/`tool_result` entries appear without `tools`, so send plain user parts only.
      const fallbackPrompt = request.fallbackPrompt ?? request.prompt;
      const hasTranscript = liveEntries.length > 0;
      const fallbackPieces = (await request.getFallbackPieces?.({ hasTranscript })) ?? [];
      assertNotDisposed();

      const fallbackParts: InputPart[] = [];
      if (fallbackPieces.length > 0) {
        const budgeted = await enforceInputPartsImageBudget(
          fallbackPieces.map(pieceToInputPart),
          imageBudget,
        );
        assertNotDisposed();
        fallbackParts.push(...budgeted.parts);
      }
      if (hasTranscript && (request.includeTranscriptInFallback || fallbackPieces.length === 0)) {
        const transcript = protocol.formatEntriesAsText(liveEntries, {
          maxTotalChars: COMPACT_TRANSCRIPT_MAX_CHARS,
        });
        if (transcript)
          fallbackParts.push({ kind: 'text', text: `Session transcript:\n${transcript}` });
      }
      fallbackParts.push({ kind: 'text', text: fallbackPrompt });

      const fallbackEntry = protocol.makeUserMessage(fallbackParts);
      for (let attempt = 1; attempt <= MAX_COMPACTION_RETRIES; attempt++) {
        const result = await protocol.call({
          endpoint: deps.endpoint,
          entries: [fallbackEntry],
          system: request.fallbackSystem,
          signal: compactAbort.signal,
          log,
          label: `${labelBase}:fallback`,
          dumpId: compactDumpId,
        });
        assertNotDisposed();
        addUsage(result.usage);
        const summary = result.text.trim();
        if (summary.length > 0)
          return { summary, usage, usedFallback: true };
        log.withFields({ ...logScope, attempt, maxRetries: MAX_COMPACTION_RETRIES })
          .warn('Fallback LLM compaction returned empty content, retrying');
      }

      throw new Error('compaction produced empty summary');
    } finally {
      if (activeAbort === compactAbort) activeAbort = null;
    }
  };

  return createManagedAgentSession(deps.store, {
    adapterKind,
    modelDisplayName: deps.endpoint.model,
    modelKey: deps.endpoint.model,
    getSessionImageCount,
    runTurn,
    compact,
    onReset: async () => {
      cachedSessionId = null;
      cachedImageCount = 0;
    },
    dispose: async () => {
      disposed = true;
      cachedSessionId = null;
      cachedImageCount = 0;
      activeAbort?.abort();
    },
  });
};
