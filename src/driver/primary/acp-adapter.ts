import { createHash } from 'node:crypto';

import type { Logger } from '@guiiai/logg';

import { EMPTY_WATERMARK } from './types';
import type { PrimarySeedContext, PrimarySession, PrimarySessionStore, PrimaryTurnDelta, PrimaryTurnHooks, PrimaryTurnRequest } from './types';
import { AcpSessionNotFoundError } from '../../acp';
import type { AcpClient, AcpContentBlock, AcpMcpServerConfig, AcpSessionUpdate } from '../../acp';
import type { AcpEndpoint } from '../../config/config';
import type { LoopbackMcpServer, RegisteredMcpEndpoint } from '../../mcp';
import { truncateUtf8HeadTail } from '../../mcp';
import type { PrimaryWatermark, RenderedContentPiece } from '../../rendering';
import type { ConversationEntry, OutputMessage, OutputPart, ToolCallPart, ToolResult as IRToolResult } from '../../unified-api/types';
import { synthesizeToolCallSegments } from '../context';
import { executeToolCall } from '../tools';
import type { CahciuaTool } from '../tools';

const MCP_SERVER_NAME = 'cahciua';
const MAX_ACP_PROMPT_IMAGES = 8;

const computeSystemHash = (meta: Record<string, unknown> | undefined): string =>
  createHash('sha256').update(JSON.stringify(meta ?? null)).digest('hex');

// Normalize ACP usage to Cahciua's uniform billable-input token semantics.
// AGY reports uncached inputTokens separately from cachedReadTokens/cachedWriteTokens
// (inputTokens + cachedReadTokens + cachedWriteTokens + outputTokens <= totalTokens).
const normalizeAcpInputTokens = (usage: {
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  totalTokens: number;
}): number => {
  const cached = usage.cachedReadTokens + usage.cachedWriteTokens;
  if (cached > 0 && usage.totalTokens > 0
    && usage.inputTokens + cached + usage.outputTokens <= usage.totalTokens)
    return usage.inputTokens + cached;
  return usage.inputTokens;
};

const formatModelKey = (endpoint: AcpEndpoint): string =>
  `${endpoint.model ?? ''}|${endpoint.thoughtLevel ?? ''}`;

const piecesToAcpBlocks = async (
  pieces: RenderedContentPiece[],
  headerText: string | undefined,
  trailerText: string | undefined,
  maxBytes: number,
): Promise<AcpContentBlock[]> => {
  const imageIndices: number[] = [];
  for (let i = 0; i < pieces.length; i++) {
    if (pieces[i]!.type === 'image') imageIndices.push(i);
  }
  const keepImages = new Set(imageIndices.slice(-MAX_ACP_PROMPT_IMAGES));

  const rawTextParts: string[] = [];
  if (headerText) rawTextParts.push(headerText);

  const imageBlocks: AcpContentBlock[] = [];
  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i]!;
    if (piece.type === 'text') {
      rawTextParts.push(piece.text);
    } else if (keepImages.has(i)) {
      const png = await piece.image.png().toBuffer();
      imageBlocks.push({
        type: 'image',
        mimeType: 'image/png',
        data: png.toString('base64'),
      });
    }
  }
  if (trailerText) rawTextParts.push(trailerText);

  const combinedText = truncateUtf8HeadTail(rawTextParts.join('\n\n'), maxBytes);
  const blocks: AcpContentBlock[] = [];
  if (combinedText.trim().length > 0)
    blocks.push({ type: 'text', text: combinedText });
  blocks.push(...imageBlocks);
  return blocks.length > 0 ? blocks : [{ type: 'text', text: '[No new chatlog updates]' }];
};

const buildAcpSeedBlocks = async (
  seed: PrimarySeedContext,
  envelopeText: string,
  maxBytes: number,
): Promise<AcpContentBlock[]> => {
  const synthTools = synthesizeToolCallSegments(seed.turnResponses);
  const timeline: Array<{ time: number; order: number; content: RenderedContentPiece[] }> = [];

  for (const seg of seed.rc)
    timeline.push({ time: seg.receivedAtMs, order: 0, content: seg.content });
  for (const seg of synthTools)
    timeline.push({ time: seg.receivedAtMs, order: 1, content: seg.content });

  timeline.sort((a, b) => (a.time !== b.time ? a.time - b.time : a.order - b.order));

  const summaryBlock = seed.summary ? `[Conversation summary]\n${seed.summary}` : '';
  const summaryBytes = summaryBlock ? Buffer.byteLength(summaryBlock, 'utf8') + 2 : 0;
  const envelopeBytes = Buffer.byteLength(envelopeText, 'utf8') + 2;
  const historyHeader = '[Conversation history before this session]';
  const historyHeaderBytes = Buffer.byteLength(historyHeader, 'utf8') + 2;
  const historyBudget = Math.max(4_096, maxBytes - summaryBytes - envelopeBytes - historyHeaderBytes);

  // Keep the most recent history segments that fit inside the single-prompt byte budget.
  const keptIndices: number[] = [];
  let usedBytes = 0;
  for (let i = timeline.length - 1; i >= 0; i--) {
    const segTextBytes = timeline[i]!.content.reduce((acc, piece) =>
      acc + (piece.type === 'text' ? Buffer.byteLength(piece.text, 'utf8') + 1 : 0), 0);
    if (keptIndices.length > 0 && usedBytes + segTextBytes > historyBudget) break;
    keptIndices.push(i);
    usedBytes += segTextBytes;
  }
  keptIndices.reverse();

  const keptPieces: RenderedContentPiece[] = [];
  for (const idx of keptIndices)
    keptPieces.push(...timeline[idx]!.content);

  const headerParts: string[] = [];
  if (summaryBlock) headerParts.push(summaryBlock);
  if (keptPieces.length > 0) headerParts.push(historyHeader);

  return await piecesToAcpBlocks(
    keptPieces,
    headerParts.length > 0 ? headerParts.join('\n\n') : undefined,
    envelopeText,
    maxBytes,
  );
};

interface ShadowToolBatch {
  text: string;
  calls: ToolCallPart[];
  results: IRToolResult[];
  pendingCount: number;
}

interface ActiveTurnRuntime {
  sessionId: string;
  tools: CahciuaTool[];
  hooks: PrimaryTurnHooks;
  watermark: PrimaryWatermark;
  inFlightTools: number;
  turnWindingDown: boolean;
  pendingText: string[];
  shadowEntries: ConversationEntry[];
  currentBatch: ShadowToolBatch | null;
  callSeq: number;
}

export interface AcpPrimarySessionDeps {
  chatId: string;
  endpoint: AcpEndpoint;
  client: AcpClient;
  mcpServer: LoopbackMcpServer;
  store: PrimarySessionStore;
  logger: Logger;
}

export const createAcpPrimarySession = (deps: AcpPrimarySessionDeps): PrimarySession => {
  const adapterKind = `acp:${deps.endpoint.provider}:${deps.endpoint.name}`;
  const modelDisplayName = deps.endpoint.model ?? `acp:${deps.endpoint.provider}`;
  const log = deps.logger.withContext(`primary-acp:${deps.chatId}`);

  let mcpEndpoint: RegisteredMcpEndpoint | null = null;
  let currentTools: CahciuaTool[] = [];
  let activeProviderSessionId: string | null = null;
  let activeTurn: ActiveTurnRuntime | null = null;

  const getWatermark = (): PrimaryWatermark => {
    if (activeTurn) return activeTurn.watermark;
    const saved = deps.store.loadSession(deps.chatId);
    if (!saved || saved.needsSeed || saved.adapterKind !== adapterKind)
      return EMPTY_WATERMARK;
    return {
      lastFedEventId: saved.lastFedEventId,
      lastFedEventMs: saved.lastFedEventMs,
    };
  };

  const flushBatchIfSettled = (turn: ActiveTurnRuntime): void => {
    const batch = turn.currentBatch;
    if (!batch || batch.pendingCount > 0) return;
    const parts: OutputPart[] = [];
    if (batch.text.trim().length > 0)
      parts.push({ kind: 'text', text: batch.text });
    parts.push(...batch.calls);
    const assistantMsg: OutputMessage = {
      kind: 'message',
      role: 'assistant',
      parts,
      reasoning: undefined,
    };
    turn.shadowEntries.push(assistantMsg, ...batch.results);
    turn.currentBatch = null;
  };

  const handleMcpToolCall = async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<IRToolResult> => {
    const turn = activeTurn;
    const tools = turn?.tools ?? currentTools;
    const callId = `acp-${Date.now()}-${turn ? ++turn.callSeq : 0}`;
    const argsJson = JSON.stringify(args);

    if (turn) {
      deps.client.touchTurnActivity(turn.sessionId);
      turn.inFlightTools++;
      turn.turnWindingDown = false;
      turn.hooks.onToolStart?.(name);

      if (!turn.currentBatch) {
        turn.currentBatch = {
          text: turn.pendingText.join(''),
          calls: [],
          results: [],
          pendingCount: 0,
        };
        turn.pendingText = [];
      }
      turn.currentBatch.calls.push({ kind: 'toolCall', callId, name, args: argsJson });
      turn.currentBatch.pendingCount++;
    }

    let result: IRToolResult;
    try {
      result = await executeToolCall(callId, name, argsJson, tools, log);
    } finally {
      if (turn) deps.client.touchTurnActivity(turn.sessionId);
    }

    if (turn) {
      if (name === 'send_message')
        turn.hooks.onSendMessageCompleted?.(result.requiresFollowUp);
      turn.inFlightTools = Math.max(0, turn.inFlightTools - 1);
      if (name === 'send_message' && !result.requiresFollowUp && turn.inFlightTools === 0)
        turn.turnWindingDown = true;
      turn.hooks.onToolEnd?.(name);

      if (turn.currentBatch) {
        // Completed ACP turns never leave a cooperative mid-step loop pending;
        // store requiresFollowUp=false in shadow TRs so Probe/scheduler never
        // mistake a silent ACP turn (e.g. ban_spammer) for an interrupted loop.
        turn.currentBatch.results.push({ ...result, requiresFollowUp: false });
        turn.currentBatch.pendingCount--;
        flushBatchIfSettled(turn);
      }
    }

    return result;
  };

  const ensureMcpBinding = async (tools: CahciuaTool[]): Promise<AcpMcpServerConfig[]> => {
    currentTools = tools;
    const instructions = deps.client.provider.buildMcpInstructions(tools, MCP_SERVER_NAME);
    mcpEndpoint ??= await deps.mcpServer.registerChat(deps.chatId, {
      get tools() { return currentTools; },
      callTool: handleMcpToolCall,
      instructions,
    });
    return [{
      type: 'http',
      name: MCP_SERVER_NAME,
      url: mcpEndpoint.url,
      headers: [],
    }];
  };

  const applyConfigOptions = async (sessionId: string): Promise<void> => {
    const options = deps.client.provider.buildConfigOptions(deps.endpoint);
    for (const option of options)
      await deps.client.setConfigOption(sessionId, option.configId, option.value);
  };

  const reset = async (compactionCursorMs: number): Promise<void> => {
    const saved = deps.store.loadSession(deps.chatId);
    const oldSessionId = activeProviderSessionId ?? (saved?.adapterKind === adapterKind ? saved.providerSessionId : null);
    activeProviderSessionId = null;
    if (oldSessionId) await deps.client.closeSession(oldSessionId);

    const nextGeneration = (saved?.generation ?? 0) + 1;
    deps.store.deleteEntriesBefore(deps.chatId, nextGeneration);
    deps.store.upsertSession({
      chatId: deps.chatId,
      generation: nextGeneration,
      adapterKind,
      modelName: formatModelKey(deps.endpoint),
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
    const cwd = await deps.client.ensureWorkspace();
    const mcpServers = await ensureMcpBinding(request.tools);
    const sessionMeta = deps.client.provider.buildSessionMeta(request.systemPrompt, request.tools, MCP_SERVER_NAME);
    const systemHash = computeSystemHash(sessionMeta);
    const targetModelKey = formatModelKey(deps.endpoint);

    const saved = deps.store.loadSession(deps.chatId);
    let needsFreshSession = !saved
      || saved.needsSeed
      || saved.adapterKind !== adapterKind
      || !saved.providerSessionId
      || saved.systemHash !== systemHash
      || saved.compactionCursorMs !== request.compactionCursorMs;

    let sessionId: string | null = null;
    let generation = saved?.generation ?? 0;

    if (!needsFreshSession && saved?.providerSessionId) {
      sessionId = saved.providerSessionId;
      try {
        if (activeProviderSessionId !== sessionId) {
          await deps.client.resumeSession(sessionId, { cwd, mcpServers, meta: sessionMeta });
          activeProviderSessionId = sessionId;
        }
        if (saved.modelName !== targetModelKey)
          await applyConfigOptions(sessionId);
      } catch (error) {
        if (error instanceof AcpSessionNotFoundError) {
          log.withFields({ sessionId }).warn('Persisted ACP session not found (-32002); creating fresh session with seed');
        } else {
          log.withError(error).withFields({ sessionId }).warn('Failed to resume or reconfigure ACP session; recreating with seed');
          await deps.client.closeSession(sessionId);
        }
        activeProviderSessionId = null;
        sessionId = null;
        needsFreshSession = true;
      }
    }

    let promptBlocks: AcpContentBlock[];
    let initialWatermark: PrimaryWatermark;
    let targetCompactionCursorMs = request.compactionCursorMs;

    if (needsFreshSession) {
      const oldSessionId = activeProviderSessionId ?? (saved?.adapterKind === adapterKind ? saved.providerSessionId : null);
      activeProviderSessionId = null;
      if (oldSessionId) await deps.client.closeSession(oldSessionId);

      const seed = await request.getSeedContext();
      generation = (saved?.generation ?? 0) + 1;
      deps.store.deleteEntriesBefore(deps.chatId, generation);

      sessionId = await deps.client.createSession({ cwd, mcpServers, meta: sessionMeta });
      activeProviderSessionId = sessionId;
      await applyConfigOptions(sessionId);

      promptBlocks = await buildAcpSeedBlocks(seed, request.envelopeText, deps.client.provider.maxPromptBytes);
      initialWatermark = seed.watermark;
      targetCompactionCursorMs = seed.compactionCursorMs;
    } else {
      promptBlocks = await piecesToAcpBlocks(
        request.delta.pieces,
        undefined,
        request.envelopeText,
        deps.client.provider.maxPromptBytes,
      );
      initialWatermark = request.delta.watermark;
    }

    const turnRuntime: ActiveTurnRuntime = {
      sessionId: sessionId!,
      tools: request.tools,
      hooks: request.hooks,
      watermark: initialWatermark,
      inFlightTools: 0,
      turnWindingDown: false,
      pendingText: [],
      shadowEntries: [],
      currentBatch: null,
      callSeq: 0,
    };
    activeTurn = turnRuntime;

    const requestedAtMs = Date.now();
    const onUpdate = (notification: AcpSessionUpdate): void => {
      const update = notification.update;
      if (update.sessionUpdate === 'agent_message_chunk') {
        const content = update.content as { type?: unknown; text?: unknown } | undefined;
        if (content?.type === 'text' && typeof content.text === 'string')
          turnRuntime.pendingText.push(content.text);
      }
    };

    try {
      const result = await deps.client.runTurn(sessionId!, promptBlocks, {
        timeoutMs: deps.endpoint.turnTimeoutSec * 1000,
        onUpdate,
      });

      flushBatchIfSettled(turnRuntime);
      const trailingText = turnRuntime.pendingText.join('').trim();
      if (trailingText.length > 0) {
        turnRuntime.shadowEntries.push({
          kind: 'message',
          role: 'assistant',
          parts: [{ kind: 'text', text: trailingText }],
          reasoning: undefined,
        });
      }

      log.withFields({
        sessionId,
        stopReason: result.stopReason,
        shadowEntries: turnRuntime.shadowEntries.length,
        usage: result.usage,
      }).log('ACP turn completed');

      await request.hooks.persistTurnResponse({
        requestedAtMs,
        entries: turnRuntime.shadowEntries,
        inputTokens: normalizeAcpInputTokens(result.usage),
        outputTokens: result.usage.outputTokens,
        cacheReadTokens: result.usage.cachedReadTokens,
        cacheWriteTokens: result.usage.cachedWriteTokens,
        modelName: `acp:${deps.endpoint.provider}:${modelDisplayName}`,
      });
      request.hooks.onProcessedAt(requestedAtMs);

      deps.store.upsertSession({
        chatId: deps.chatId,
        generation,
        adapterKind,
        modelName: targetModelKey,
        systemHash,
        providerSessionId: sessionId,
        compactionCursorMs: targetCompactionCursorMs,
        lastFedEventId: turnRuntime.watermark.lastFedEventId,
        lastFedEventMs: turnRuntime.watermark.lastFedEventMs,
        needsSeed: false,
        updatedAt: Date.now(),
      });
    } catch (error) {
      // Mark the ACP session for clean re-seed on next wake-up so a half-failed
      // or timed-out turn never duplicates prompts or desyncs session state.
      activeProviderSessionId = null;
      if (sessionId) await deps.client.closeSession(sessionId);
      deps.store.upsertSession({
        chatId: deps.chatId,
        generation: generation + 1,
        adapterKind,
        modelName: targetModelKey,
        systemHash,
        providerSessionId: null,
        compactionCursorMs: targetCompactionCursorMs,
        lastFedEventId: 0,
        lastFedEventMs: 0,
        needsSeed: true,
        updatedAt: Date.now(),
      });
      throw error;
    } finally {
      if (activeTurn === turnRuntime) activeTurn = null;
    }
  };

  const steer = async (delta: PrimaryTurnDelta): Promise<boolean> => {
    const turn = activeTurn;
    if (!turn || turn.turnWindingDown || !delta.hasExternalContent) return false;
    const blocks = await piecesToAcpBlocks(
      delta.pieces,
      '[New messages arrived while you were working. Review them and adjust your current response or work as needed.]',
      undefined,
      deps.client.provider.maxPromptBytes,
    );
    if (activeTurn !== turn || turn.turnWindingDown) return false;
    const sent = deps.client.steerTurn(turn.sessionId, blocks);
    if (!sent) return false;
    turn.watermark = delta.watermark;
    log.withFields({
      sessionId: turn.sessionId,
      lastFedEventId: delta.watermark.lastFedEventId,
    }).log('Steered active ACP turn with new messages');
    return true;
  };

  const dispose = async (): Promise<void> => {
    activeProviderSessionId = null;
    activeTurn = null;
    if (mcpEndpoint) {
      mcpEndpoint.unregister();
      mcpEndpoint = null;
    }
  };

  return {
    adapterKind,
    modelDisplayName,
    supportsSteering: true,
    getWatermark,
    runTurn,
    steer,
    reset,
    dispose,
  };
};
