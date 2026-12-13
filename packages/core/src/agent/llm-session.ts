import type { AgentSession, ContextPiece } from '@cahciua/contracts';
import type { AgentSessionEntryRecord, AgentSessionStore } from '@cahciua/db';
import { getLlmProtocol } from '@cahciua/llm';
import type { InputPart, LlmCallResult, LlmEndpoint, LlmProtocol, NativeEntry, ProviderFormat } from '@cahciua/llm';
import type { Logger } from '@guiiai/logg';

import { createManagedAgentSession } from './managed-session';
import type { ManagedTurnContext } from './managed-session';
import { reportToolCallOutcome } from './tool-hooks';
import { buildFlattenedParts, pieceToInputPart } from '../context';
import { executeToolCall, toToolSchema } from '../tools';
import type { CahciuaTool, ExecutedToolResult } from '../tools';

const LLM_ADAPTER_KIND: Record<ProviderFormat, string> = {
  'anthropic-messages': 'llm:anthropic-messages',
  'responses': 'llm:openai-responses',
  'openai-chat': 'llm:openai-chat',
};

const stripForeignModelReasoning = (
  rows: AgentSessionEntryRecord[],
  currentModel: string,
  protocol: LlmProtocol,
): NativeEntry[] => {
  const out: NativeEntry[] = [];
  for (const row of rows) {
    if (row.modelName !== 'input' && row.modelName !== 'tool' && row.modelName !== currentModel) {
      const stripped = protocol.stripReasoning(row.entry);
      if (stripped) out.push(stripped);
      continue;
    }
    out.push(row.entry);
  }
  return out;
};

const buildTurnInputParts = (pieces: ContextPiece[], envelopeText: string): InputPart[] => {
  const parts: InputPart[] = pieces.map(pieceToInputPart);
  if (envelopeText.trim().length > 0) parts.push({ kind: 'text', text: envelopeText });
  if (parts.length === 0) parts.push({ kind: 'text', text: '[No new chatlog updates]' });
  return parts;
};

export interface LlmAgentSessionDeps {
  chatId: string;
  endpoint: LlmEndpoint;
  maxContextEstTokens: number;
  store: AgentSessionStore;
  logger: Logger;
}

export const createLlmAgentSession = (deps: LlmAgentSessionDeps): AgentSession<CahciuaTool> => {
  const protocol = getLlmProtocol(deps.endpoint.apiFormat);
  const log = deps.logger.withContext('agent-llm');
  let disposed = false;
  let activeAbort: AbortController | null = null;

  const runTurn = async (ctx: ManagedTurnContext): Promise<void> => {
    if (disposed) return;

    const turnAbort = new AbortController();
    activeAbort = turnAbort;

    try {
      const { request, warmSession } = ctx;
      let sessionId: number | null;
      let workingEntries: NativeEntry[];
      let pendingPrefix: AgentSessionEntryRecord[];
      let targetLastFedEventId: number;
      let targetCursorMs: number;
      let targetSummary: string | null;

      if (!warmSession) {
        const seed = await request.getSeedContext();
        if (disposed) return;
        const historyParts = buildFlattenedParts(seed.segments, deps.maxContextEstTokens, seed.summary);
        if (!historyParts) return;

        sessionId = ctx.resolvePendingSeedRowId(seed.cursorMs);
        targetCursorMs = seed.cursorMs;
        targetSummary = seed.summary ?? null;
        targetLastFedEventId = seed.lastFedEventId;

        const seedEntry = protocol.makeUserMessage([
          ...historyParts,
          { kind: 'text', text: request.envelopeText },
        ]);
        workingEntries = [seedEntry];
        pendingPrefix = [{ modelName: 'input', entry: seedEntry }];
      } else {
        const delta = request.getDelta();
        const storedRows = ctx.store.loadEntries(warmSession.id);
        const history = stripForeignModelReasoning(storedRows, deps.endpoint.model, protocol);
        const turnInput = protocol.makeUserMessage(buildTurnInputParts(delta.pieces, request.envelopeText));
        sessionId = warmSession.id;
        targetCursorMs = warmSession.cursorMs;
        targetSummary = warmSession.seedSummary;
        workingEntries = protocol.appendUserMessage(history, turnInput);
        pendingPrefix = [{ modelName: 'input', entry: turnInput }];
        targetLastFedEventId = delta.lastFedEventId;
      }

      const toolSchemas = request.tools.map(toToolSchema);
      let prefixPersisted = false;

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
            dumpId: deps.chatId,
          });
        } catch (error) {
          if (disposed) return;
          throw error;
        }
        if (disposed) return;

        const toolResults: ExecutedToolResult[] = [];
        for (const tc of result.toolCalls) {
          if (disposed) return;
          request.hooks.onToolStart(tc.name);
          const toolResult = await executeToolCall(tc.callId, tc.name, tc.args, request.tools, log);
          if (disposed) return;
          reportToolCallOutcome(request.hooks, {
            requestedAtMs: stepRequestedAtMs,
            callId: tc.callId,
            name: tc.name,
            args: tc.args,
            result: toolResult,
          });
          toolResults.push(toolResult);
        }

        const toolResultEntries = protocol.makeToolResultEntries(toolResults);
        const hasToolCalls = result.toolCalls.length > 0;
        const anyRequiresFollowUp = toolResults.some(item => item.requiresFollowUp);

        log.withFields({
          chatId: deps.chatId,
          step,
          hasToolCalls,
          usage: result.usage,
        }).log('Step completed');

        // Defer session row allocation until step 1 succeeds so a failed step 1
        // neither archives the prior active row nor leaves an empty session.
        sessionId ??= ctx.createNeedsSeedRow({
          cursorMs: targetCursorMs,
          seedSummary: targetSummary,
        }).id;

        const toAppend: AgentSessionEntryRecord[] = [];
        if (!prefixPersisted) toAppend.push(...pendingPrefix);
        for (const entry of result.entries)
          toAppend.push({ modelName: deps.endpoint.model, entry });
        for (const entry of toolResultEntries)
          toAppend.push({ modelName: 'tool', entry });

        ctx.store.appendEntries(sessionId, toAppend);
        prefixPersisted = true;

        const interruptedNow = hasToolCalls && anyRequiresFollowUp;
        ctx.commitSession({
          sessionId,
          cursorMs: targetCursorMs,
          seedSummary: targetSummary,
          lastFedEventId: targetLastFedEventId,
          lastInputTokens: result.usage.inputTokens,
          interrupted: interruptedNow,
        });
        request.hooks.onProcessedEventId(targetLastFedEventId);

        if (!interruptedNow) {
          if (hasToolCalls) log.withFields({ chatId: deps.chatId, step }).log('All tool calls completed without follow-up');
          break;
        }

        if (request.hooks.checkInterrupt?.()) {
          log.withFields({ chatId: deps.chatId, step }).log('Turn interrupted by new messages');
          break;
        }

        workingEntries = [...workingEntries, ...result.entries, ...toolResultEntries];
      }
    } finally {
      if (activeAbort === turnAbort) activeAbort = null;
    }
  };

  return createManagedAgentSession(deps.store, {
    adapterKind: LLM_ADAPTER_KIND[deps.endpoint.apiFormat],
    modelDisplayName: deps.endpoint.model,
    modelKey: deps.endpoint.model,
    runTurn,
    dispose: async () => {
      disposed = true;
      activeAbort?.abort();
    },
  });
};
