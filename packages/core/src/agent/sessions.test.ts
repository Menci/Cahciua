import { AcpSessionNotFoundError, createAgyProvider, createLoopbackMcpServer } from '@cahciua/acp';
import type { AcpClient, AcpContentBlock, AcpEndpoint, AcpMcpServerConfig, AcpPromptResult } from '@cahciua/acp';
import type { AgentTurnDelta, AgentTurnRequest, ToolCallEventRecord } from '@cahciua/contracts';
import {
  createAgentSessionStore,
  createCompactionStore,
  createDatabase,
  createEventStore,
  runMigrations,
} from '@cahciua/db';
import { getLlmProtocol } from '@cahciua/llm';
import type { LlmCallResult, LlmEndpoint, ProviderFormat } from '@cahciua/llm';
import { Format, initLogger, LogLevel, useLogger } from '@guiiai/logg';
import * as v from 'valibot';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createAcpAgentSession } from './acp-session';
import { maybeCompactChat } from './compaction';
import { createLlmAgentSession } from './llm-session';
import type { CompactionConfig } from '../config/config';
import type { CahciuaTool } from '../tools';
import { createTool } from '../tools/create-tool';

initLogger(LogLevel.Error, Format.Pretty);
const logger = useLogger('agent-sessions-test');
const anthropicCall = vi.spyOn(getLlmProtocol('anthropic-messages'), 'call');
const openaiChatCall = vi.spyOn(getLlmProtocol('openai-chat'), 'call');
const mcpServers: ReturnType<typeof createLoopbackMcpServer>[] = [];

const usage = { inputTokens: 100, outputTokens: 20, cacheReadTokens: 5, cacheWriteTokens: 0 };

const makeLlmEndpoint = (model = 'model-a', apiFormat: ProviderFormat = 'anthropic-messages'): LlmEndpoint => ({
  apiBaseUrl: 'https://llm.example',
  apiKey: 'key',
  model,
  apiFormat,
});

const makeAcpEndpoint = (overrides: Partial<AcpEndpoint> = {}): AcpEndpoint => ({
  name: 'agy',
  provider: 'agy',
  model: 'claude-sonnet',
  thoughtLevel: 'high',
  command: 'agy',
  args: [],
  workspaceDir: '/tmp/unused-mock',
  turnTimeoutSec: 30,
  processPerSession: false,
  ...overrides,
});

const makeSendTool = () => createTool({
  name: 'send_message',
  description: 'send',
  schema: v.object({
    text: v.string(),
    still_working: v.optional(v.boolean()),
  }),
  execute: input => ({
    content: JSON.stringify({ ok: true, message_id: '55' }),
    requiresFollowUp: input.still_working ?? false,
  }),
});

const makeBashTool = () => createTool({
  name: 'bash',
  description: 'bash',
  schema: v.object({
    command: v.string(),
  }),
  execute: () => ({ content: 'hello.txt', requiresFollowUp: true }),
});

const makeImageTool = () => createTool({
  name: 'read_image',
  description: 'read image',
  schema: v.object({}),
  execute: () => ({
    content: [
      { kind: 'text', text: 'caption' },
      { kind: 'image', data: Buffer.from('img'), mimeType: 'image/png' },
    ],
    requiresFollowUp: false,
  }),
});

const waitUntil = async (predicate: () => boolean, timeoutMs = 2000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
};

beforeEach(() => {
  anthropicCall.mockReset();
  openaiChatCall.mockReset();
});

afterEach(async () => {
  await Promise.all(mcpServers.splice(0).map(s => s.close()));
});

describe('createLlmAgentSession', () => {
  it('persists native wire JSON synchronously, retains silent turns, emits onToolCall for non-send tools, strips reasoning on intra-protocol model switch, and resets cleanly', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const store = createAgentSessionStore(db, '-1001');
      const session = createLlmAgentSession({
        chatId: '-1001',
        endpoint: makeLlmEndpoint('model-a', 'anthropic-messages'),
        maxContextEstTokens: 100_000,
        store,
        logger,
      });

      const toolEvents: ToolCallEventRecord[] = [];
      const processedEventIds: number[] = [];
      const req = (deltaText: string, id: number, ms: number): AgentTurnRequest<CahciuaTool> => ({
        systemPrompt: 'sys',
        tools: [makeSendTool(), makeBashTool(), makeImageTool()],
        getDelta: () => ({ pieces: [{ type: 'text', text: deltaText }], lastFedEventId: id, hasExternalContent: true }),
        envelopeText: `ENV_${id}`,
        cursorMs: 0,
        getSeedContext: async () => ({
          summary: 'prior summary',
          segments: [{ receivedAtMs: ms, content: [{ type: 'text', text: deltaText }] }],
          lastFedEventId: id,
          cursorMs: 0,
        }),
        hooks: {
          onToolStart: () => {},
          onSendMessageCompleted: () => {},
          checkInterrupt: () => false,
          onToolCall: rec => { toolEvents.push(rec); },
          onProcessedEventId: eventId => { processedEventIds.push(eventId); },
        },
      });

      const turn1Assistant = {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'hmm', signature: 'sig1', vendor_ext: 'keep-thinking' },
          { type: 'text', text: 'quiet turn 1', citations: [{ type: 'custom', id: 'c1' }] },
        ],
      };
      anthropicCall.mockResolvedValueOnce({
        entries: [turn1Assistant],
        text: 'quiet turn 1',
        toolCalls: [],
        usage,
        forceApplied: false,
      });
      await session.runTurn(req('<message id="1">hi</message>', 1, 1000));
      const s1 = store.loadActive()!;
      expect(s1.adapterKind).toBe('llm:anthropic-messages');
      expect(s1.lastFedEventId).toBe(1);
      expect(session.getLastFedEventId()).toBe(1);
      expect(s1.lastInputTokens).toBe(100);
      expect(s1.interrupted).toBe(false);
      expect(processedEventIds).toEqual([1]);

      const storedAfterTurn1 = store.loadEntries(s1.id);
      expect(storedAfterTurn1).toHaveLength(2);
      expect(storedAfterTurn1[0]!.modelName).toBe('input');
      expect(storedAfterTurn1[1]).toEqual({ modelName: 'model-a', entry: turn1Assistant });

      anthropicCall
        .mockResolvedValueOnce({
          entries: [{
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'b1', name: 'bash', input: { command: 'ls' } }],
          }],
          text: '',
          toolCalls: [{ callId: 'b1', name: 'bash', args: '{"command":"ls"}' }],
          usage,
          forceApplied: false,
        })
        .mockResolvedValueOnce({
          entries: [{
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 's1', name: 'send_message', input: { text: 'done' } },
              { type: 'tool_use', id: 'i1', name: 'read_image', input: {} },
            ],
          }],
          text: '',
          toolCalls: [
            { callId: 's1', name: 'send_message', args: '{"text":"done"}' },
            { callId: 'i1', name: 'read_image', args: '{}' },
          ],
          usage,
          forceApplied: false,
        });
      await session.runTurn(req('<message id="2">list files</message>', 2, 2000));
      expect(toolEvents).toHaveLength(2);
      expect(toolEvents[0]).toMatchObject({ name: 'bash', result: 'hello.txt' });
      expect(toolEvents[1]).toMatchObject({ name: 'read_image', result: 'caption\n[image]' });
      expect(session.getLastFedEventId()).toBe(2);

      expect(anthropicCall.mock.calls[1]![0].entries[1]).toEqual(turn1Assistant);
      expect(anthropicCall.mock.calls[2]![0].entries.at(-1)).toEqual({
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'b1', content: 'hello.txt' }],
      });

      const switched = createLlmAgentSession({
        chatId: '-1001',
        endpoint: makeLlmEndpoint('model-b', 'anthropic-messages'),
        maxContextEstTokens: 100_000,
        store,
        logger,
      });
      anthropicCall.mockResolvedValueOnce({
        entries: [{ role: 'assistant', content: [{ type: 'text', text: 'ok' }] }],
        text: 'ok',
        toolCalls: [],
        usage,
        forceApplied: false,
      });
      await switched.runTurn(req('<message id="3">ping</message>', 3, 3000));
      expect(store.loadActive()!.id).toBe(s1.id);
      const sentToModelB = JSON.stringify(anthropicCall.mock.calls[3]![0].entries);
      expect(sentToModelB).toContain('quiet turn 1');
      expect(sentToModelB).toContain('citations');
      expect(sentToModelB).not.toContain('sig1');

      const s2 = await switched.reset({ cursorMs: 3001, summary: 'new summary' });
      expect(s2.id).toBeGreaterThan(s1.id);
      expect(s2.adapterKind).toBe('llm:anthropic-messages');
      expect(s2.lastInputTokens).toBe(0);
      expect(s2.needsSeed).toBe(true);
      expect(s2.seedSummary).toBe('new summary');
      expect(switched.getLastFedEventId()).toBe(0);
    } finally {
      db.$client.close();
    }
  });

  it('re-seeds on cross-protocol switch without replaying prior wire entries', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const store = createAgentSessionStore(db, '-1006');
      let seedCount = 0;

      const makeReq = (id: number): AgentTurnRequest<CahciuaTool> => ({
        systemPrompt: 'sys',
        tools: [],
        getDelta: () => ({ pieces: [{ type: 'text', text: `delta-${id}` }], lastFedEventId: id, hasExternalContent: true }),
        envelopeText: `ENV_${id}`,
        cursorMs: 0,
        getSeedContext: async () => {
          seedCount++;
          return {
            segments: [{ receivedAtMs: id * 1000, content: [{ type: 'text', text: `seed-${id}` }] }],
            lastFedEventId: id,
            cursorMs: 0,
          };
        },
        hooks: {
          onToolStart: () => {},
          onSendMessageCompleted: () => {},
          checkInterrupt: () => false,
          onToolCall: () => {},
          onProcessedEventId: () => {},
        },
      });

      const chatSessionA = createLlmAgentSession({
        chatId: '-1006',
        endpoint: makeLlmEndpoint('gpt-chat-a', 'openai-chat'),
        maxContextEstTokens: 100_000,
        store,
        logger,
      });
      expect(chatSessionA.adapterKind).toBe('llm:openai-chat');
      openaiChatCall.mockResolvedValueOnce({
        entries: [{ role: 'assistant', content: 'chat answer', reasoning_content: 'hidden cot', vendor_flag: true }],
        text: 'chat answer',
        toolCalls: [],
        usage,
        forceApplied: false,
      });
      await chatSessionA.runTurn(makeReq(1));
      const chatRow = store.loadActive()!;
      expect(chatRow.adapterKind).toBe('llm:openai-chat');
      expect(seedCount).toBe(1);

      const anthropicSession = createLlmAgentSession({
        chatId: '-1006',
        endpoint: makeLlmEndpoint('claude-a', 'anthropic-messages'),
        maxContextEstTokens: 100_000,
        store,
        logger,
      });
      expect(anthropicSession.adapterKind).toBe('llm:anthropic-messages');
      anthropicCall.mockResolvedValueOnce({
        entries: [{ role: 'assistant', content: [{ type: 'text', text: 'anthropic ok' }] }],
        text: 'anthropic ok',
        toolCalls: [],
        usage,
        forceApplied: false,
      });
      await anthropicSession.runTurn(makeReq(2));
      const anthropicRow = store.loadActive()!;
      expect(anthropicRow.adapterKind).toBe('llm:anthropic-messages');
      expect(anthropicRow.id).toBeGreaterThan(chatRow.id);
      expect(seedCount).toBe(2);
      expect(JSON.stringify(anthropicCall.mock.calls[0]![0].entries)).not.toContain('vendor_flag');
    } finally {
      db.$client.close();
    }
  });

  it('aborts the active AbortSignal on dispose and skips post-dispose DB writes and onProcessedEventId', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const store = createAgentSessionStore(db, '-1005');
      const session = createLlmAgentSession({
        chatId: '-1005',
        endpoint: makeLlmEndpoint('model-a', 'anthropic-messages'),
        maxContextEstTokens: 100_000,
        store,
        logger,
      });

      const processedIds: number[] = [];
      const makeReq = (id: number): AgentTurnRequest<CahciuaTool> => ({
        systemPrompt: 'sys',
        tools: [],
        getDelta: () => ({ pieces: [{ type: 'text', text: `msg-${id}` }], lastFedEventId: id, hasExternalContent: true }),
        envelopeText: `ENV_${id}`,
        cursorMs: 0,
        getSeedContext: async () => ({
          segments: [{ receivedAtMs: id * 1000, content: [{ type: 'text', text: `msg-${id}` }] }],
          lastFedEventId: id,
          cursorMs: 0,
        }),
        hooks: {
          onToolStart: () => {},
          onSendMessageCompleted: () => {},
          checkInterrupt: () => false,
          onToolCall: () => {},
          onProcessedEventId: eventId => { processedIds.push(eventId); },
        },
      });

      anthropicCall.mockResolvedValueOnce({
        entries: [{ role: 'assistant', content: [{ type: 'text', text: 'initial' }] }],
        text: 'initial',
        toolCalls: [],
        usage,
        forceApplied: false,
      });
      await session.runTurn(makeReq(1));
      const before = store.loadActive()!;
      const entriesBefore = store.loadEntries(before.id);
      expect(before.lastFedEventId).toBe(1);

      let capturedSignal: AbortSignal | undefined;
      let llmCalled!: () => void;
      const llmCalledP = new Promise<void>(r => { llmCalled = r; });
      anthropicCall.mockImplementationOnce(params => {
        capturedSignal = params.signal;
        llmCalled();
        return new Promise<LlmCallResult>((_resolve, reject) => {
          params.signal?.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          }, { once: true });
        });
      });

      const turnP = session.runTurn(makeReq(2));
      await llmCalledP;
      expect(capturedSignal).toBeDefined();
      expect(capturedSignal!.aborted).toBe(false);

      await session.dispose();
      expect(capturedSignal!.aborted).toBe(true);
      await turnP;

      expect(store.loadActive()?.lastFedEventId).toBe(1);
      expect(store.loadActive()?.lastInputTokens).toBe(100);
      expect(store.loadEntries(before.id)).toHaveLength(entriesBefore.length);
      expect(processedIds).toEqual([1]);
      expect(anthropicCall).toHaveBeenCalledTimes(2);
    } finally {
      db.$client.close();
    }
  });
});

describe('createAcpAgentSession', () => {
  it('emits non-send MCP tool calls directly via onToolCall, steers active turns, and blocks steering during wind-down', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const store = createAgentSessionStore(db, '-1002');
      const mcpServer = createLoopbackMcpServer({ logger });
      mcpServers.push(mcpServer);
      const endpoint = makeAcpEndpoint();

      let nextSid = 1;
      let throwExpired = false;
      const mcpUrls = new Map<string, string>();
      const steers: AcpContentBlock[][] = [];
      const created: string[] = [];
      let turnHandler!: (mcpUrl: string) => Promise<AcpPromptResult>;

      const cancelled: string[] = [];
      let resumeError: Error | null = null;
      const client: AcpClient = {
        provider: createAgyProvider(),
        endpoint,
        ensureWorkspace: async () => endpoint.workspaceDir,
        ensureStarted: async () => { throw new Error('unused'); },
        createSession: async p => {
          const sid = `acp-${nextSid++}`;
          created.push(sid);
          mcpUrls.set(sid, p.mcpServers[0]!.url);
          return sid;
        },
        resumeSession: async (sid, p: { cwd: string; mcpServers: AcpMcpServerConfig[] }) => {
          if (resumeError) {
            const err = resumeError;
            resumeError = null;
            throw err;
          }
          if (throwExpired) {
            throwExpired = false;
            throw new AcpSessionNotFoundError('expired');
          }
          mcpUrls.set(sid, p.mcpServers[0]!.url);
        },
        closeSession: async () => {},
        setConfigOption: async () => {},
        cancelSession: sid => { cancelled.push(sid); },
        runTurn: async sid => await turnHandler(mcpUrls.get(sid)!),
        steerTurn: (_sid, blocks) => {
          steers.push(blocks);
          return true;
        },
        touchTurnActivity: () => {},
        dispose: async () => {},
      };

      const callMcp = async (url: string, name: string, args: Record<string, unknown>) => {
        await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
        });
      };

      const session = createAcpAgentSession({ chatId: '-1002', client, mcpServer, store, logger });
      const toolCalls: ToolCallEventRecord[] = [];
      const processedIds: number[] = [];
      let releaseEnd!: () => void;
      const endGate = new Promise<void>(r => { releaseEnd = r; });
      let bashDone!: () => void;
      const bashDoneP = new Promise<void>(r => { bashDone = r; });
      let sendDone!: () => void;
      const sendDoneP = new Promise<void>(r => { sendDone = r; });

      turnHandler = async mcpUrl => {
        await callMcp(mcpUrl, 'bash', { command: 'pwd' });
        bashDone();
        await callMcp(mcpUrl, 'send_message', { text: 'done' });
        sendDone();
        await endGate;
        return {
          stopReason: 'end_turn',
          text: '',
          thoughts: '',
          usage: { inputTokens: 150, outputTokens: 20, cachedReadTokens: 30, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 200 },
        };
      };

      let pendingDelta: AgentTurnDelta = {
        pieces: [],
        lastFedEventId: 1,
        hasExternalContent: false,
      };
      const tools = [makeBashTool(), makeSendTool()];
      const runP = session.runTurn({
        systemPrompt: 'sys',
        tools,
        getDelta: () => pendingDelta,
        envelopeText: 'ENV',
        cursorMs: 0,
        getSeedContext: async () => ({
          segments: [{ receivedAtMs: 1000, content: [{ type: 'text', text: '<message id="1">go</message>' }] }],
          lastFedEventId: 1,
          cursorMs: 0,
        }),
        hooks: {
          onToolStart: () => {},
          onSendMessageCompleted: () => {},
          onToolCall: rec => { toolCalls.push(rec); },
          onProcessedEventId: id => { processedIds.push(id); },
        },
      });

      await bashDoneP;
      pendingDelta = {
        pieces: [{ type: 'text', text: '<message id="2">mid-turn</message>' }],
        lastFedEventId: 2,
        hasExternalContent: true,
      };
      session.notifyNewEvents!();
      await waitUntil(() => steers.length === 1);
      expect(session.getLastFedEventId()).toBe(2);

      await sendDoneP;
      pendingDelta = {
        pieces: [{ type: 'text', text: '<message id="3">next topic</message>' }],
        lastFedEventId: 3,
        hasExternalContent: true,
      };
      session.notifyNewEvents!();
      await new Promise(resolve => setTimeout(resolve, 25));
      expect(steers).toHaveLength(1);

      releaseEnd();
      await runP;

      expect(toolCalls).toHaveLength(1);
      expect(toolCalls[0]).toMatchObject({ name: 'bash', result: 'hello.txt' });
      expect(store.loadActive()?.lastFedEventId).toBe(2);
      expect(store.loadActive()?.lastInputTokens).toBe(180);
      expect(processedIds).toEqual([2, 2]);

      // Out-of-turn MCP call is rejected once the turn has ended.
      const outOfTurnResp = await fetch(mcpUrls.get('acp-1')!, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'bash', arguments: { command: 'pwd' } } }),
      });
      const outOfTurnJson = await outOfTurnResp.json() as { error?: { message: string }; result?: { isError?: boolean } };
      expect(outOfTurnJson.error != null || outOfTurnJson.result?.isError === true).toBe(true);

      // Non-(-32002) resume failures propagate without recreating the session.
      resumeError = new Error('transient network failure');
      const sessionErr = createAcpAgentSession({ chatId: '-1002', client, mcpServer, store, logger });
      await expect(sessionErr.runTurn({
        systemPrompt: 'sys',
        tools,
        getDelta: () => ({ pieces: [{ type: 'text', text: 'x' }], lastFedEventId: 3, hasExternalContent: true }),
        envelopeText: 'ENV',
        cursorMs: 0,
        getSeedContext: async () => ({ segments: [], lastFedEventId: 0, cursorMs: 0 }),
        hooks: { onToolStart: () => {}, onSendMessageCompleted: () => {}, onToolCall: () => {}, onProcessedEventId: () => {} },
      })).rejects.toThrow('transient network failure');
      expect(created).toEqual(['acp-1']);
      await sessionErr.dispose();

      throwExpired = true;
      turnHandler = async () => ({
        stopReason: 'end_turn',
        text: '',
        thoughts: '',
        usage: { inputTokens: 20, outputTokens: 5, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 25 },
      });
      const session2 = createAcpAgentSession({ chatId: '-1002', client, mcpServer, store, logger });
      await session2.runTurn({
        systemPrompt: 'sys',
        tools,
        getDelta: () => ({ pieces: [{ type: 'text', text: '<message id="4">after expiry</message>' }], lastFedEventId: 4, hasExternalContent: true }),
        envelopeText: 'ENV',
        cursorMs: 0,
        getSeedContext: async () => ({
          segments: [{ receivedAtMs: 4000, content: [{ type: 'text', text: '<message id="4">after expiry</message>' }] }],
          lastFedEventId: 4,
          cursorMs: 0,
        }),
        hooks: { onToolStart: () => {}, onSendMessageCompleted: () => {}, onToolCall: () => {}, onProcessedEventId: () => {} },
      });
      expect(throwExpired).toBe(false);
      expect(created).toEqual(['acp-1', 'acp-2']);

      // Disposing during an active turn cancels the remote ACP turn and skips DB writes on settlement.
      let releaseCancelTurn!: () => void;
      const cancelTurnGate = new Promise<void>(r => { releaseCancelTurn = r; });
      let turnStarted!: () => void;
      const turnStartedP = new Promise<void>(r => { turnStarted = r; });
      turnHandler = async () => {
        turnStarted();
        await cancelTurnGate;
        return {
          stopReason: 'cancelled',
          text: '',
          thoughts: '',
          usage: { inputTokens: 999, outputTokens: 1, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 1000 },
        };
      };
      const cancelProcessedIds: number[] = [];
      const cancelP = session2.runTurn({
        systemPrompt: 'sys',
        tools,
        getDelta: () => (session2.getLastFedEventId() < 5
          ? { pieces: [{ type: 'text', text: '<message id="5">mid-shutdown</message>' }], lastFedEventId: 5, hasExternalContent: true }
          : { pieces: [], lastFedEventId: 5, hasExternalContent: false }),
        envelopeText: 'ENV',
        cursorMs: 0,
        getSeedContext: async () => ({ segments: [], lastFedEventId: 0, cursorMs: 0 }),
        hooks: {
          onToolStart: () => {},
          onSendMessageCompleted: () => {},
          onToolCall: () => {},
          onProcessedEventId: id => { cancelProcessedIds.push(id); },
        },
      });
      await turnStartedP;
      await session2.dispose();
      expect(cancelled).toEqual(['acp-2']);
      releaseCancelTurn();
      await cancelP;
      expect(store.loadActive()?.lastFedEventId).toBe(4);
      expect(cancelProcessedIds).toEqual([]);
      await session.dispose();
    } finally {
      db.$client.close();
    }
  });
});

describe('maybeCompactChat (new agent_sessions row per compaction)', () => {
  it('triggers from active session lastInputTokens, opens a fresh agent_sessions row, and never re-triggers immediately', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const chatId = '-1004';
      const eventStore = createEventStore(db, chatId);
      const sessionStore = createAgentSessionStore(db, chatId);
      const compactionStore = createCompactionStore(db, chatId);
      const compaction: CompactionConfig = {
        model: makeLlmEndpoint('compact'),
        maxContextEstTokens: 500,
        workingWindowEstTokens: 40,
      };

      eventStore.persistEvent({
        chatId,
        receivedAtMs: 1000,
        timestampSec: 1,
        utcOffsetMin: 480,
        payload: { type: 'message', messageId: '1', content: [{ type: 'text', text: 'A'.repeat(200) }], plainText: 'A'.repeat(200), attachments: [] },
      });
      eventStore.persistEvent({
        chatId,
        receivedAtMs: 2000,
        timestampSec: 2,
        utcOffsetMin: 480,
        payload: { type: 'message', messageId: '2', content: [{ type: 'text', text: 'short' }], plainText: 'short', attachments: [] },
      });

      const prevSession = sessionStore.create({
        adapterKind: 'llm:anthropic-messages',
        modelName: 'primary',
        systemHash: '',
        providerSessionId: null,
        cursorMs: 0,
        seedSummary: null,
        lastFedEventId: 2,
        lastInputTokens: 600,
        interrupted: false,
        needsSeed: false,
      });

      const agentSession = createLlmAgentSession({
        chatId,
        endpoint: makeLlmEndpoint('primary'),
        maxContextEstTokens: 500,
        store: sessionStore,
        logger,
      });

      anthropicCall.mockResolvedValueOnce({
        entries: [{ role: 'assistant', content: [{ type: 'text', text: 'compacted summary' }] }],
        text: 'compacted summary',
        toolCalls: [],
        usage,
        forceApplied: false,
      });

      const first = await maybeCompactChat({
        chatId,
        compaction,
        eventStore,
        sessionStore,
        compactionStore,
        agentSession,
        buildParams: cursorMs => (cursorMs ? { compactCursorMs: cursorMs } : {}),
        log: logger,
      });
      expect(first).toBe(true);
      const latestCompaction = compactionStore.loadLatest()!;
      expect(latestCompaction.fromSessionId).toBe(prevSession.id);
      const newActive = sessionStore.loadActive()!;
      expect(newActive.id).toBe(latestCompaction.toSessionId);
      expect(newActive.id).toBeGreaterThan(prevSession.id);
      expect(newActive.lastInputTokens).toBe(0);
      expect(latestCompaction.summary).toBe('compacted summary');

      const second = await maybeCompactChat({
        chatId,
        compaction,
        eventStore,
        sessionStore,
        compactionStore,
        agentSession,
        buildParams: cursorMs => (cursorMs ? { compactCursorMs: cursorMs } : {}),
        log: logger,
      });
      expect(second).toBe(false);

      sessionStore.update(newActive.id, { lastInputTokens: 600, needsSeed: false });
      const resetOnly = await maybeCompactChat({
        chatId,
        compaction: { ...compaction, workingWindowEstTokens: 10_000 },
        eventStore,
        sessionStore,
        compactionStore,
        agentSession,
        buildParams: cursorMs => (cursorMs ? { compactCursorMs: cursorMs } : {}),
        log: logger,
      });
      expect(resetOnly).toBe(true);
      expect(sessionStore.loadActive()!.needsSeed).toBe(true);
      expect(sessionStore.loadActive()!.lastInputTokens).toBe(0);
    } finally {
      db.$client.close();
    }
  });
});
