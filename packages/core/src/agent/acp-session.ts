import { createHash } from 'node:crypto';

import { AcpSessionNotFoundError, truncateUtf8HeadTail } from '@cahciua/acp';
import type {
  AcpClient,
  AcpContentBlock,
  AcpEndpoint,
  AcpMcpServerConfig,
  AcpPromptResult,
  AcpUsage,
  LoopbackMcpServer,
  RegisteredMcpEndpoint,
} from '@cahciua/acp';
import type {
  AgentCompactionResult,
  AgentDisposeOptions,
  AgentSeedContext,
  AgentSession,
  AgentSessionRecord,
  AgentTurnDelta,
  AgentTurnHooks,
  ContextPiece,
  ImageDescriber,
  TokenUsage,
} from '@cahciua/contracts';
import type { AgentSessionStore } from '@cahciua/db';
import { isContextOverflowError } from '@cahciua/llm';
import type { Logger } from '@guiiai/logg';
import sharp from 'sharp';

import {
  countImageParts,
  enforceContextPiecesImageBudget,
  enforceToolResultsImageBudget,
  remainingImageBudget,
  resolveSessionImageBudget,
} from './image-budget';
import type { SessionImageBudget } from './image-budget';
import {
  createEmptyTokenUsage,
  createManagedAgentSession,
  MAX_COMPACTION_RETRIES,
} from './managed-session';
import type { ManagedCompactionContext, ManagedTurnContext } from './managed-session';
import { reportToolCallOutcome } from './tool-hooks';
import { executeToolCall } from '../tools';
import type { CahciuaTool, ExecutedToolResult } from '../tools';

const MCP_SERVER_NAME = 'cahciua';

const addAcpUsageToTokenUsage = (target: TokenUsage, delta: AcpUsage): void => {
  target.inputTokens += normalizeAcpInputTokens(delta);
  target.outputTokens += delta.outputTokens;
  target.cacheReadTokens += delta.cachedReadTokens;
  target.cacheWriteTokens += delta.cachedWriteTokens;
};

const computeSystemHash = (meta: Record<string, unknown> | undefined): string =>
  createHash('sha256').update(JSON.stringify(meta ?? null)).digest('hex');

const normalizeAcpInputTokens = (usage: AcpUsage): number => {
  const cached = usage.cachedReadTokens + usage.cachedWriteTokens;
  if (cached > 0 && usage.totalTokens > 0 && usage.inputTokens + cached + usage.outputTokens <= usage.totalTokens)
    return usage.inputTokens + cached;
  return usage.inputTokens;
};

const formatModelKey = (endpoint: AcpEndpoint): string =>
  `${endpoint.model ?? ''}|${endpoint.thoughtLevel ?? ''}`;

const piecesToAcpBlocks = async (
  pieces: ContextPiece[],
  headerText: string | undefined,
  trailerText: string | undefined,
  maxBytes: number,
  imageBudget?: SessionImageBudget,
): Promise<{ blocks: AcpContentBlock[]; keptImages: number }> => {
  const { pieces: budgetedPieces, keptImages } = await enforceContextPiecesImageBudget(pieces, imageBudget);

  const rawTextParts: string[] = [];
  if (headerText) rawTextParts.push(headerText);

  const imageBlocks: AcpContentBlock[] = [];
  for (const piece of budgetedPieces) {
    if (piece.type === 'text') {
      rawTextParts.push(piece.text);
    } else {
      const png = piece.mimeType === 'image/png' ? piece.data : await sharp(piece.data).png().toBuffer();
      imageBlocks.push({ type: 'image', mimeType: 'image/png', data: png.toString('base64') });
    }
  }
  if (trailerText) rawTextParts.push(trailerText);

  const combinedText = truncateUtf8HeadTail(rawTextParts.join('\n\n'), maxBytes);
  const blocks: AcpContentBlock[] = [];
  if (combinedText.trim().length > 0) blocks.push({ type: 'text', text: combinedText });
  blocks.push(...imageBlocks);
  return {
    blocks: blocks.length > 0 ? blocks : [{ type: 'text', text: '[No new chatlog updates]' }],
    keptImages,
  };
};

const buildAcpSeedBlocks = async (
  seed: AgentSeedContext,
  envelopeText: string,
  maxBytes: number,
  imageBudget?: SessionImageBudget,
): Promise<{ blocks: AcpContentBlock[]; keptImages: number }> => {
  const summaryBlock = seed.summary ? `[Conversation summary]\n${seed.summary}` : '';
  const historyHeader = '[Conversation history before this session]';
  const overhead = (summaryBlock ? Buffer.byteLength(summaryBlock, 'utf8') + 2 : 0)
    + Buffer.byteLength(envelopeText, 'utf8') + 2
    + Buffer.byteLength(historyHeader, 'utf8') + 2;
  const historyBudget = Math.max(4_096, maxBytes - overhead);

  const keptIndices: number[] = [];
  let usedBytes = 0;
  for (let i = seed.segments.length - 1; i >= 0; i--) {
    const segBytes = seed.segments[i]!.content.reduce((acc, piece) =>
      acc + (piece.type === 'text' ? Buffer.byteLength(piece.text, 'utf8') + 1 : 0), 0);
    if (keptIndices.length > 0 && usedBytes + segBytes > historyBudget) break;
    keptIndices.push(i);
    usedBytes += segBytes;
  }
  keptIndices.reverse();

  const keptPieces: ContextPiece[] = [];
  for (const idx of keptIndices) keptPieces.push(...seed.segments[idx]!.content);

  const headerParts: string[] = [];
  if (summaryBlock) headerParts.push(summaryBlock);
  if (keptPieces.length > 0) headerParts.push(historyHeader);

  return await piecesToAcpBlocks(
    keptPieces,
    headerParts.length > 0 ? headerParts.join('\n\n') : undefined,
    envelopeText,
    maxBytes,
    imageBudget,
  );
};

interface ActiveTurnRuntime {
  dbSessionId: number;
  providerSessionId: string;
  tools: CahciuaTool[];
  hooks: AgentTurnHooks;
  getDelta: () => Promise<AgentTurnDelta>;
  lastFedEventId: number;
  inFlightTools: number;
  turnWindingDown: boolean;
  callSeq: number;
}

interface ActiveCompactionRuntime {
  providerSessionId: string;
  attemptedTools: string[];
  callSeq: number;
}

export interface AcpAgentSessionDeps {
  chatId: string;
  subagentId?: string;
  client: AcpClient;
  mcpServer: LoopbackMcpServer;
  store: AgentSessionStore;
  describeImage?: ImageDescriber;
  logger: Logger;
}

export const createAcpAgentSession = (deps: AcpAgentSessionDeps): AgentSession<CahciuaTool> => {
  const { endpoint } = deps.client;
  const imageBudget = resolveSessionImageBudget({
    chatId: deps.chatId,
    endpointLabel: `ACP endpoint "${endpoint.name}"`,
    maxImagesAllowed: endpoint.maxImagesAllowed,
    describeImage: deps.describeImage,
  });

  const adapterKind = `acp:${endpoint.provider}:${endpoint.name}`;
  const modelDisplayName = endpoint.model ?? `acp:${endpoint.provider}`;
  const modelKey = formatModelKey(endpoint);
  const log = deps.logger.withContext(
    deps.subagentId ? `agent-acp:${deps.chatId}:${deps.subagentId}` : `agent-acp:${deps.chatId}`,
  );
  const mcpKey = deps.subagentId ? `${deps.chatId}:subagent:${deps.subagentId}` : deps.chatId;

  const initialSaved = deps.store.loadActive();
  const initialActive = initialSaved && !initialSaved.needsSeed && initialSaved.adapterKind === adapterKind
    ? initialSaved
    : null;
  let mcpEndpoint: RegisteredMcpEndpoint | null = null;
  let currentTools: CahciuaTool[] = [];
  let activeProviderSessionId: string | null = null;
  let activeTurn: ActiveTurnRuntime | null = null;
  let activeCompaction: ActiveCompactionRuntime | null = null;
  let activeCompactionProviderSessionId: string | null = null;
  let compacting = false;
  let activeImageCount = initialActive?.activeImageCount ?? 0;
  let sessionEpoch = 0;
  let steerInFlight = false;
  let steerQueued = false;
  let disposed = false;
  let remoteClosed = false;

  const unsubscribeProcessExit = deps.client.onProcessExit(() => {
    activeProviderSessionId = null;
  });

  const assertNotDisposed = (): void => {
    if (disposed) throw new Error(`ACP agent session for chat ${deps.chatId} has been disposed`);
  };

  const resolveRemoteProviderSessionId = (saved: AgentSessionRecord | null): string | null =>
    activeProviderSessionId ?? (saved?.adapterKind === adapterKind ? saved.providerSessionId : null);

  const resetActiveImageCount = (nextCount: number): void => {
    sessionEpoch++;
    activeImageCount = nextCount;
  };

  const reserveImageSlots = (requested: number): number => {
    if (requested === 0) return 0;
    if (!imageBudget) {
      activeImageCount += requested;
      return requested;
    }
    const remaining = Math.max(0, imageBudget.maxImagesAllowed - activeImageCount);
    const granted = Math.min(requested, remaining);
    activeImageCount += granted;
    return granted;
  };

  const releaseImageSlots = (count: number, epoch: number): void => {
    if (count > 0 && epoch === sessionEpoch)
      activeImageCount -= count;
  };

  const drainSteer = async (): Promise<void> => {
    if (!activeTurn || steerInFlight || disposed) return;
    steerInFlight = true;
    try {
      while (activeTurn && !disposed) {
        const turn: ActiveTurnRuntime = activeTurn;
        steerQueued = false;
        if (turn.turnWindingDown) break;
        const delta = await turn.getDelta();
        if (activeTurn !== turn || turn.turnWindingDown || disposed) break;
        if (delta.hasExternalContent) {
          const requestedImages = delta.pieces.filter(p => p.type === 'image').length;
          const epoch = sessionEpoch;
          const grantedImages = reserveImageSlots(requestedImages);
          let steered = false;
          try {
            const steerBudget = imageBudget
              ? { maxImagesAllowed: grantedImages, describeImage: imageBudget.describeImage }
              : undefined;
            const { blocks } = await piecesToAcpBlocks(
              delta.pieces,
              '[New messages arrived while you were working. Review them and adjust your current response or work as needed.]',
              undefined,
              deps.client.provider.maxPromptBytes,
              steerBudget,
            );
            if (activeTurn !== turn || turn.turnWindingDown || disposed) break;
            if (deps.client.steerTurn(turn.providerSessionId, blocks)) {
              steered = true;
              turn.lastFedEventId = delta.lastFedEventId;
              deps.store.update(turn.dbSessionId, {
                lastFedEventId: delta.lastFedEventId,
                activeImageCount,
              });
              turn.hooks.onProcessedEventId(delta.lastFedEventId);
              log.withFields({
                providerSessionId: turn.providerSessionId,
                lastFedEventId: delta.lastFedEventId,
              }).log('Steered active ACP turn with new messages');
            }
          } finally {
            if (!steered) releaseImageSlots(grantedImages, epoch);
          }
        }
        if (!steerQueued) break;
      }
    } catch (error) {
      log.withError(error).warn('Failed to steer active agent session');
    } finally {
      steerInFlight = false;
    }
  };

  const notifyNewEvents = (): void => {
    if (!activeTurn || disposed) return;
    if (steerInFlight) steerQueued = true;
    else void drainSteer();
  };

  const handleMcpToolCall = async (name: string, args: Record<string, unknown>): Promise<ExecutedToolResult> => {
    if (activeCompaction) {
      activeCompaction.attemptedTools.push(name);
      deps.client.touchTurnActivity(activeCompaction.providerSessionId);
      return {
        callId: `acp-compact-${Date.now()}-${++activeCompaction.callSeq}`,
        payload: JSON.stringify({
          error: 'Tool calls are disabled during Context Compaction Mode. Do NOT call any tools; output ONLY the requested plain-text summary directly as text.',
        }),
        requiresFollowUp: false,
      };
    }
    const turn = activeTurn;
    if (!turn) throw new Error(`MCP tool call "${name}" arrived outside an active turn`);
    const callId = `acp-${Date.now()}-${++turn.callSeq}`;
    const argsJson = JSON.stringify(args);
    const calledAtMs = Date.now();

    deps.client.touchTurnActivity(turn.providerSessionId);
    turn.inFlightTools++;
    turn.turnWindingDown = false;
    turn.hooks.onToolStart?.(name);

    let result: ExecutedToolResult | undefined;
    try {
      result = await executeToolCall(callId, name, argsJson, turn.tools, log);
      if (disposed || activeTurn !== turn)
        throw new Error(`MCP tool call "${name}" aborted: turn is no longer active`);

      reportToolCallOutcome(turn.hooks, {
        requestedAtMs: calledAtMs,
        callId,
        name,
        args: argsJson,
        result,
      });
      if (!Array.isArray(result.payload)) return result;
      const requestedImages = countImageParts(result.payload);
      if (requestedImages === 0) return result;
      const epoch = sessionEpoch;
      const grantedImages = reserveImageSlots(requestedImages);
      let committed = false;
      try {
        const finalResult = imageBudget
          ? (await enforceToolResultsImageBudget(
              [result],
              { maxImagesAllowed: grantedImages, describeImage: imageBudget.describeImage },
            )).results[0]!
          : result;
        if (disposed || activeTurn !== turn)
          throw new Error(`MCP tool call "${name}" aborted: turn is no longer active`);
        if (grantedImages > 0)
          deps.store.update(turn.dbSessionId, { activeImageCount });
        committed = true;
        return finalResult;
      } finally {
        if (!committed) releaseImageSlots(grantedImages, epoch);
      }
    } finally {
      if (!disposed && activeTurn === turn)
        deps.client.touchTurnActivity(turn.providerSessionId);
      turn.inFlightTools = Math.max(0, turn.inFlightTools - 1);
      if (result && !result.requiresFollowUp && turn.inFlightTools === 0)
        turn.turnWindingDown = true;
    }
  };

  const ensureMcpBinding = async (tools: CahciuaTool[]): Promise<AcpMcpServerConfig[]> => {
    currentTools = tools;
    const instructions = deps.client.provider.buildMcpInstructions(tools, MCP_SERVER_NAME);
    if (!mcpEndpoint) {
      const registered = await deps.mcpServer.registerChat(mcpKey, {
        get tools() { return currentTools; },
        callTool: handleMcpToolCall,
        instructions,
      });
      if (disposed) {
        registered.unregister();
        return [];
      }
      mcpEndpoint = registered;
    }
    return [{ type: 'http', name: MCP_SERVER_NAME, url: mcpEndpoint.url, headers: [] }];
  };

  const applyConfigOptions = async (providerSessionId: string): Promise<void> => {
    for (const option of deps.client.provider.buildConfigOptions(endpoint))
      await deps.client.setConfigOption(providerSessionId, option.configId, option.value);
  };

  const onReset = async (saved: AgentSessionRecord | null): Promise<void> => {
    resetActiveImageCount(0);
    const oldProviderId = resolveRemoteProviderSessionId(saved);
    activeProviderSessionId = null;
    if (oldProviderId) await deps.client.closeSession(oldProviderId);
  };

  const runTurn = async (ctx: ManagedTurnContext): Promise<void> => {
    if (disposed) return;

    const { request, saved, warmSession } = ctx;
    const cwd = await deps.client.ensureWorkspace();
    if (disposed) return;
    const mcpServers = await ensureMcpBinding(request.tools);
    if (disposed) return;
    const sessionMeta = deps.client.provider.buildSessionMeta(request.systemPrompt, request.tools, MCP_SERVER_NAME);
    const systemHash = computeSystemHash(sessionMeta);

    let reusableSession = warmSession?.providerSessionId && warmSession.systemHash === systemHash
      ? {
          id: warmSession.id,
          providerSessionId: warmSession.providerSessionId,
          modelName: warmSession.modelName,
          cursorMs: warmSession.cursorMs,
          seedSummary: warmSession.seedSummary,
          lastInputTokens: warmSession.lastInputTokens,
          activeImageCount: warmSession.activeImageCount,
        }
      : null;

    let resumeClearedOld = false;
    if (reusableSession) {
      try {
        if (activeProviderSessionId !== reusableSession.providerSessionId) {
          await deps.client.resumeSession(reusableSession.providerSessionId, { cwd, mcpServers, meta: sessionMeta });
          if (disposed) return;
          activeProviderSessionId = reusableSession.providerSessionId;
          resetActiveImageCount(reusableSession.activeImageCount);
        }
        if (reusableSession.modelName !== modelKey)
          await applyConfigOptions(reusableSession.providerSessionId);
      } catch (error) {
        if (!(error instanceof AcpSessionNotFoundError)) {
          activeProviderSessionId = null;
          throw error;
        }
        log.withFields({ providerSessionId: reusableSession.providerSessionId }).warn('Persisted ACP session not found (-32002); creating fresh session');
        activeProviderSessionId = null;
        resetActiveImageCount(0);
        resumeClearedOld = true;
        reusableSession = null;
      }
    }

    if (disposed) return;

    let providerSessionId: string;
    let dbSessionId: number | null;
    let promptBlocks: AcpContentBlock[];
    let initialLastFedEventId: number;
    let targetCursorMs: number;
    let targetSummary: string | null;

    if (!reusableSession) {
      if (!resumeClearedOld) {
        const oldProviderId = resolveRemoteProviderSessionId(saved);
        activeProviderSessionId = null;
        resetActiveImageCount(0);
        if (oldProviderId) await deps.client.closeSession(oldProviderId);
      }

      const seed = await request.getSeedContext();
      if (disposed) return;
      const createdProviderId = await deps.client.createSession({ cwd, mcpServers, meta: sessionMeta });
      let seeded: { blocks: AcpContentBlock[]; keptImages: number };
      try {
        await applyConfigOptions(createdProviderId);
        seeded = await buildAcpSeedBlocks(
          seed,
          request.envelopeText,
          deps.client.provider.maxPromptBytes,
          imageBudget,
        );
      } catch (setupError) {
        await deps.client.closeSession(createdProviderId);
        throw setupError;
      }
      if (disposed) {
        await deps.client.closeSession(createdProviderId);
        return;
      }
      providerSessionId = createdProviderId;
      activeProviderSessionId = createdProviderId;
      promptBlocks = seeded.blocks;
      resetActiveImageCount(seeded.keptImages);
      initialLastFedEventId = seed.lastFedEventId;
      targetCursorMs = seed.cursorMs;
      targetSummary = seed.summary ?? null;
      dbSessionId = ctx.resolvePendingSeedRowId(targetCursorMs);
    } else {
      const delta = await request.getDelta();
      if (disposed) return;
      providerSessionId = reusableSession.providerSessionId;
      dbSessionId = reusableSession.id;
      targetCursorMs = reusableSession.cursorMs;
      targetSummary = reusableSession.seedSummary;
      const budgeted = await piecesToAcpBlocks(
        delta.pieces,
        undefined,
        request.envelopeText,
        deps.client.provider.maxPromptBytes,
        remainingImageBudget(imageBudget, activeImageCount),
      );
      if (disposed) return;
      promptBlocks = budgeted.blocks;
      activeImageCount += budgeted.keptImages;
      initialLastFedEventId = delta.lastFedEventId;
    }

    // Write-ahead commit before awaiting the remote turn so a mid-turn crash leaves
    // `providerSessionId`, `lastFedEventId`, and `activeImageCount` durable and marks the session interrupted.
    const committedDbSessionId = ctx.commitSession({
      sessionId: dbSessionId,
      systemHash,
      providerSessionId,
      cursorMs: targetCursorMs,
      seedSummary: targetSummary,
      lastFedEventId: initialLastFedEventId,
      lastInputTokens: reusableSession?.lastInputTokens ?? 0,
      activeImageCount,
      interrupted: true,
      activationAction: request.activationAction ?? null,
    });

    const turnRuntime: ActiveTurnRuntime = {
      dbSessionId: committedDbSessionId,
      providerSessionId,
      tools: request.tools,
      hooks: request.hooks,
      getDelta: request.getDelta,
      lastFedEventId: initialLastFedEventId,
      inFlightTools: 0,
      turnWindingDown: false,
      callSeq: 0,
    };
    activeTurn = turnRuntime;
    notifyNewEvents();

    let result: AcpPromptResult;
    try {
      try {
        result = await deps.client.runTurn(providerSessionId, promptBlocks, {
          timeoutMs: endpoint.turnTimeoutSec * 1000,
        });
      } catch (error) {
        resetActiveImageCount(0);
        activeProviderSessionId = null;
        if (disposed) throw error;
        await deps.client.closeSession(providerSessionId);
        ctx.createNeedsSeedRow({
          cursorMs: targetCursorMs,
          seedSummary: targetSummary,
          systemHash,
        });
        throw error;
      }
    } finally {
      if (activeTurn === turnRuntime) activeTurn = null;
    }

    if (disposed) return;

    const inputTokens = normalizeAcpInputTokens(result.usage);
    log.withFields({
      providerSessionId,
      stopReason: result.stopReason,
      usage: result.usage,
    }).log('ACP turn completed');

    ctx.commitSession({
      sessionId: committedDbSessionId,
      systemHash,
      providerSessionId,
      cursorMs: targetCursorMs,
      seedSummary: targetSummary,
      lastFedEventId: turnRuntime.lastFedEventId,
      lastInputTokens: inputTokens,
      activeImageCount,
      interrupted: false,
      activationAction: null,
    });
    request.hooks.onProcessedEventId(turnRuntime.lastFedEventId);
  };

  const compact = async (ctx: ManagedCompactionContext): Promise<AgentCompactionResult> => {
    assertNotDisposed();
    if (activeTurn || compacting)
      throw new Error(`ACP agent session for chat ${deps.chatId} already has an active turn or compaction`);

    compacting = true;
    try {
      const { request, activeSession } = ctx;
      const usage = createEmptyTokenUsage();
      const logScope = {
        chatId: deps.chatId,
        ...(deps.subagentId ? { subagentId: deps.subagentId } : {}),
      };

      const cwd = await deps.client.ensureWorkspace();
      assertNotDisposed();

      // Live compaction reuses the remote ACP session's KV-cache prefix while handleMcpToolCall intercepts tool calls.
      if (activeSession?.providerSessionId) {
        let liveProviderId: string | null = activeSession.providerSessionId;
        if (activeProviderSessionId !== liveProviderId) {
          const liveContext = await ctx.resolveLiveContext();
          assertNotDisposed();
          if (!liveContext) {
            liveProviderId = null;
          } else {
            const liveTools = [...liveContext.tools];
            const resumeMeta = deps.client.provider.buildSessionMeta(liveContext.systemPrompt, liveTools, MCP_SERVER_NAME);
            const systemHash = computeSystemHash(resumeMeta);
            if (activeSession.systemHash !== systemHash) {
              log.withFields({ ...logScope, providerSessionId: liveProviderId })
                .warn('Persisted ACP session systemHash changed; falling back to tool-less compaction');
              liveProviderId = null;
            } else {
              const resumeMcpServers = await ensureMcpBinding(liveTools);
              assertNotDisposed();
              try {
                await deps.client.resumeSession(liveProviderId, {
                  cwd,
                  mcpServers: resumeMcpServers,
                  meta: resumeMeta,
                });
                assertNotDisposed();
                activeProviderSessionId = liveProviderId;
                if (activeSession.modelName !== modelKey)
                  await applyConfigOptions(liveProviderId);
              } catch (error) {
                if (!(error instanceof AcpSessionNotFoundError)) {
                  activeProviderSessionId = null;
                  throw error;
                }
                log.withFields({ ...logScope, providerSessionId: liveProviderId })
                  .warn('Persisted ACP session not found (-32002) during compaction; falling back to tool-less compaction');
                activeProviderSessionId = null;
                liveProviderId = null;
              }
            }
          }
        }

        if (liveProviderId) {
          assertNotDisposed();
          const compactionRuntime: ActiveCompactionRuntime = {
            providerSessionId: liveProviderId,
            attemptedTools: [],
            callSeq: 0,
          };
          activeCompaction = compactionRuntime;
          activeCompactionProviderSessionId = liveProviderId;
          let attempt1Result: AcpPromptResult | null = null;
          try {
            attempt1Result = await deps.client.runTurn(
              liveProviderId,
              [{ type: 'text', text: request.prompt }],
              { timeoutMs: endpoint.turnTimeoutSec * 1000 },
            );
          } catch (error) {
            activeProviderSessionId = null;
            if (error instanceof AcpSessionNotFoundError) {
              log.withFields({ ...logScope, providerSessionId: liveProviderId })
                .warn('Active ACP session not found (-32002) during compaction; falling back to tool-less compaction');
            } else if (isContextOverflowError(error)) {
              log.withError(error).withFields({ ...logScope, providerSessionId: liveProviderId })
                .warn('Live ACP compaction hit context overflow; falling back to tool-less compaction');
            } else {
              throw error;
            }
          } finally {
            activeCompaction = null;
            activeCompactionProviderSessionId = null;
          }

          assertNotDisposed();
          if (attempt1Result) {
            addAcpUsageToTokenUsage(usage, attempt1Result.usage);
            const summary = attempt1Result.text.trim();
            const emittedToolCall = compactionRuntime.attemptedTools.length > 0;
            if (!emittedToolCall && summary.length > 0)
              return { summary, usage, usedFallback: false };

            const reason = emittedToolCall ? 'tool_calls' : 'empty_output';
            log.withFields({
              ...logScope,
              providerSessionId: liveProviderId,
              reason,
              ...(emittedToolCall ? { tools: compactionRuntime.attemptedTools } : {}),
            }).warn('Live ACP compaction rejected; falling back to tool-less compaction');
          }
        }
      }

      const fallbackPrompt = request.fallbackPrompt ?? request.prompt;
      const fallbackPieces = (await request.getFallbackPieces?.({ hasTranscript: false })) ?? [];
      assertNotDisposed();

      const tempMeta = deps.client.provider.buildSessionMeta(request.fallbackSystem, [], MCP_SERVER_NAME);
      const { blocks: promptBlocks } = await piecesToAcpBlocks(
        [...fallbackPieces],
        undefined,
        fallbackPrompt,
        deps.client.provider.maxPromptBytes,
        imageBudget,
      );
      assertNotDisposed();

      for (let attempt = 1; attempt <= MAX_COMPACTION_RETRIES; attempt++) {
        assertNotDisposed();
        const tempSessionId = await deps.client.createSession({
          cwd,
          mcpServers: [],
          meta: tempMeta,
        });
        activeCompactionProviderSessionId = tempSessionId;
        try {
          assertNotDisposed();
          await applyConfigOptions(tempSessionId);
          assertNotDisposed();
          const result = await deps.client.runTurn(tempSessionId, promptBlocks, {
            timeoutMs: endpoint.turnTimeoutSec * 1000,
          });
          assertNotDisposed();
          addAcpUsageToTokenUsage(usage, result.usage);
          const summary = result.text.trim();
          if (summary.length > 0)
            return { summary, usage, usedFallback: true };
          log.withFields({ ...logScope, attempt, maxRetries: MAX_COMPACTION_RETRIES })
            .warn('Fallback ACP compaction returned empty content, retrying');
        } finally {
          activeCompactionProviderSessionId = null;
          await deps.client.closeSession(tempSessionId);
        }
      }

      throw new Error('compaction produced empty summary');
    } finally {
      compacting = false;
    }
  };

  const dispose = async (options?: AgentDisposeOptions): Promise<void> => {
    disposed = true;
    unsubscribeProcessExit();
    resetActiveImageCount(0);
    const remoteProviderId = options?.closeRemote && !remoteClosed
      ? (activeProviderSessionId ?? resolveRemoteProviderSessionId(deps.store.loadActive()))
      : null;
    if (activeTurn) deps.client.cancelSession(activeTurn.providerSessionId);
    if (activeCompactionProviderSessionId) deps.client.cancelSession(activeCompactionProviderSessionId);
    activeProviderSessionId = null;
    activeTurn = null;
    activeCompaction = null;
    activeCompactionProviderSessionId = null;
    if (mcpEndpoint) {
      mcpEndpoint.unregister();
      mcpEndpoint = null;
    }
    if (remoteProviderId) {
      remoteClosed = true;
      await deps.client.closeSession(remoteProviderId);
    }
  };

  return createManagedAgentSession(deps.store, {
    adapterKind,
    modelDisplayName,
    modelKey,
    getActiveLastFedEventId: () => (activeTurn ? activeTurn.lastFedEventId : null),
    getActiveTurnImageCount: () => (activeTurn ? activeImageCount : null),
    getSessionImageCount: () => activeImageCount,
    runTurn,
    compact,
    notifyNewEvents,
    onReset,
    dispose,
  });
};
