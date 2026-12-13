import { Format, initLogger, LogLevel, useLogger } from '@guiiai/logg';
import { afterEach, describe, expect, it } from 'vitest';

import { createAcpPrimarySession } from './acp-adapter';
import { createMemoryPrimarySessionStore } from './types';
import type { PrimaryTurnRequest } from './types';
import { AcpSessionNotFoundError, createAgyProvider } from '../../acp';
import type { AcpClient, AcpContentBlock, AcpMcpServerConfig, AcpPromptResult } from '../../acp';
import type { AcpEndpoint } from '../../config/config';
import { createLoopbackMcpServer } from '../../mcp';
import type { RenderedContext } from '../../rendering/types';
import type { ToolResult } from '../../unified-api/types';
import { createTool } from '../tools/create-tool';
import type { TurnResponseV2 } from '../types';

initLogger(LogLevel.Error, Format.Pretty);
const logger = useLogger('acp-adapter-test');

const mcpServers: ReturnType<typeof createLoopbackMcpServer>[] = [];

afterEach(async () => {
  await Promise.all(mcpServers.splice(0).map(server => server.close()));
});

const makeEndpoint = (overrides: Partial<AcpEndpoint> = {}): AcpEndpoint => ({
  name: 'agy',
  provider: 'agy',
  model: 'claude-sonnet',
  thoughtLevel: 'high',
  command: 'agy',
  args: [],
  workspaceDir: '/tmp/unused-mock-workspace',
  turnTimeoutSec: 30,
  processPerSession: false,
  ...overrides,
});

const callMcpToolOverHttp = async (url: string, name: string, args: Record<string, unknown>) => {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  });
  return await res.json() as { result?: { content: Array<{ type: string; text?: string }> } };
};

interface FakeAcpHarness {
  client: AcpClient;
  createdSessions: Array<{ sessionId: string; mcpServers: AcpMcpServerConfig[]; meta?: Record<string, unknown> }>;
  resumedSessions: string[];
  closedSessions: string[];
  configCalls: Array<{ sessionId: string; configId: string; value: string }>;
  prompts: Array<{ sessionId: string; prompt: AcpContentBlock[] }>;
  steers: Array<{ sessionId: string; prompt: AcpContentBlock[] }>;
  setRunHandler: (fn: (sessionId: string, prompt: AcpContentBlock[], mcpUrl: string) => Promise<AcpPromptResult>) => void;
  failNextResumeWithNotFound: () => void;
}

const createFakeAcpClient = (endpoint: AcpEndpoint): FakeAcpHarness => {
  const provider = createAgyProvider();
  const createdSessions: FakeAcpHarness['createdSessions'] = [];
  const resumedSessions: string[] = [];
  const closedSessions: string[] = [];
  const configCalls: FakeAcpHarness['configCalls'] = [];
  const prompts: FakeAcpHarness['prompts'] = [];
  const steers: FakeAcpHarness['steers'] = [];
  const mcpUrlBySession = new Map<string, string>();
  let nextId = 1;
  let throwNotFoundOnResume = false;

  let runHandler = async (
    _sessionId: string,
    _prompt: AcpContentBlock[],
    _mcpUrl: string,
  ): Promise<AcpPromptResult> => ({
    stopReason: 'end_turn',
    text: '',
    thoughts: '',
    usage: { inputTokens: 100, outputTokens: 20, cachedReadTokens: 10, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 120 },
  });

  const client: AcpClient = {
    provider,
    endpoint,
    ensureWorkspace: async () => endpoint.workspaceDir,
    ensureStarted: async () => { throw new Error('unused in mock'); },
    createSession: async params => {
      const sessionId = `acp-sess-${nextId++}`;
      createdSessions.push({ sessionId, mcpServers: params.mcpServers, meta: params.meta });
      mcpUrlBySession.set(sessionId, params.mcpServers[0]!.url);
      return sessionId;
    },
    resumeSession: async (sessionId, params) => {
      resumedSessions.push(sessionId);
      if (throwNotFoundOnResume) {
        throwNotFoundOnResume = false;
        throw new AcpSessionNotFoundError('expired');
      }
      mcpUrlBySession.set(sessionId, params.mcpServers[0]!.url);
    },
    closeSession: async sessionId => { closedSessions.push(sessionId); },
    setConfigOption: async (sessionId, configId, value) => {
      configCalls.push({ sessionId, configId, value });
    },
    cancelSession: () => {},
    runTurn: async (sessionId, prompt) => {
      prompts.push({ sessionId, prompt });
      return await runHandler(sessionId, prompt, mcpUrlBySession.get(sessionId)!);
    },
    steerTurn: (sessionId, prompt) => {
      steers.push({ sessionId, prompt });
      return true;
    },
    touchTurnActivity: () => {},
    dispose: async () => {},
  };

  return {
    client,
    createdSessions,
    resumedSessions,
    closedSessions,
    configCalls,
    prompts,
    steers,
    setRunHandler: fn => { runHandler = fn; },
    failNextResumeWithNotFound: () => { throwNotFoundOnResume = true; },
  };
};

describe('createAcpPrimarySession', () => {
  it('seeds a new ACP session, executes parallel MCP tools with valid shadow TRs (requiresFollowUp=false), and reuses the session for warm deltas', async () => {
    const mcpServer = createLoopbackMcpServer({ logger });
    mcpServers.push(mcpServer);
    const store = createMemoryPrimarySessionStore();
    const endpoint = makeEndpoint();
    const harness = createFakeAcpClient(endpoint);

    const session = createAcpPrimarySession({
      chatId: '-10010',
      endpoint,
      client: harness.client,
      mcpServer,
      store,
      logger,
    });

    const slowTool = createTool({
      name: 'bash',
      description: 'Run command',
      parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
      execute: async () => {
        await new Promise(resolve => setTimeout(resolve, 25));
        return { content: JSON.stringify({ exit_code: 0, output: 'ok' }), requiresFollowUp: true };
      },
    });
    const banTool = createTool({
      name: 'ban_spammer',
      description: 'Ban spammer',
      parameters: { type: 'object', properties: { message_id: { type: 'string' } }, required: ['message_id'] },
      execute: async () => ({ content: JSON.stringify({ status: 'completed' }), requiresFollowUp: true }),
    });

    // Execute TWO MCP tools in parallel inside Turn 1.
    harness.setRunHandler(async (_sid, _prompt, mcpUrl) => {
      await Promise.all([
        callMcpToolOverHttp(mcpUrl, 'bash', { command: 'ls' }),
        callMcpToolOverHttp(mcpUrl, 'ban_spammer', { message_id: '42' }),
      ]);
      return {
        stopReason: 'end_turn',
        text: '',
        thoughts: '',
        usage: { inputTokens: 200, outputTokens: 40, cachedReadTokens: 50, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 240 },
      };
    });

    const persistedTRs: TurnResponseV2[] = [];
    const seedRc: RenderedContext = [
      { receivedAtMs: 1000, senderId: 'u1', content: [{ type: 'text', text: '<message id="1">hello</message>' }] },
      { receivedAtMs: 1500, senderId: 'bot', isMyself: true, isSelfSent: true, content: [{ type: 'text', text: '<message id="2" myself="true">bot said hi</message>' }] },
    ];
    const priorTr: TurnResponseV2 = {
      requestedAtMs: 1200,
      modelName: 'gpt-5',
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      entries: [
        {
          kind: 'message',
          role: 'assistant',
          parts: [
            { kind: 'toolCall', callId: 'old-bash', name: 'bash', args: '{"command":"pwd"}' },
            { kind: 'toolCall', callId: 'old-send', name: 'send_message', args: '{"text":"bot said hi"}' },
          ],
          reasoning: undefined,
        },
        { kind: 'toolResult', callId: 'old-bash', payload: '/root', requiresFollowUp: false },
        { kind: 'toolResult', callId: 'old-send', payload: '{"ok":true}', requiresFollowUp: false },
      ],
    };

    const makeReq = (deltaText: string, id: number, ms: number, systemPrompt = 'primary system'): PrimaryTurnRequest => ({
      systemPrompt,
      tools: [slowTool, banTool],
      delta: {
        pieces: [{ type: 'text', text: deltaText }],
        watermark: { lastFedEventId: id, lastFedEventMs: ms },
        hasExternalContent: true,
      },
      envelopeText: `ENV_${id}`,
      compactionCursorMs: 0,
      getSeedContext: async () => ({
        summary: 'older summary',
        rc: seedRc,
        turnResponses: [priorTr],
        watermark: { lastFedEventId: id, lastFedEventMs: ms },
        compactionCursorMs: 0,
      }),
      hooks: {
        checkInterrupt: () => false,
        persistTurnResponse: async tr => { persistedTRs.push(tr); },
        onProcessedAt: () => {},
      },
    });

    await session.runTurn(makeReq('<message id="3">new</message>', 3, 2000));

    // Seed prompt includes summary, bot's own <message>, prior non-send tool call, and skips duplicate send_message <tool-call>.
    expect(harness.createdSessions).toHaveLength(1);
    expect(harness.configCalls).toEqual([
      { sessionId: 'acp-sess-1', configId: 'model', value: 'claude-sonnet' },
      { sessionId: 'acp-sess-1', configId: 'thought_level', value: 'high' },
    ]);
    const firstPromptText = harness.prompts[0]!.prompt.map(b => b.type === 'text' ? b.text : '').join('\n');
    expect(firstPromptText).toContain('older summary');
    expect(firstPromptText).toContain('bot said hi');
    expect(firstPromptText).toContain('<tool-call name="bash"');
    expect(firstPromptText).not.toContain('<tool-call name="send_message"');

    // Parallel MCP calls were flushed as ONE assistant message with 2 toolCalls followed by 2 toolResults (requiresFollowUp=false!).
    expect(persistedTRs).toHaveLength(1);
    const entries = persistedTRs[0]!.entries;
    expect(entries).toHaveLength(3);
    expect(entries[0]!.kind).toBe('message');
    const assistantParts = entries[0]!.kind === 'message' && entries[0]!.role === 'assistant' ? entries[0]!.parts : [];
    expect(assistantParts.filter(p => p.kind === 'toolCall')).toHaveLength(2);
    const results = entries.filter((e): e is ToolResult => e.kind === 'toolResult');
    expect(results).toHaveLength(2);
    expect(results.every(r => r.requiresFollowUp === false)).toBe(true);

    // Turn 2 (warm): reuses existing session and sends ONLY delta + envelope.
    harness.setRunHandler(async () => ({
      stopReason: 'end_turn',
      text: 'done',
      thoughts: '',
      usage: { inputTokens: 30, outputTokens: 10, cachedReadTokens: 20, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 40 },
    }));
    await session.runTurn(makeReq('<message id="4">follow up</message>', 4, 3000));
    expect(harness.createdSessions).toHaveLength(1);
    const secondPromptText = harness.prompts[1]!.prompt.map(b => b.type === 'text' ? b.text : '').join('\n');
    expect(secondPromptText).toContain('<message id="4">follow up</message>');
    expect(secondPromptText).not.toContain('older summary');

    // Turn 3 with changed systemPrompt (systemHash changed): closes old session and creates fresh seeded session.
    await session.runTurn(makeReq('<message id="5">after prompt edit</message>', 5, 4000, 'UPDATED primary system'));
    expect(harness.closedSessions).toContain('acp-sess-1');
    expect(harness.createdSessions).toHaveLength(2);

    await session.dispose();
  });

  it('steers while a tool is active, pauses typing and blocks steering once send_message(still_working=false) completes', async () => {
    const mcpServer = createLoopbackMcpServer({ logger });
    mcpServers.push(mcpServer);
    const store = createMemoryPrimarySessionStore();
    const endpoint = makeEndpoint();
    const harness = createFakeAcpClient(endpoint);

    const session = createAcpPrimarySession({
      chatId: '-10011',
      endpoint,
      client: harness.client,
      mcpServer,
      store,
      logger,
    });

    let releaseBash!: () => void;
    const bashGate = new Promise<void>(resolve => { releaseBash = resolve; });
    let releaseTurnEnd!: () => void;
    const turnEndGate = new Promise<void>(resolve => { releaseTurnEnd = resolve; });

    const bashTool = createTool({
      name: 'bash',
      description: 'bash',
      parameters: { type: 'object', properties: {} },
      execute: async () => {
        await bashGate;
        return { content: '{"exit_code":0}', requiresFollowUp: true };
      },
    });
    const sendTool = createTool({
      name: 'send_message',
      description: 'send',
      parameters: { type: 'object', properties: { text: { type: 'string' }, still_working: { type: 'boolean' } }, required: ['text'] },
      execute: input => ({
        content: '{"ok":true,"message_id":"9"}',
        requiresFollowUp: (input as { still_working?: boolean }).still_working ?? false,
      }),
    });

    let bashStarted!: () => void;
    const bashStartedPromise = new Promise<void>(resolve => { bashStarted = resolve; });
    let sendDone!: () => void;
    const sendDonePromise = new Promise<void>(resolve => { sendDone = resolve; });

    harness.setRunHandler(async (_sid, _prompt, mcpUrl) => {
      const bashCall = callMcpToolOverHttp(mcpUrl, 'bash', {});
      bashStarted();
      await bashCall;
      await callMcpToolOverHttp(mcpUrl, 'send_message', { text: 'final reply' });
      sendDone();
      await turnEndGate;
      return {
        stopReason: 'end_turn',
        text: '',
        thoughts: '',
        usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 15 },
      };
    });

    const sendCompletedSignals: boolean[] = [];
    const runPromise = session.runTurn({
      systemPrompt: 'sys',
      tools: [bashTool, sendTool],
      delta: {
        pieces: [{ type: 'text', text: '<message id="1">hi</message>' }],
        watermark: { lastFedEventId: 1, lastFedEventMs: 1000 },
        hasExternalContent: true,
      },
      envelopeText: 'ENV',
      compactionCursorMs: 0,
      getSeedContext: async () => ({
        rc: [{ receivedAtMs: 1000, content: [{ type: 'text', text: '<message id="1">hi</message>' }] }],
        turnResponses: [],
        watermark: { lastFedEventId: 1, lastFedEventMs: 1000 },
        compactionCursorMs: 0,
      }),
      hooks: {
        onSendMessageCompleted: sw => { sendCompletedSignals.push(sw); },
        checkInterrupt: () => false,
        persistTurnResponse: async () => {},
        onProcessedAt: () => {},
      },
    });

    await bashStartedPromise;

    // While bash is running, steering succeeds and advances in-flight watermark!
    const steered = await session.steer!({
      pieces: [{ type: 'text', text: '<message id="2">also check X</message>' }],
      watermark: { lastFedEventId: 2, lastFedEventMs: 2000 },
      hasExternalContent: true,
    });
    expect(steered).toBe(true);
    expect(harness.steers).toHaveLength(1);
    expect(session.getWatermark()).toEqual({ lastFedEventId: 2, lastFedEventMs: 2000 });

    releaseBash();
    await sendDonePromise;

    // Once send_message(still_working=false) completes, typing pauses and steering is blocked!
    expect(sendCompletedSignals).toEqual([false]);
    const blockedSteer = await session.steer!({
      pieces: [{ type: 'text', text: '<message id="3">new topic</message>' }],
      watermark: { lastFedEventId: 3, lastFedEventMs: 3000 },
      hasExternalContent: true,
    });
    expect(blockedSteer).toBe(false);
    expect(harness.steers).toHaveLength(1);

    releaseTurnEnd();
    await runPromise;

    // Persisted watermark stops at 2 (steered), NOT 3 (left for Probe!).
    expect(store.loadSession('-10011')?.lastFedEventId).toBe(2);
    await session.dispose();
  });

  it('resumes and updates config on intra-ACP model change, and falls back to fresh seed on -32002', async () => {
    const mcpServer = createLoopbackMcpServer({ logger });
    mcpServers.push(mcpServer);
    const store = createMemoryPrimarySessionStore();

    // First run with model-1.
    const ep1 = makeEndpoint({ model: 'model-1' });
    const h1 = createFakeAcpClient(ep1);
    const s1 = createAcpPrimarySession({ chatId: '-10012', endpoint: ep1, client: h1.client, mcpServer, store, logger });
    const req: PrimaryTurnRequest = {
      systemPrompt: 'sys',
      tools: [],
      delta: {
        pieces: [{ type: 'text', text: '<message id="1">hi</message>' }],
        watermark: { lastFedEventId: 1, lastFedEventMs: 1000 },
        hasExternalContent: true,
      },
      envelopeText: 'ENV',
      compactionCursorMs: 0,
      getSeedContext: async () => ({
        rc: [{ receivedAtMs: 1000, content: [{ type: 'text', text: '<message id="1">hi</message>' }] }],
        turnResponses: [],
        watermark: { lastFedEventId: 1, lastFedEventMs: 1000 },
        compactionCursorMs: 0,
      }),
      hooks: { checkInterrupt: () => false, persistTurnResponse: async () => {}, onProcessedAt: () => {} },
    };
    await s1.runTurn(req);
    await s1.dispose();

    // Restart with model-2 on the SAME ACP endpoint: resumes and calls setConfigOption.
    const ep2 = makeEndpoint({ model: 'model-2' });
    const h2 = createFakeAcpClient(ep2);
    const s2 = createAcpPrimarySession({ chatId: '-10012', endpoint: ep2, client: h2.client, mcpServer, store, logger });
    await s2.runTurn({ ...req, delta: { pieces: [{ type: 'text', text: '<message id="2">next</message>' }], watermark: { lastFedEventId: 2, lastFedEventMs: 2000 }, hasExternalContent: true } });
    expect(h2.resumedSessions).toEqual(['acp-sess-1']);
    expect(h2.createdSessions).toHaveLength(0);
    expect(h2.configCalls).toContainEqual({ sessionId: 'acp-sess-1', configId: 'model', value: 'model-2' });
    await s2.dispose();

    // Next restart where resume returns -32002: automatically creates a fresh session with seed.
    const h3 = createFakeAcpClient(ep2);
    h3.failNextResumeWithNotFound();
    const s3 = createAcpPrimarySession({ chatId: '-10012', endpoint: ep2, client: h3.client, mcpServer, store, logger });
    await s3.runTurn({ ...req, delta: { pieces: [{ type: 'text', text: '<message id="3">after expiry</message>' }], watermark: { lastFedEventId: 3, lastFedEventMs: 3000 }, hasExternalContent: true } });
    expect(h3.resumedSessions).toEqual(['acp-sess-1']);
    expect(h3.createdSessions).toHaveLength(1);
    await s3.dispose();
  });
});
