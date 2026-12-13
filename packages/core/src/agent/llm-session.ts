import type { AgentSession, ContextPiece } from '@cahciua/contracts';
import type { AgentSessionEntryRecord, AgentSessionStore } from '@cahciua/db';
import { callLlm, stripReasoning } from '@cahciua/llm';
import type { ConversationEntry, InputMessage, InputPart, LlmEndpoint, ToolResult } from '@cahciua/llm';
import type { Logger } from '@guiiai/logg';

import { createManagedAgentSession } from './managed-session';
import type { ManagedTurnContext } from './managed-session';
import { reportToolCallOutcome } from './tool-hooks';
import { buildFlattenedEntries, pieceToInputPart } from '../context';
import { executeToolCall, extractToolCalls, toToolSchema } from '../tools';
import type { CahciuaTool } from '../tools';

const LLM_ADAPTER_KIND = 'llm';

const collapseAdjacentUserMessages = (entries: ConversationEntry[]): ConversationEntry[] => {
  const result: ConversationEntry[] = [];
  for (const entry of entries) {
    const prev = result[result.length - 1];
    if (entry.kind === 'message' && entry.role === 'user' && prev?.kind === 'message' && prev.role === 'user') {
      result[result.length - 1] = { ...prev, parts: [...prev.parts, ...entry.parts] };
    } else {
      result.push(entry);
    }
  }
  return result;
};

const stripForeignModelReasoning = (rows: AgentSessionEntryRecord[], currentModel: string): ConversationEntry[] => {
  const out: ConversationEntry[] = [];
  for (const row of rows) {
    if (row.entry.kind === 'message' && row.entry.role === 'assistant' && row.modelName !== currentModel) {
      const [stripped] = stripReasoning([row.entry]);
      if (stripped?.kind === 'message' && stripped.role === 'assistant' && stripped.parts.length > 0)
        out.push(stripped);
      continue;
    }
    out.push(row.entry);
  }
  return out;
};

const buildTurnInputMessage = (pieces: ContextPiece[], envelopeText: string): InputMessage => {
  const parts: InputPart[] = pieces.map(pieceToInputPart);
  if (envelopeText.trim().length > 0) parts.push({ kind: 'text', text: envelopeText });
  if (parts.length === 0) parts.push({ kind: 'text', text: '[No new chatlog updates]' });
  return { kind: 'message', role: 'user', parts };
};

export interface LlmAgentSessionDeps {
  chatId: string;
  endpoint: LlmEndpoint;
  maxContextEstTokens: number;
  store: AgentSessionStore;
  logger: Logger;
}

export const createLlmAgentSession = (deps: LlmAgentSessionDeps): AgentSession<CahciuaTool> => {
  const log = deps.logger.withContext('agent-llm');
  let disposed = false;

  const runTurn = async (ctx: ManagedTurnContext): Promise<void> => {
    if (disposed) return;

    const { request, warmSession } = ctx;
    let sessionId: number | null;
    let workingEntries: ConversationEntry[];
    let pendingPrefix: AgentSessionEntryRecord[];
    let targetLastFedEventId: number;
    let targetCursorMs: number;
    let targetSummary: string | null;

    if (!warmSession) {
      const seed = await request.getSeedContext();
      if (disposed) return;
      const historyMsg = buildFlattenedEntries(seed.segments, deps.maxContextEstTokens, seed.summary);
      if (!historyMsg) return;

      sessionId = ctx.resolvePendingSeedRowId(seed.cursorMs);
      targetCursorMs = seed.cursorMs;
      targetSummary = seed.summary ?? null;
      targetLastFedEventId = seed.lastFedEventId;

      const envelopeEntry: InputMessage = {
        kind: 'message',
        role: 'user',
        parts: [{ kind: 'text', text: request.envelopeText }],
      };
      const seedEntries = collapseAdjacentUserMessages([historyMsg, envelopeEntry]);
      workingEntries = [...seedEntries];
      pendingPrefix = seedEntries.map(entry => ({ modelName: 'input', entry }));
    } else {
      const delta = request.getDelta();
      const storedRows = await ctx.store.loadEntries(warmSession.id);
      if (disposed) return;
      const history = stripForeignModelReasoning(storedRows, deps.endpoint.model);
      const turnInput = buildTurnInputMessage(delta.pieces, request.envelopeText);
      sessionId = warmSession.id;
      targetCursorMs = warmSession.cursorMs;
      targetSummary = warmSession.seedSummary;
      workingEntries = collapseAdjacentUserMessages([...history, turnInput]);
      pendingPrefix = [{ modelName: 'input', entry: turnInput }];
      targetLastFedEventId = delta.lastFedEventId;
    }

    const toolSchemas = request.tools.map(toToolSchema);
    let prefixPersisted = false;

    for (let step = 1; ; step++) {
      if (disposed) return;
      const stepRequestedAtMs = Date.now();
      const result = await callLlm(
        deps.endpoint,
        workingEntries,
        request.systemPrompt,
        toolSchemas,
        {
          log,
          label: `step:${step}`,
          dumpId: deps.chatId,
          maxImagesAllowed: deps.endpoint.maxImagesAllowed,
        },
      );
      if (disposed) return;

      const toolCalls = extractToolCalls(result.entries);
      const toolResults: ToolResult[] = [];
      for (const tc of toolCalls) {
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

      const stepEntries: ConversationEntry[] = [...result.entries, ...toolResults];
      const hasToolCalls = toolCalls.length > 0;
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
      for (const entry of stepEntries) {
        toAppend.push({
          modelName: entry.kind === 'message' && entry.role === 'assistant' ? deps.endpoint.model : 'tool',
          entry,
        });
      }

      await ctx.store.appendEntries(sessionId, toAppend);
      prefixPersisted = true;
      if (disposed) return;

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

      workingEntries = [...workingEntries, ...stepEntries];
    }
  };

  return createManagedAgentSession(deps.store, {
    adapterKind: LLM_ADAPTER_KIND,
    modelDisplayName: deps.endpoint.model,
    modelKey: deps.endpoint.model,
    runTurn,
    dispose: async () => {
      disposed = true;
    },
  });
};
