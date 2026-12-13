import type { Logger } from '@guiiai/logg';

import { EMPTY_WATERMARK } from './types';
import type { PrimarySession, PrimarySessionStore, PrimaryTurnRequest } from './types';
import type { PrimarySessionEntryRecord, PrimarySessionRecord } from '../../db/persistence';
import { callLlm } from '../../llm/call';
import type { LlmEndpoint } from '../../llm/types';
import type { PrimaryWatermark, RenderedContentPiece } from '../../rendering';
import { stripReasoning } from '../../unified-api/reasoning';
import type { ConversationEntry, InputMessage, InputPart, ToolResult } from '../../unified-api/types';
import { composeContext } from '../context';
import { executeToolCall, extractToolCalls, toToolSchema } from '../tools';

export const LLM_ADAPTER_KIND = 'llm';

const pieceToPart = (piece: RenderedContentPiece): InputPart =>
  piece.type === 'text'
    ? { kind: 'text', text: piece.text }
    : { kind: 'image', image: piece.image, detail: 'low' };

const collapseAdjacentUserMessages = (entries: ConversationEntry[]): ConversationEntry[] => {
  const result: ConversationEntry[] = [];
  for (const entry of entries) {
    const prev = result[result.length - 1];
    if (
      entry.kind === 'message'
      && entry.role === 'user'
      && prev?.kind === 'message'
      && prev.role === 'user'
    ) {
      result[result.length - 1] = {
        ...prev,
        parts: [...prev.parts, ...entry.parts],
      };
    } else {
      result.push(entry);
    }
  }
  return result;
};

const prepareStoredEntries = (
  rows: PrimarySessionEntryRecord[],
  currentModelName: string,
): ConversationEntry[] => {
  const prepared: ConversationEntry[] = [];
  for (const row of rows) {
    if (row.entry.kind === 'message' && row.entry.role === 'assistant' && row.modelName !== currentModelName) {
      const [stripped] = stripReasoning([row.entry]);
      if (stripped?.kind === 'message' && stripped.role === 'assistant' && stripped.parts.length > 0)
        prepared.push(stripped);
      continue;
    }
    prepared.push(row.entry);
  }
  return collapseAdjacentUserMessages(prepared);
};

const buildTurnInputMessage = (
  pieces: RenderedContentPiece[],
  envelopeText: string,
): InputMessage => {
  const parts: InputPart[] = pieces.map(pieceToPart);
  if (envelopeText.trim().length > 0)
    parts.push({ kind: 'text', text: envelopeText });
  if (parts.length === 0)
    parts.push({ kind: 'text', text: '[No new chatlog updates]' });
  return {
    kind: 'message',
    role: 'user',
    parts,
  };
};

export interface LlmPrimarySessionDeps {
  chatId: string;
  endpoint: LlmEndpoint;
  maxContextEstTokens: number;
  store: PrimarySessionStore;
  logger: Logger;
}

export const createLlmPrimarySession = (deps: LlmPrimarySessionDeps): PrimarySession => {
  const log = deps.logger.withContext('primary-llm');

  const getWatermark = (): PrimaryWatermark => {
    const saved = deps.store.loadSession(deps.chatId);
    if (!saved || saved.needsSeed || saved.adapterKind !== LLM_ADAPTER_KIND)
      return EMPTY_WATERMARK;
    return {
      lastFedEventId: saved.lastFedEventId,
      lastFedEventMs: saved.lastFedEventMs,
    };
  };

  const reset = async (compactionCursorMs: number): Promise<void> => {
    const saved = deps.store.loadSession(deps.chatId);
    const nextGeneration = (saved?.generation ?? 0) + 1;
    deps.store.deleteEntriesBefore(deps.chatId, nextGeneration);
    deps.store.upsertSession({
      chatId: deps.chatId,
      generation: nextGeneration,
      adapterKind: LLM_ADAPTER_KIND,
      modelName: deps.endpoint.model,
      systemHash: '',
      providerSessionId: null,
      compactionCursorMs,
      lastFedEventId: 0,
      lastFedEventMs: 0,
      needsSeed: true,
      updatedAt: Date.now(),
    });
  };

  const runTurn = async (request: PrimaryTurnRequest): Promise<void> => {
    const saved = deps.store.loadSession(deps.chatId);
    const shouldSeed = !saved
      || saved.needsSeed
      || saved.adapterKind !== LLM_ADAPTER_KIND
      || saved.compactionCursorMs !== request.compactionCursorMs;

    let generation: number;
    let nextSeq: number;
    let workingEntries: ConversationEntry[];
    let pendingPrefixToPersist: Array<{ modelName: string; entry: ConversationEntry }>;
    let targetWatermark: PrimaryWatermark;
    let targetCompactionCursorMs = request.compactionCursorMs;

    if (shouldSeed) {
      const seed = await request.getSeedContext();
      const composed = composeContext(
        seed.rc,
        seed.turnResponses,
        deps.maxContextEstTokens,
        deps.endpoint.model,
        seed.summary,
      );
      if (!composed) return;

      generation = (saved?.generation ?? 0) + 1;
      nextSeq = 0;
      targetCompactionCursorMs = seed.compactionCursorMs;
      targetWatermark = seed.watermark;

      const envelopeEntry: InputMessage = {
        kind: 'message',
        role: 'user',
        parts: [{ kind: 'text', text: request.envelopeText }],
      };
      const seedEntries = collapseAdjacentUserMessages([...composed.entries, envelopeEntry]);
      workingEntries = [...seedEntries];
      // Preserve model ownership per entry so cross-model switches strip reasoning safely.
      pendingPrefixToPersist = seedEntries.map(entry => ({
        modelName: entry.kind === 'message' && entry.role === 'assistant'
          ? deps.endpoint.model
          : 'input',
        entry,
      }));
    } else {
      generation = saved.generation;
      const storedRows = await deps.store.loadEntries(deps.chatId, generation);
      nextSeq = storedRows.length > 0 ? storedRows[storedRows.length - 1]!.seq + 1 : 0;
      const historyEntries = prepareStoredEntries(storedRows, deps.endpoint.model);
      const turnInput = buildTurnInputMessage(request.delta.pieces, request.envelopeText);
      workingEntries = collapseAdjacentUserMessages([...historyEntries, turnInput]);
      pendingPrefixToPersist = [{ modelName: 'input', entry: turnInput }];
      targetWatermark = request.delta.watermark;
    }

    const toolSchemas = request.tools.map(toToolSchema);
    let prefixPersisted = false;

    for (let step = 1; ; step++) {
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

      const toolCalls = extractToolCalls(result.entries);
      const toolResults: ToolResult[] = [];
      for (const toolCall of toolCalls) {
        request.hooks.onToolStart?.(toolCall.name);
        const toolResult = await executeToolCall(
          toolCall.callId,
          toolCall.name,
          toolCall.args,
          request.tools,
          log,
        );
        if (toolCall.name === 'send_message')
          request.hooks.onSendMessageCompleted?.(toolResult.requiresFollowUp);
        request.hooks.onToolEnd?.(toolCall.name);
        toolResults.push(toolResult);
      }

      const stepEntries: ConversationEntry[] = [...result.entries, ...toolResults];
      const hasToolCalls = toolCalls.length > 0;
      const anyRequiresFollowUp = toolResults.some(item => item.requiresFollowUp);

      log.withFields({
        chatId: deps.chatId,
        step,
        hasToolCalls,
        newEntries: stepEntries.length,
        usage: result.usage,
      }).log('Step completed');

      const entriesToAppend: Array<{ modelName: string; entry: ConversationEntry }> = [];
      if (!prefixPersisted) {
        if (shouldSeed) deps.store.deleteEntriesBefore(deps.chatId, generation);
        entriesToAppend.push(...pendingPrefixToPersist);
      }
      for (const entry of stepEntries) {
        entriesToAppend.push({
          modelName: entry.kind === 'message' && entry.role === 'assistant'
            ? deps.endpoint.model
            : 'tool',
          entry,
        });
      }

      await deps.store.appendEntries(deps.chatId, generation, nextSeq, entriesToAppend);
      nextSeq += entriesToAppend.length;

      if (!prefixPersisted) {
        prefixPersisted = true;
        const record: PrimarySessionRecord = {
          chatId: deps.chatId,
          generation,
          adapterKind: LLM_ADAPTER_KIND,
          modelName: deps.endpoint.model,
          systemHash: '',
          providerSessionId: null,
          compactionCursorMs: targetCompactionCursorMs,
          lastFedEventId: targetWatermark.lastFedEventId,
          lastFedEventMs: targetWatermark.lastFedEventMs,
          needsSeed: false,
          updatedAt: Date.now(),
        };
        deps.store.upsertSession(record);
      }

      await request.hooks.persistTurnResponse({
        requestedAtMs: stepRequestedAtMs,
        entries: stepEntries,
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        cacheReadTokens: result.usage.cacheReadTokens,
        cacheWriteTokens: result.usage.cacheWriteTokens,
        modelName: deps.endpoint.model,
      });
      request.hooks.onProcessedAt(stepRequestedAtMs);

      if (!hasToolCalls || !anyRequiresFollowUp) {
        if (hasToolCalls && !anyRequiresFollowUp)
          log.withFields({ chatId: deps.chatId, step }).log('All tool calls completed without follow-up');
        break;
      }

      if (request.hooks.checkInterrupt()) {
        log.withFields({ chatId: deps.chatId, step }).log('Turn interrupted by new messages');
        break;
      }

      workingEntries = [...workingEntries, ...stepEntries];
    }
  };

  return {
    adapterKind: LLM_ADAPTER_KIND,
    modelDisplayName: deps.endpoint.model,
    supportsSteering: false,
    getWatermark,
    runTurn,
    reset,
    dispose: async () => {},
  };
};
