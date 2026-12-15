import { AcpSessionNotFoundError, createAgyProvider, createLoopbackMcpServer } from '@cahciua/acp';
import type { AcpClient, AcpContentBlock, AcpEndpoint, AcpMcpServerConfig, AcpPromptResult } from '@cahciua/acp';
import { imageCacheKey } from '@cahciua/contracts';
import type { AgentTurnDelta, AgentTurnRequest, ToolCallEventRecord } from '@cahciua/contracts';
import {
  createAgentSessionStore,
  createCompactionStore,
  createDatabase,
  createEventStore,
  runMigrations,
} from '@cahciua/db';
import { getLlmProtocol, LlmHttpError } from '@cahciua/llm';
import type { LlmCallResult, LlmEndpoint, ProviderFormat } from '@cahciua/llm';
import { Format, initLogger, LogLevel, useLogger } from '@guiiai/logg';
import sharp from 'sharp';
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

const makeLlmEndpoint = (
  model = 'model-a',
  apiFormat: ProviderFormat = 'anthropic-messages',
  overrides: Partial<LlmEndpoint> = {},
): LlmEndpoint => ({
  apiBaseUrl: 'https://llm.example',
  apiKey: 'key',
  model,
  apiFormat,
  ...overrides,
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

let tinyPngBytes: Buffer;
const makeTestPng = (r: number): Promise<Buffer> =>
  sharp({ create: { width: 1, height: 1, channels: 4, background: { r, g: 40, b: 80, alpha: 1 } } })
    .png()
    .toBuffer();

const makeImageTool = () => createTool({
  name: 'read_image',
  description: 'read image',
  schema: v.object({}),
  execute: () => ({
    content: [
      { kind: 'text', text: 'caption' },
      { kind: 'image', data: tinyPngBytes, mimeType: 'image/png' },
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

beforeEach(async () => {
  tinyPngBytes ??= await makeTestPng(10);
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
      const toolCompletedFlags: boolean[] = [];
      const processedEventIds: number[] = [];
      const req = (deltaText: string, id: number, ms: number): AgentTurnRequest<CahciuaTool> => ({
        systemPrompt: 'sys',
        tools: [makeSendTool(), makeBashTool(), makeImageTool()],
        getDelta: async () => ({ pieces: [{ type: 'text', text: deltaText }], lastFedEventId: id, hasExternalContent: true }),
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
          onToolCompleted: stillWorking => { toolCompletedFlags.push(stillWorking); },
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
      expect(toolEvents[0]).toMatchObject({ name: 'bash', result: [{ type: 'text', text: 'hello.txt' }] });
      expect(toolEvents[1]).toMatchObject({
        name: 'read_image',
        result: [
          { type: 'text', text: 'caption' },
          { type: 'image', thumbnailWebp: expect.any(String) },
        ],
      });
      const recordedThumb = Buffer.from(
        (toolEvents[1]!.result![1] as { type: 'image'; thumbnailWebp: string }).thumbnailWebp,
        'base64',
      );
      expect((await sharp(recordedThumb).metadata()).format).toBe('webp');
      expect(toolCompletedFlags).toEqual([true, false, false]);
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
        getDelta: async () => ({ pieces: [{ type: 'text', text: `delta-${id}` }], lastFedEventId: id, hasExternalContent: true }),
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
          onToolCompleted: () => {},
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
        getDelta: async () => ({ pieces: [{ type: 'text', text: `msg-${id}` }], lastFedEventId: id, hasExternalContent: true }),
        envelopeText: `ENV_${id}`,
        cursorMs: 0,
        getSeedContext: async () => ({
          segments: [{ receivedAtMs: id * 1000, content: [{ type: 'text', text: `msg-${id}` }] }],
          lastFedEventId: id,
          cursorMs: 0,
        }),
        hooks: {
          onToolStart: () => {},
          onToolCompleted: () => {},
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

  it('keeps persisted entries append-only, initializes getActiveImageCount on SQLite reload, and downgrades only overflowing read_image results with detail preserved', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const store = createAgentSessionStore(db, '-1010');
      const imgBuffers = new Map<string, Buffer>([
        ['img-a', await makeTestPng(11)],
        ['img-b', await makeTestPng(22)],
        ['chat-hi', await makeTestPng(33)],
      ]);
      const labelByBufferHex = new Map<string, string>(
        [...imgBuffers.entries()].map(([label, buf]) => [buf.toString('hex'), label]),
      );
      const describeImage = vi.fn(async ({ buffer, detail }: { buffer: Buffer; detail?: 'low' | 'high' }) =>
        `${detail ?? 'low'}:${labelByBufferHex.get(buffer.toString('hex')) ?? buffer.toString('utf8')}`);
      const anthropicProtocol = getLlmProtocol('anthropic-messages');

      const session = createLlmAgentSession({
        chatId: '-1010',
        endpoint: makeLlmEndpoint('claude-main', 'anthropic-messages', { maxImagesAllowed: 2 }),
        maxContextEstTokens: 100_000,
        store,
        describeImage,
        logger,
      });

      expect(session.hasActiveSession()).toBe(false);
      expect(session.getActiveImageCount()).toBe(0);

      const readImageTool = createTool({
        name: 'read_image',
        description: 'read high-res image',
        schema: v.object({ label: v.string() }),
        execute: ({ label }) => ({
          content: [{ kind: 'image', data: imgBuffers.get(label) ?? Buffer.from(label), mimeType: 'image/png', detail: 'high' }],
          requiresFollowUp: true,
        }),
      });

      const imgPiece = (name: string) => ({ type: 'image' as const, data: Buffer.from(name), mimeType: 'image/webp' });
      const hooks = {
        onToolStart: () => {},
        onToolCompleted: () => {},
        checkInterrupt: () => false,
        onToolCall: () => {},
        onProcessedEventId: () => {},
      };
      const okReply = (text: string): LlmCallResult => ({
        entries: [{ role: 'assistant', content: [{ type: 'text', text }] }],
        text,
        toolCalls: [],
        usage,
        forceApplied: false,
      });

      anthropicCall.mockResolvedValueOnce(okReply('r1'));
      await session.runTurn({
        systemPrompt: 'sys',
        tools: [readImageTool],
        getDelta: async () => ({ pieces: [], lastFedEventId: 1, hasExternalContent: false }),
        envelopeText: 'ENV1',
        cursorMs: 0,
        getSeedContext: async () => ({
          segments: [{
            receivedAtMs: 1000,
            content: [{ type: 'text', text: 'm1' }, imgPiece('seed-img')],
          }],
          lastFedEventId: 1,
          cursorMs: 0,
        }),
        hooks,
      });
      expect(describeImage).not.toHaveBeenCalled();
      expect(session.hasActiveSession()).toBe(true);
      expect(session.getActiveImageCount()).toBe(1);

      const sessionId = store.loadActive()!.id;
      const rowsAfterTurn1 = structuredClone(store.loadEntries(sessionId));

      const reloaded = createLlmAgentSession({
        chatId: '-1010',
        endpoint: makeLlmEndpoint('claude-main', 'anthropic-messages', { maxImagesAllowed: 2 }),
        maxContextEstTokens: 100_000,
        store,
        describeImage,
        logger,
      });
      expect(reloaded.hasActiveSession()).toBe(true);
      expect(reloaded.getActiveImageCount()).toBe(1);

      anthropicCall
        .mockResolvedValueOnce({
          entries: [{
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 'ri-1', name: 'read_image', input: { label: 'img-a' } },
              { type: 'tool_use', id: 'ri-2', name: 'read_image', input: { label: 'img-b' } },
            ],
          }],
          text: '',
          toolCalls: [
            { callId: 'ri-1', name: 'read_image', args: '{"label":"img-a"}' },
            { callId: 'ri-2', name: 'read_image', args: '{"label":"img-b"}' },
          ],
          usage,
          forceApplied: false,
        })
        .mockResolvedValueOnce(okReply('done'));

      await reloaded.runTurn({
        systemPrompt: 'sys',
        tools: [readImageTool],
        getDelta: async () => ({
          pieces: [{ type: 'text', text: 'inspect both' }],
          lastFedEventId: 2,
          hasExternalContent: true,
        }),
        envelopeText: 'ENV2',
        cursorMs: 0,
        getSeedContext: async () => ({ segments: [], lastFedEventId: 0, cursorMs: 0 }),
        hooks,
      });

      expect(describeImage).toHaveBeenCalledTimes(1);
      expect(describeImage).toHaveBeenCalledWith({
        buffer: imgBuffers.get('img-b'),
        detail: 'high',
      });
      expect(reloaded.getActiveImageCount()).toBe(2);

      const step2Entries = anthropicCall.mock.calls[2]![0].entries;
      expect(anthropicProtocol.countEntryImages(step2Entries)).toBe(2);
      const toolResultBlocks = step2Entries
        .flatMap(entry => (entry.role === 'user' && Array.isArray(entry.content) ? entry.content : []))
        .filter((block): block is { type: 'tool_result'; tool_use_id: string; content: unknown[] } =>
          typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'tool_result');
      expect(toolResultBlocks).toHaveLength(2);
      expect(toolResultBlocks[0]!.content).toEqual([expect.objectContaining({ type: 'image' })]);
      expect(toolResultBlocks[1]!.content).toEqual([{ type: 'text', text: expect.stringContaining('high:img-b') }]);

      const rowsAfterTurn2 = store.loadEntries(sessionId);
      expect(rowsAfterTurn2.slice(0, rowsAfterTurn1.length)).toEqual(rowsAfterTurn1);
      expect(anthropicProtocol.countEntryImages(rowsAfterTurn2.map(r => r.entry))).toBe(2);

      await reloaded.reset({ cursorMs: 0 });
      expect(reloaded.hasActiveSession()).toBe(false);
      expect(reloaded.getActiveImageCount()).toBe(0);

      // OpenAI Chat: overflowing read_image downgrades before makeToolResultEntries,
      // leaving zero hoisted user-message scaffolding.
      describeImage.mockClear();
      const chatStore = createAgentSessionStore(db, '-1011');
      const chatSession = createLlmAgentSession({
        chatId: '-1011',
        endpoint: makeLlmEndpoint('gpt-chat', 'openai-chat', { maxImagesAllowed: 1 }),
        maxContextEstTokens: 100_000,
        store: chatStore,
        describeImage,
        logger,
      });
      openaiChatCall
        .mockResolvedValueOnce({
          entries: [{
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'tc-1', type: 'function', function: { name: 'read_image', arguments: '{"label":"chat-hi"}' } }],
          }],
          text: '',
          toolCalls: [{ callId: 'tc-1', name: 'read_image', args: '{"label":"chat-hi"}' }],
          usage,
          forceApplied: false,
        })
        .mockResolvedValueOnce({
          entries: [{ role: 'assistant', content: 'saw description' }],
          text: 'saw description',
          toolCalls: [],
          usage,
          forceApplied: false,
        });

      await chatSession.runTurn({
        systemPrompt: 'sys',
        tools: [readImageTool],
        getDelta: async () => ({ pieces: [], lastFedEventId: 1, hasExternalContent: false }),
        envelopeText: 'ENV',
        cursorMs: 0,
        getSeedContext: async () => ({
          segments: [{ receivedAtMs: 1000, content: [{ type: 'text', text: 'p1' }, imgPiece('chat-seed')] }],
          lastFedEventId: 1,
          cursorMs: 0,
        }),
        hooks,
      });

      const chatStep2Entries = openaiChatCall.mock.calls[1]![0].entries;
      expect(getLlmProtocol('openai-chat').countEntryImages(chatStep2Entries)).toBe(1);
      expect(chatStep2Entries.map(entry => entry.role)).toEqual(['user', 'assistant', 'tool']);
      expect(chatStep2Entries.at(-1)).toEqual({
        role: 'tool',
        tool_call_id: 'tc-1',
        content: expect.stringContaining('high:chat-hi'),
      });
      expect(chatSession.getActiveImageCount()).toBe(1);
    } finally {
      db.$client.close();
    }
  });

  it('downgrades seed input images to text under maxImagesAllowed=0', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const store = createAgentSessionStore(db, '-1020');
      const describeImage = vi.fn(async ({ buffer, detail }: { buffer: Buffer; detail?: 'low' | 'high' }) =>
        `${detail ?? 'low'}:${buffer.toString('utf8')}`);
      const protocol = getLlmProtocol('anthropic-messages');

      const session = createLlmAgentSession({
        chatId: '-1020',
        endpoint: makeLlmEndpoint('text-only', 'anthropic-messages', { maxImagesAllowed: 0 }),
        maxContextEstTokens: 100_000,
        store,
        describeImage,
        logger,
      });

      anthropicCall.mockResolvedValueOnce({
        entries: [{ role: 'assistant', content: [{ type: 'text', text: 'done' }] }],
        text: 'done',
        toolCalls: [],
        usage,
        forceApplied: false,
      });

      await session.runTurn({
        systemPrompt: 'sys',
        tools: [],
        getDelta: async () => ({ pieces: [], lastFedEventId: 1, hasExternalContent: false }),
        envelopeText: 'ENV',
        cursorMs: 0,
        getSeedContext: async () => ({
          segments: [{
            receivedAtMs: 1000,
            content: [
              { type: 'text', text: 'see photo' },
              { type: 'image', data: Buffer.from('thumb-1'), mimeType: 'image/webp' },
            ],
          }],
          lastFedEventId: 1,
          cursorMs: 0,
        }),
        hooks: {
          onToolStart: () => {},
          onToolCompleted: () => {},
          checkInterrupt: () => false,
          onToolCall: () => {},
          onProcessedEventId: () => {},
        },
      });

      expect(describeImage).toHaveBeenCalledTimes(1);
      const step1Entries = anthropicCall.mock.calls[0]![0].entries;
      expect(protocol.countEntryImages(step1Entries)).toBe(0);
      expect(JSON.stringify(step1Entries)).toContain('low:thumb-1');
      expect(protocol.countEntryImages(store.loadEntries(store.loadActive()!.id).map(r => r.entry))).toBe(0);
      expect(session.getActiveImageCount()).toBe(0);
    } finally {
      db.$client.close();
    }
  });

  it('throws eagerly at factory time when maxImagesAllowed is set without describeImage', () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const store = createAgentSessionStore(db, '-1021');

      expect(() => createLlmAgentSession({
        chatId: '-1021',
        endpoint: makeLlmEndpoint('capped-llm', 'anthropic-messages', { maxImagesAllowed: 0 }),
        maxContextEstTokens: 100_000,
        store,
        logger,
      })).toThrow();
    } finally {
      db.$client.close();
    }
  });

  it('persists assistant and completed tool results write-ahead (including tools finishing during dispose), rolls back atomic startup tears, and synthesizes unknown-state error only for unexecuted tool calls on restart', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const store = createAgentSessionStore(db, '-1010');
      const endpoint = makeLlmEndpoint('durable-model', 'anthropic-messages');

      // Atomic startup write-ahead: if appendEntries throws during initial commit,
      // inTransaction rolls back the newly allocated agent_sessions row cleanly.
      const appendSpy = vi.spyOn(store, 'appendEntries').mockImplementationOnce(() => {
        throw new Error('simulated disk error');
      });
      anthropicCall.mockResolvedValueOnce({
        entries: [{ role: 'assistant', content: [{ type: 'text', text: 'aborted' }] }],
        text: 'aborted',
        toolCalls: [],
        usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
        forceApplied: false,
      });
      const failingSession = createLlmAgentSession({
        chatId: '-1010',
        endpoint,
        maxContextEstTokens: 100_000,
        store,
        logger,
      });
      await expect(failingSession.runTurn({
        systemPrompt: 'sys',
        tools: [],
        getDelta: async () => ({ pieces: [], lastFedEventId: 1, hasExternalContent: false }),
        envelopeText: 'ENV_FAIL',
        cursorMs: 0,
        activationAction: 'send_message',
        getSeedContext: async () => ({
          segments: [{ receivedAtMs: 900, content: [{ type: 'text', text: 'seed' }] }],
          lastFedEventId: 1,
          cursorMs: 0,
        }),
        hooks: { onProcessedEventId: () => {} },
      })).rejects.toThrow('simulated disk error');
      appendSpy.mockRestore();
      expect(store.loadActive()).toBeNull();

      let tool1SawPersistedAssistant = false;
      let tool2Started!: () => void;
      const tool2StartedP = new Promise<void>(r => { tool2Started = r; });
      let releaseTool2!: () => void;
      const tool2Gate = new Promise<void>(r => { releaseTool2 = r; });
      let tool3Executed = false;

      const tool1 = createTool({
        name: 'read_image',
        description: 'tool 1',
        schema: v.object({ id: v.string() }),
        execute: () => {
          const active = store.loadActive();
          tool1SawPersistedAssistant = active !== null
            && active.interrupted === true
            && active.activationAction === 'send_message'
            && store.loadEntries(active.id).length >= 2;
          return { content: 'real-tool-1-output', requiresFollowUp: true };
        },
      });
      const tool2 = createTool({
        name: 'react',
        description: 'tool 2 (ordered chat side effect)',
        schema: v.object({ message_id: v.string() }),
        executionMode: 'ordered',
        execute: async () => {
          tool2Started();
          await tool2Gate;
          return { content: 'completed-during-dispose-output', requiresFollowUp: true };
        },
      });
      const tool3 = createTool({
        name: 'ban_spammer',
        description: 'tool 3 (queued ordered chat side effect)',
        schema: v.object({ message_id: v.string() }),
        executionMode: 'ordered',
        execute: () => {
          tool3Executed = true;
          return { content: 'should-not-run', requiresFollowUp: true };
        },
      });

      anthropicCall
        .mockResolvedValueOnce({
          entries: [{
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 'tc_1', name: 'read_image', input: { id: '1' } },
              { type: 'tool_use', id: 'tc_2', name: 'react', input: { message_id: '42' } },
              { type: 'tool_use', id: 'tc_3', name: 'ban_spammer', input: { message_id: '99' } },
            ],
          }],
          text: '',
          toolCalls: [
            { callId: 'tc_1', name: 'read_image', args: '{"id":"1"}' },
            { callId: 'tc_2', name: 'react', args: '{"message_id":"42"}' },
            { callId: 'tc_3', name: 'ban_spammer', args: '{"message_id":"99"}' },
          ],
          usage: { inputTokens: 40, outputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0 },
          forceApplied: false,
        })
        .mockResolvedValueOnce({
          entries: [{ role: 'assistant', content: [{ type: 'text', text: 'checked state and recovered' }] }],
          text: 'checked state and recovered',
          toolCalls: [],
          usage: { inputTokens: 70, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
          forceApplied: false,
        });

      const session1 = createLlmAgentSession({
        chatId: '-1010',
        endpoint,
        maxContextEstTokens: 100_000,
        store,
        logger,
      });

      const turn1ToolEvents: ToolCallEventRecord[] = [];
      const turn1P = session1.runTurn({
        systemPrompt: 'sys',
        tools: [tool1, tool2, tool3],
        getDelta: async () => ({ pieces: [], lastFedEventId: 1, hasExternalContent: false }),
        envelopeText: 'ENV_1',
        cursorMs: 0,
        activationAction: 'send_message',
        getSeedContext: async () => ({
          segments: [{ receivedAtMs: 1000, content: [{ type: 'text', text: 'run tools' }] }],
          lastFedEventId: 1,
          cursorMs: 0,
        }),
        hooks: {
          onToolCall: rec => { turn1ToolEvents.push(rec); },
          onProcessedEventId: () => {},
        },
      });

      await tool2StartedP;
      expect(tool1SawPersistedAssistant).toBe(true);
      await session1.dispose();
      releaseTool2();
      await turn1P;

      expect(tool3Executed).toBe(false);
      // Both tc_1 and tc_2 actually completed, so both outcomes are recorded truthfully.
      expect(turn1ToolEvents.map(e => [e.callId, e.result])).toEqual([
        ['tc_1', [{ type: 'text', text: 'real-tool-1-output' }]],
        ['tc_2', [{ type: 'text', text: 'completed-during-dispose-output' }]],
      ]);
      const crashedRow = store.loadActive()!;
      expect(crashedRow.interrupted).toBe(true);
      expect(crashedRow.activationAction).toBe('send_message');
      const entriesAfterCrash = store.loadEntries(crashedRow.id);
      expect(JSON.stringify(entriesAfterCrash)).toContain('real-tool-1-output');
      expect(JSON.stringify(entriesAfterCrash)).toContain('completed-during-dispose-output');
      expect(JSON.stringify(entriesAfterCrash)).not.toContain('should-not-run');

      const resumeToolEvents: ToolCallEventRecord[] = [];
      const session2 = createLlmAgentSession({
        chatId: '-1010',
        endpoint,
        maxContextEstTokens: 100_000,
        store,
        logger,
      });

      await session2.runTurn({
        systemPrompt: 'sys',
        tools: [tool1, tool2, tool3],
        getDelta: async () => ({ pieces: [], lastFedEventId: 1, hasExternalContent: false }),
        envelopeText: 'ENV_RESTART',
        cursorMs: 0,
        activationAction: 'send_message',
        getSeedContext: async () => { throw new Error('should resume warm'); },
        hooks: {
          onToolCall: rec => { resumeToolEvents.push(rec); },
          onProcessedEventId: () => {},
        },
      });

      expect(store.loadActive()).toMatchObject({ interrupted: false, activationAction: null });
      expect(resumeToolEvents).toHaveLength(1);
      expect(resumeToolEvents[0]).toMatchObject({
        callId: 'tc_3',
        name: 'ban_spammer',
        args: '{"message_id":"99"}',
      });
      const synthesizedParts = resumeToolEvents[0]!.result!;
      expect(synthesizedParts).toHaveLength(1);
      expect(synthesizedParts[0]!.type).toBe('text');
      const synthesizedResult = (synthesizedParts[0] as { type: 'text'; text: string }).text;
      const parsedError = JSON.parse(synthesizedResult) as { error?: unknown };
      expect(typeof parsedError.error).toBe('string');
      expect((parsedError.error as string).length).toBeGreaterThan(0);

      const resumedEntriesJson = JSON.stringify(anthropicCall.mock.calls[2]![0].entries);
      expect(resumedEntriesJson).toContain('real-tool-1-output');
      expect(resumedEntriesJson).toContain('completed-during-dispose-output');
      expect(resumedEntriesJson).toContain(JSON.stringify(synthesizedResult));
      expect(resumedEntriesJson).toContain('ENV_RESTART');
    } finally {
      db.$client.close();
    }
  });

  it('executes independent tools concurrently while keeping ordered calls serialized, honoring barrier waits, and committing results in call order', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const store = createAgentSessionStore(db, '-1011');
      const endpoint = makeLlmEndpoint('parallel-model', 'anthropic-messages');

      // Rendezvous barrier: web_search and bash complete only when executed concurrently.
      let aStarted!: () => void;
      const aStartedP = new Promise<void>(r => { aStarted = r; });
      let bStarted!: () => void;
      const bStartedP = new Promise<void>(r => { bStarted = r; });
      let releaseBash!: () => void;
      const bashGate = new Promise<void>(r => { releaseBash = r; });
      let firstSendDone!: () => void;
      const firstSendDoneP = new Promise<void>(r => { firstSendDone = r; });
      let withFileStarted!: () => void;
      const withFileStartedP = new Promise<void>(r => { withFileStarted = r; });
      let releaseWithFile!: () => void;
      const withFileGate = new Promise<void>(r => { releaseWithFile = r; });

      const timeline: string[] = [];
      const toolCompletedFlags: boolean[] = [];

      const webSearchTool = createTool({
        name: 'web_search',
        description: 'search',
        schema: v.object({ q: v.string() }),
        execute: async ({ q }) => {
          timeline.push(`search:start:${q}`);
          aStarted();
          await bStartedP;
          timeline.push(`search:end:${q}`);
          return { content: `search:${q}`, requiresFollowUp: true };
        },
      });
      const bashTool = createTool({
        name: 'bash',
        description: 'shell',
        schema: v.object({ cmd: v.string() }),
        execute: async ({ cmd }) => {
          timeline.push(`bash:start:${cmd}`);
          bStarted();
          await aStartedP;
          await bashGate;
          timeline.push(`bash:end:${cmd}`);
          return { content: `bash:${cmd}`, requiresFollowUp: true };
        },
      });
      const sendMessageTool = createTool({
        name: 'send_message',
        description: 'send',
        schema: v.object({
          text: v.string(),
          still_working: v.optional(v.boolean()),
          attachments: v.optional(v.array(v.object({ type: v.string(), path: v.string() }))),
        }),
        executionMode: ({ attachments }) => (attachments && attachments.length > 0 ? 'barrier' : 'ordered'),
        execute: async ({ text, still_working }) => {
          timeline.push(`send:start:${text}`);
          if (text === 'with-file') {
            withFileStarted();
            await withFileGate;
          }
          timeline.push(`send:end:${text}`);
          if (text === 'first') firstSendDone();
          return { content: JSON.stringify({ ok: true, text }), requiresFollowUp: still_working ?? false };
        },
      });

      anthropicCall
        .mockResolvedValueOnce({
          entries: [{
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 'p_1', name: 'web_search', input: { q: 'docs' } },
              { type: 'tool_use', id: 'p_2', name: 'bash', input: { cmd: 'gen-plot' } },
              { type: 'tool_use', id: 'p_3', name: 'send_message', input: { text: 'first', still_working: false } },
              {
                type: 'tool_use',
                id: 'p_4',
                name: 'send_message',
                input: {
                  text: 'with-file',
                  still_working: false,
                  attachments: [{ type: 'photo', path: '/root/plot.png' }],
                },
              },
              { type: 'tool_use', id: 'p_5', name: 'send_message', input: { text: 'after-file', still_working: false } },
            ],
          }],
          text: '',
          toolCalls: [
            { callId: 'p_1', name: 'web_search', args: '{"q":"docs"}' },
            { callId: 'p_2', name: 'bash', args: '{"cmd":"gen-plot"}' },
            { callId: 'p_3', name: 'send_message', args: '{"text":"first","still_working":false}' },
            {
              callId: 'p_4',
              name: 'send_message',
              args: '{"text":"with-file","still_working":false,"attachments":[{"type":"photo","path":"/root/plot.png"}]}',
            },
            { callId: 'p_5', name: 'send_message', args: '{"text":"after-file","still_working":false}' },
          ],
          usage: { inputTokens: 30, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
          forceApplied: false,
        })
        .mockResolvedValueOnce({
          entries: [{ role: 'assistant', content: [{ type: 'text', text: 'all done' }] }],
          text: 'all done',
          toolCalls: [],
          usage: { inputTokens: 50, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
          forceApplied: false,
        });

      const session = createLlmAgentSession({
        chatId: '-1011',
        endpoint,
        maxContextEstTokens: 100_000,
        store,
        logger,
      });

      const turnP = session.runTurn({
        systemPrompt: 'sys',
        tools: [webSearchTool, bashTool, sendMessageTool],
        getDelta: async () => ({ pieces: [], lastFedEventId: 1, hasExternalContent: false }),
        envelopeText: 'ENV',
        cursorMs: 0,
        getSeedContext: async () => ({
          segments: [{ receivedAtMs: 1000, content: [{ type: 'text', text: 'go' }] }],
          lastFedEventId: 1,
          cursorMs: 0,
        }),
        hooks: {
          onProcessedEventId: () => {},
          onToolCompleted: stillWorking => { toolCompletedFlags.push(stillWorking); },
        },
      });

      await firstSendDoneP;
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(timeline).toContain('send:end:first');
      expect(timeline).not.toContain('send:start:with-file');

      releaseBash();
      await withFileStartedP;
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(timeline).not.toContain('send:start:after-file');

      releaseWithFile();
      await turnP;

      expect(timeline.indexOf('search:start:docs')).toBeLessThan(timeline.indexOf('bash:end:gen-plot'));
      expect(timeline.indexOf('bash:start:gen-plot')).toBeLessThan(timeline.indexOf('search:end:docs'));
      expect(timeline.indexOf('send:end:first')).toBeLessThan(timeline.indexOf('bash:end:gen-plot'));
      expect(timeline.indexOf('bash:end:gen-plot')).toBeLessThan(timeline.indexOf('send:start:with-file'));
      expect(timeline.indexOf('send:end:with-file')).toBeLessThan(timeline.indexOf('send:start:after-file'));
      expect(toolCompletedFlags).toEqual([true, true, true, true, true]);
      expect(anthropicCall.mock.calls[0]![0].promptCacheKey).toBe('cahciua:-1011:primary');

      const entries = store.loadEntries(store.loadActive()!.id);
      const committedToolIds = entries
        .filter(r => r.modelName === 'tool')
        .flatMap(r => (r.entry.content as Array<{ tool_use_id?: string }>))
        .map(b => b.tool_use_id);
      expect(committedToolIds).toEqual(['p_1', 'p_2', 'p_3', 'p_4', 'p_5']);
      expect(getLlmProtocol('anthropic-messages').findPendingToolCalls(entries.map(r => r.entry))).toEqual([]);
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
      const closed: string[] = [];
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
        closeSession: async sid => { closed.push(sid); },
        setConfigOption: async () => {},
        cancelSession: sid => { cancelled.push(sid); },
        runTurn: async sid => await turnHandler(mcpUrls.get(sid)!),
        steerTurn: (_sid, blocks) => {
          steers.push(blocks);
          return true;
        },
        touchTurnActivity: () => {},
        onProcessExit: () => () => {},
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
        getDelta: async () => pendingDelta,
        envelopeText: 'ENV',
        cursorMs: 0,
        getSeedContext: async () => ({
          segments: [{ receivedAtMs: 1000, content: [{ type: 'text', text: '<message id="1">go</message>' }] }],
          lastFedEventId: 1,
          cursorMs: 0,
        }),
        hooks: {
          onToolStart: () => {},
          onToolCompleted: () => {},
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
      expect(toolCalls[0]).toMatchObject({ name: 'bash', result: [{ type: 'text', text: 'hello.txt' }] });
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
        getDelta: async () => ({ pieces: [{ type: 'text', text: 'x' }], lastFedEventId: 3, hasExternalContent: true }),
        envelopeText: 'ENV',
        cursorMs: 0,
        getSeedContext: async () => ({ segments: [], lastFedEventId: 0, cursorMs: 0 }),
        hooks: { onToolStart: () => {}, onToolCompleted: () => {}, onToolCall: () => {}, onProcessedEventId: () => {} },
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
        getDelta: async () => ({ pieces: [{ type: 'text', text: '<message id="4">after expiry</message>' }], lastFedEventId: 4, hasExternalContent: true }),
        envelopeText: 'ENV',
        cursorMs: 0,
        getSeedContext: async () => ({
          segments: [{ receivedAtMs: 4000, content: [{ type: 'text', text: '<message id="4">after expiry</message>' }] }],
          lastFedEventId: 4,
          cursorMs: 0,
        }),
        hooks: { onToolStart: () => {}, onToolCompleted: () => {}, onToolCall: () => {}, onProcessedEventId: () => {} },
      });
      expect(throwExpired).toBe(false);
      expect(created).toEqual(['acp-1', 'acp-2']);

      // Default dispose during an active turn cancels (without closing) the remote ACP turn and skips the completion commit, preserving the write-ahead interrupted state.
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
        getDelta: async () => (session2.getLastFedEventId() < 5
          ? { pieces: [{ type: 'text', text: '<message id="5">mid-shutdown</message>' }], lastFedEventId: 5, hasExternalContent: true }
          : { pieces: [], lastFedEventId: 5, hasExternalContent: false }),
        envelopeText: 'ENV',
        cursorMs: 0,
        getSeedContext: async () => ({ segments: [], lastFedEventId: 0, cursorMs: 0 }),
        hooks: {
          onToolStart: () => {},
          onToolCompleted: () => {},
          onToolCall: () => {},
          onProcessedEventId: id => { cancelProcessedIds.push(id); },
        },
      });
      await turnStartedP;
      expect(store.loadActive()?.interrupted).toBe(true);
      await session2.dispose();
      expect(cancelled).toEqual(['acp-2']);
      expect(closed).not.toContain('acp-2');
      releaseCancelTurn();
      await cancelP;
      expect(store.loadActive()?.interrupted).toBe(true);
      expect(store.loadActive()?.lastInputTokens).toBe(20);
      expect(cancelProcessedIds).toEqual([]);
      await session.dispose();
    } finally {
      db.$client.close();
    }
  });

  it('enforces AcpEndpoint.maxImagesAllowed on seed prompts under maxImagesAllowed=0', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const store = createAgentSessionStore(db, '-1012');
      const mcpServer = createLoopbackMcpServer({ logger });
      mcpServers.push(mcpServer);

      const describeImage = vi.fn(async ({ buffer, detail }: { buffer: Buffer; detail?: 'low' | 'high' }) =>
        `${detail ?? 'low'}:${buffer.toString('utf8')}`);

      const endpoint = makeAcpEndpoint({ maxImagesAllowed: 0 });
      const capturedPrompts: AcpContentBlock[][] = [];

      const client: AcpClient = {
        provider: createAgyProvider(),
        endpoint,
        ensureWorkspace: async () => endpoint.workspaceDir,
        ensureStarted: async () => { throw new Error('unused'); },
        createSession: async () => 'acp-zero',
        resumeSession: async () => {},
        closeSession: async () => {},
        setConfigOption: async () => {},
        cancelSession: () => {},
        runTurn: async (_sid, blocks) => {
          capturedPrompts.push(blocks);
          return {
            stopReason: 'end_turn',
            text: '',
            thoughts: '',
            usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 15 },
          };
        },
        steerTurn: () => true,
        touchTurnActivity: () => {},
        onProcessExit: () => () => {},
        dispose: async () => {},
      };

      const session = createAcpAgentSession({
        chatId: '-1012',
        client,
        mcpServer,
        store,
        describeImage,
        logger,
      });

      await session.runTurn({
        systemPrompt: 'sys',
        tools: [],
        getDelta: async () => ({ pieces: [], lastFedEventId: 1, hasExternalContent: false }),
        envelopeText: 'ENV',
        cursorMs: 0,
        getSeedContext: async () => ({
          segments: [{
            receivedAtMs: 1000,
            content: [
              { type: 'text', text: '<message id="1">hi</message>' },
              { type: 'image', data: Buffer.from('seed-thumb'), mimeType: 'image/webp' },
            ],
          }],
          lastFedEventId: 1,
          cursorMs: 0,
        }),
        hooks: { onToolStart: () => {}, onToolCompleted: () => {}, onToolCall: () => {}, onProcessedEventId: () => {} },
      });

      expect(capturedPrompts[0]!.some(b => b.type === 'image')).toBe(false);
      expect(JSON.stringify(capturedPrompts[0])).toContain('low:seed-thumb');
      expect(session.getActiveImageCount()).toBe(0);

      await session.dispose();
    } finally {
      db.$client.close();
    }
  });

  it('tracks activeImageCount symmetrically on ACP and caps MCP read_image and steer against remaining budget', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const store = createAgentSessionStore(db, '-1014');
      const mcpServer = createLoopbackMcpServer({ logger });
      mcpServers.push(mcpServer);

      const makePng = (r: number) =>
        sharp({ create: { width: 1, height: 1, channels: 4, background: { r, g: 10, b: 20, alpha: 1 } } })
          .png()
          .toBuffer();
      const seedPng = await makePng(10);
      const steerRejectedPng = await makePng(20);
      const steerOverflowPng = await makePng(30);
      const toolPng1 = await makePng(40);
      const toolPng2 = await makePng(50);

      const labelByHex = new Map([
        [seedPng.toString('hex'), 'seed-png'],
        [steerRejectedPng.toString('hex'), 'steer-rejected'],
        [steerOverflowPng.toString('hex'), 'steer-overflow'],
        [toolPng1.toString('hex'), 'tool-1'],
        [toolPng2.toString('hex'), 'tool-2'],
      ]);
      const describeImage = vi.fn(async ({ buffer, detail }: { buffer: Buffer; detail?: 'low' | 'high' }) =>
        `${detail ?? 'low'}:${labelByHex.get(buffer.toString('hex')) ?? 'unknown'}`);

      const endpoint = makeAcpEndpoint({ maxImagesAllowed: 2 });
      const mcpUrls = new Map<string, string>();
      const capturedSteers: AcpContentBlock[][] = [];
      let acceptSteer = false;
      const mcpResponses: Array<{ result: { content: Array<{ type: string; text?: string }> } }> = [];
      let releaseTurn!: () => void;
      const turnGate = new Promise<void>(r => { releaseTurn = r; });
      let readyForSteer!: () => void;
      const readyForSteerP = new Promise<void>(r => { readyForSteer = r; });
      let proceedTools!: () => void;
      const proceedToolsP = new Promise<void>(r => { proceedTools = r; });

      const callMcpReadImage = async (url: string, idx: number) => {
        const resp = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: idx, method: 'tools/call', params: { name: 'read_image', arguments: { idx } } }),
        });
        return await resp.json() as { result: { content: Array<{ type: string; text?: string }> } };
      };

      const client: AcpClient = {
        provider: createAgyProvider(),
        endpoint,
        ensureWorkspace: async () => endpoint.workspaceDir,
        ensureStarted: async () => { throw new Error('unused'); },
        createSession: async p => {
          mcpUrls.set('acp-budget', p.mcpServers[0]!.url);
          return 'acp-budget';
        },
        resumeSession: async () => {},
        closeSession: async () => {},
        setConfigOption: async () => {},
        cancelSession: () => {},
        runTurn: async sid => {
          readyForSteer();
          await proceedToolsP;
          mcpResponses.push(await callMcpReadImage(mcpUrls.get(sid)!, 1));
          mcpResponses.push(await callMcpReadImage(mcpUrls.get(sid)!, 2));
          await turnGate;
          return {
            stopReason: 'end_turn',
            text: '',
            thoughts: '',
            usage: { inputTokens: 20, outputTokens: 5, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 25 },
          };
        },
        steerTurn: (_sid, blocks) => {
          if (!acceptSteer) return false;
          capturedSteers.push(blocks);
          return true;
        },
        touchTurnActivity: () => {},
        onProcessExit: () => () => {},
        dispose: async () => {},
      };

      const readImageTool = createTool({
        name: 'read_image',
        description: 'read image',
        schema: v.object({ idx: v.number() }),
        execute: ({ idx }) => ({
          content: [{ kind: 'image', data: idx === 1 ? toolPng1 : toolPng2, mimeType: 'image/png', detail: 'high' }],
          requiresFollowUp: true,
        }),
      });

      const session = createAcpAgentSession({
        chatId: '-1014',
        client,
        mcpServer,
        store,
        describeImage,
        logger,
      });

      let pendingDelta: AgentTurnDelta = { pieces: [], lastFedEventId: 1, hasExternalContent: false };
      const turnP = session.runTurn({
        systemPrompt: 'sys',
        tools: [readImageTool],
        getDelta: async () => pendingDelta,
        envelopeText: 'ENV',
        cursorMs: 0,
        getSeedContext: async () => ({
          segments: [{
            receivedAtMs: 1000,
            content: [
              { type: 'text', text: '<message id="1">hi</message>' },
              { type: 'image', data: seedPng, mimeType: 'image/png' },
            ],
          }],
          lastFedEventId: 1,
          cursorMs: 0,
        }),
        hooks: { onToolStart: () => {}, onToolCompleted: () => {}, onToolCall: () => {}, onProcessedEventId: () => {} },
      });

      await readyForSteerP;
      expect(session.getActiveImageCount()).toBe(1);

      // Rejected steerTurn releases its reserved image slot.
      pendingDelta = {
        pieces: [{ type: 'image', data: steerRejectedPng, mimeType: 'image/png' }],
        lastFedEventId: 2,
        hasExternalContent: true,
      };
      session.notifyNewEvents!();
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(session.getActiveImageCount()).toBe(1);

      pendingDelta = { pieces: [], lastFedEventId: 1, hasExternalContent: false };
      proceedTools();
      await waitUntil(() => mcpResponses.length === 2);
      expect(mcpResponses[0]!.result.content).toEqual([expect.objectContaining({ type: 'image' })]);
      expect(mcpResponses[1]!.result.content).toEqual([{ type: 'text', text: expect.stringContaining('high:tool-2') }]);
      expect(session.getActiveImageCount()).toBe(2);

      acceptSteer = true;
      pendingDelta = {
        pieces: [{ type: 'image', data: steerOverflowPng, mimeType: 'image/png' }],
        lastFedEventId: 3,
        hasExternalContent: true,
      };
      session.notifyNewEvents!();
      await waitUntil(() => capturedSteers.length === 1);
      expect(capturedSteers[0]!.some(b => b.type === 'image')).toBe(false);
      expect(JSON.stringify(capturedSteers[0])).toContain('low:steer-overflow');
      expect(session.getActiveImageCount()).toBe(2);

      releaseTurn();
      await turnP;
      expect(session.hasActiveSession()).toBe(true);
      expect(session.getActiveImageCount()).toBe(2);

      await session.reset({ cursorMs: 0 });
      expect(session.hasActiveSession()).toBe(false);
      expect(session.getActiveImageCount()).toBe(0);

      await session.dispose();
    } finally {
      db.$client.close();
    }
  });

  it('throws eagerly at factory time when ACP endpoint sets maxImagesAllowed without describeImage', () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const store = createAgentSessionStore(db, '-1013');
      const mcpServer = createLoopbackMcpServer({ logger });
      mcpServers.push(mcpServer);

      const endpoint = makeAcpEndpoint({ maxImagesAllowed: 0 });
      const client: AcpClient = {
        provider: createAgyProvider(),
        endpoint,
        ensureWorkspace: async () => endpoint.workspaceDir,
        ensureStarted: async () => { throw new Error('unused'); },
        createSession: async () => 'unused',
        resumeSession: async () => {},
        closeSession: async () => {},
        setConfigOption: async () => {},
        cancelSession: () => {},
        runTurn: async () => { throw new Error('unused'); },
        steerTurn: () => false,
        touchTurnActivity: () => {},
        onProcessExit: () => () => {},
        dispose: async () => {},
      };

      expect(() => createAcpAgentSession({
        chatId: '-1013',
        client,
        mcpServer,
        store,
        logger,
      })).toThrow();
    } finally {
      db.$client.close();
    }
  });

  it('ignores post-dispose MCP read_image completion without mutating activeImageCount or calling describeImage', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const store = createAgentSessionStore(db, '-1016');
      const mcpServer = createLoopbackMcpServer({ logger });
      mcpServers.push(mcpServer);

      const describeImage = vi.fn(async () => 'should-not-run');
      const endpoint = makeAcpEndpoint({ maxImagesAllowed: 1 });
      const mcpUrls = new Map<string, string>();
      let turnCalls = 0;
      let toolStarted!: () => void;
      const toolStartedP = new Promise<void>(r => { toolStarted = r; });
      let releaseTool!: () => void;
      const toolGate = new Promise<void>(r => { releaseTool = r; });
      let releaseTurn2!: () => void;
      const turn2Gate = new Promise<void>(r => { releaseTurn2 = r; });
      let mcpFetchP: Promise<Response> | null = null;

      const client: AcpClient = {
        provider: createAgyProvider(),
        endpoint,
        ensureWorkspace: async () => endpoint.workspaceDir,
        ensureStarted: async () => { throw new Error('unused'); },
        createSession: async p => {
          mcpUrls.set('acp-dispose', p.mcpServers[0]!.url);
          return 'acp-dispose';
        },
        resumeSession: async () => {},
        closeSession: async () => {},
        setConfigOption: async () => {},
        cancelSession: () => {},
        runTurn: async sid => {
          turnCalls++;
          if (turnCalls === 2) {
            mcpFetchP = fetch(mcpUrls.get(sid)!, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_image', arguments: {} } }),
            });
            await turn2Gate;
          }
          return {
            stopReason: 'end_turn',
            text: '',
            thoughts: '',
            usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 15 },
          };
        },
        steerTurn: () => true,
        touchTurnActivity: () => {},
        onProcessExit: () => () => {},
        dispose: async () => {},
      };

      const deferredReadImage = createTool({
        name: 'read_image',
        description: 'read two images',
        schema: v.object({}),
        execute: async () => {
          toolStarted();
          await toolGate;
          return {
            content: [
              { kind: 'image', data: Buffer.from('img-1'), mimeType: 'image/png', detail: 'high' },
              { kind: 'image', data: Buffer.from('img-2'), mimeType: 'image/png', detail: 'high' },
            ],
            requiresFollowUp: true,
          };
        },
      });

      const session = createAcpAgentSession({
        chatId: '-1016',
        client,
        mcpServer,
        store,
        describeImage,
        logger,
      });

      const hooks = { onToolStart: () => {}, onToolCompleted: () => {}, onToolCall: () => {}, onProcessedEventId: () => {} };
      await session.runTurn({
        systemPrompt: 'sys',
        tools: [deferredReadImage],
        getDelta: async () => ({ pieces: [], lastFedEventId: 1, hasExternalContent: false }),
        envelopeText: 'ENV1',
        cursorMs: 0,
        getSeedContext: async () => ({
          segments: [{ receivedAtMs: 1000, content: [{ type: 'text', text: 'turn 1' }] }],
          lastFedEventId: 1,
          cursorMs: 0,
        }),
        hooks,
      });
      expect(session.hasActiveSession()).toBe(true);
      expect(session.getActiveImageCount()).toBe(0);

      const turn2P = session.runTurn({
        systemPrompt: 'sys',
        tools: [deferredReadImage],
        getDelta: async () => ({ pieces: [{ type: 'text', text: 'turn 2' }], lastFedEventId: 2, hasExternalContent: true }),
        envelopeText: 'ENV2',
        cursorMs: 0,
        getSeedContext: async () => ({ segments: [], lastFedEventId: 0, cursorMs: 0 }),
        hooks,
      });

      await toolStartedP;
      await session.dispose();
      releaseTool();

      const mcpResp = await mcpFetchP!;
      const mcpJson = await mcpResp.json() as { error?: { message: string }; result?: { isError?: boolean } };
      expect(mcpJson.error != null || mcpJson.result?.isError === true).toBe(true);

      releaseTurn2();
      await turn2P;

      expect(session.getActiveImageCount()).toBe(0);
      expect(describeImage).not.toHaveBeenCalled();
    } finally {
      db.$client.close();
    }
  });

  it('resets activeImageCount immediately when discarding an old ACP session before re-seed setup fails', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const store = createAgentSessionStore(db, '-1017');
      const mcpServer = createLoopbackMcpServer({ logger });
      mcpServers.push(mcpServer);

      const png = await sharp({
        create: { width: 1, height: 1, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 1 } },
      }).png().toBuffer();

      const endpoint = makeAcpEndpoint({ maxImagesAllowed: 2 });
      const closedSessions: string[] = [];
      let nextSid = 1;

      const client: AcpClient = {
        provider: createAgyProvider(),
        endpoint,
        ensureWorkspace: async () => endpoint.workspaceDir,
        ensureStarted: async () => { throw new Error('unused'); },
        createSession: async () => `acp-${nextSid++}`,
        resumeSession: async () => {},
        closeSession: async sid => { closedSessions.push(sid); },
        setConfigOption: async sid => {
          if (sid === 'acp-2') throw new Error('config setup failed');
        },
        cancelSession: () => {},
        runTurn: async () => ({
          stopReason: 'end_turn',
          text: '',
          thoughts: '',
          usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 15 },
        }),
        steerTurn: () => true,
        touchTurnActivity: () => {},
        onProcessExit: () => () => {},
        dispose: async () => {},
      };

      const session = createAcpAgentSession({
        chatId: '-1017',
        client,
        mcpServer,
        store,
        describeImage: async () => 'unused',
        logger,
      });

      const hooks = { onToolStart: () => {}, onToolCompleted: () => {}, onToolCall: () => {}, onProcessedEventId: () => {} };
      await session.runTurn({
        systemPrompt: 'sys-v1',
        tools: [],
        getDelta: async () => ({ pieces: [], lastFedEventId: 1, hasExternalContent: false }),
        envelopeText: 'ENV1',
        cursorMs: 0,
        getSeedContext: async () => ({
          segments: [{
            receivedAtMs: 1000,
            content: [
              { type: 'text', text: 'seed' },
              { type: 'image', data: png, mimeType: 'image/png' },
            ],
          }],
          lastFedEventId: 1,
          cursorMs: 0,
        }),
        hooks,
      });
      expect(session.hasActiveSession()).toBe(true);
      expect(session.getActiveImageCount()).toBe(1);

      await expect(session.runTurn({
        systemPrompt: 'sys-v2',
        tools: [],
        getDelta: async () => ({ pieces: [], lastFedEventId: 2, hasExternalContent: false }),
        envelopeText: 'ENV2',
        cursorMs: 0,
        getSeedContext: async () => ({
          segments: [{ receivedAtMs: 2000, content: [{ type: 'text', text: 'reseed' }] }],
          lastFedEventId: 2,
          cursorMs: 0,
        }),
        hooks,
      })).rejects.toThrow('config setup failed');

      expect(closedSessions).toEqual(['acp-1', 'acp-2']);
      expect(session.getActiveImageCount()).toBe(0);

      await session.dispose();
    } finally {
      db.$client.close();
    }
  });

  it('blocks steering after any requiresFollowUp=false tool and closes uncommitted remote ACP sessions on closeRemote dispose', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const store = createAgentSessionStore(db, '-1007');
      const mcpServer = createLoopbackMcpServer({ logger });
      mcpServers.push(mcpServer);
      const endpoint = makeAcpEndpoint();

      let nextSid = 1;
      const mcpUrls = new Map<string, string>();
      const steers: AcpContentBlock[][] = [];
      const cancelled: string[] = [];
      const closed: string[] = [];
      let toolDone!: () => void;
      const toolDoneP = new Promise<void>(r => { toolDone = r; });
      let releaseTurn!: () => void;
      const turnGate = new Promise<void>(r => { releaseTurn = r; });

      const turnHandler = async (mcpUrl: string): Promise<AcpPromptResult> => {
        await fetch(mcpUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'message_subagent', arguments: { text: 'continue' } },
          }),
        });
        toolDone();
        await turnGate;
        return {
          stopReason: 'cancelled',
          text: '',
          thoughts: '',
          usage: { inputTokens: 10, outputTokens: 2, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 12 },
        };
      };

      const client: AcpClient = {
        provider: createAgyProvider(),
        endpoint,
        ensureWorkspace: async () => endpoint.workspaceDir,
        ensureStarted: async () => { throw new Error('unused'); },
        createSession: async p => {
          const sid = `acp-${nextSid++}`;
          mcpUrls.set(sid, p.mcpServers[0]!.url);
          return sid;
        },
        resumeSession: async (sid, p: { cwd: string; mcpServers: AcpMcpServerConfig[] }) => {
          mcpUrls.set(sid, p.mcpServers[0]!.url);
        },
        closeSession: async sid => { closed.push(sid); },
        setConfigOption: async () => {},
        cancelSession: sid => { cancelled.push(sid); },
        runTurn: async sid => await turnHandler(mcpUrls.get(sid)!),
        steerTurn: (_sid, blocks) => {
          steers.push(blocks);
          return true;
        },
        touchTurnActivity: () => {},
        onProcessExit: () => () => {},
        dispose: async () => {},
      };

      const messageSubagentTool = createTool({
        name: 'message_subagent',
        description: 'message subagent',
        schema: v.object({ text: v.string() }),
        execute: () => ({ content: '{"ok":true}', requiresFollowUp: false }),
      });

      const session = createAcpAgentSession({ chatId: '-1007', client, mcpServer, store, logger });

      let pendingDelta: AgentTurnDelta = { pieces: [], lastFedEventId: 1, hasExternalContent: false };
      const runP = session.runTurn({
        systemPrompt: 'sys',
        tools: [messageSubagentTool],
        getDelta: async () => pendingDelta,
        envelopeText: 'ENV',
        cursorMs: 0,
        getSeedContext: async () => ({
          segments: [{ receivedAtMs: 1000, content: [{ type: 'text', text: 'seed' }] }],
          lastFedEventId: 1,
          cursorMs: 0,
        }),
        hooks: { onProcessedEventId: () => {} },
      });

      await toolDoneP;
      pendingDelta = {
        pieces: [{ type: 'text', text: 'arrived during wind-down' }],
        lastFedEventId: 2,
        hasExternalContent: true,
      };
      session.notifyNewEvents!();
      await new Promise(resolve => setTimeout(resolve, 25));
      expect(steers).toEqual([]);

      expect(store.loadActive()).toMatchObject({ providerSessionId: 'acp-1', interrupted: true });
      await session.dispose({ closeRemote: true });
      expect(cancelled).toEqual(['acp-1']);
      expect(closed).toEqual(['acp-1']);

      releaseTurn();
      await runP;
    } finally {
      db.$client.close();
    }
  });
});

describe('LlmAgentSession.compact (two-stage cache-friendly compaction)', () => {
  it('uses Attempt 1 live prefix (exact system + tools + entries) without mutating agent_session_entries or calling getFallbackContext', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const store = createAgentSessionStore(db, '-1030');
      const session = createLlmAgentSession({
        chatId: '-1030',
        endpoint: makeLlmEndpoint('model-a', 'anthropic-messages'),
        maxContextEstTokens: 100_000,
        store,
        logger,
      });

      const tools = [makeSendTool(), makeBashTool()];
      anthropicCall.mockResolvedValueOnce({
        entries: [{ role: 'assistant', content: [{ type: 'text', text: 'silent reply' }] }],
        text: 'silent reply',
        toolCalls: [],
        usage,
        forceApplied: false,
      });
      await session.runTurn({
        systemPrompt: 'LIVE_SYS_PROMPT',
        tools,
        getDelta: async () => ({ pieces: [], lastFedEventId: 1, hasExternalContent: false }),
        envelopeText: 'ENV_1',
        cursorMs: 0,
        getSeedContext: async () => ({
          segments: [{ receivedAtMs: 1000, content: [{ type: 'text', text: '<message id="1">hello</message>' }] }],
          lastFedEventId: 1,
          cursorMs: 0,
        }),
        hooks: { onProcessedEventId: () => {} },
      });

      const activeId = store.loadActive()!.id;
      const entriesBefore = store.loadEntries(activeId);
      const getFallbackContext = vi.fn(() => ({
        segments: [{ receivedAtMs: 0, content: [{ type: 'text' as const, text: 'unused fallback' }] }],
      }));

      anthropicCall.mockResolvedValueOnce({
        entries: [{ role: 'assistant', content: [{ type: 'text', text: '  Live compacted summary  ' }] }],
        text: '  Live compacted summary  ',
        toolCalls: [],
        usage: { inputTokens: 150, outputTokens: 30, cacheReadTokens: 120, cacheWriteTokens: 0 },
        forceApplied: false,
      });

      const result = await session.compact({
        prompt: 'LIVE_COMPACT_PROMPT',
        fallbackSystem: 'FALLBACK_SYS',
        fallbackPrompt: 'FALLBACK_PROMPT',
        getFallbackContext,
      });

      expect(result).toEqual({
        summary: 'Live compacted summary',
        usage: { inputTokens: 150, outputTokens: 30, cacheReadTokens: 120, cacheWriteTokens: 0 },
        usedFallback: false,
      });
      expect(getFallbackContext).not.toHaveBeenCalled();
      expect(store.loadEntries(activeId)).toEqual(entriesBefore);

      const compactCall = anthropicCall.mock.calls[1]![0];
      expect(compactCall.system).toBe('LIVE_SYS_PROMPT');
      expect(compactCall.tools?.map(t => t.name)).toEqual(['send_message', 'bash']);
      expect(compactCall.entries).toHaveLength(3);
      expect(compactCall.entries[2]).toEqual({
        role: 'user',
        content: [{ type: 'text', text: 'LIVE_COMPACT_PROMPT' }],
      });
    } finally {
      db.$client.close();
    }
  });

  it('falls back to tool-less Attempt 2 on tool calls or empty text, accumulates usage, and supports cold start', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const store = createAgentSessionStore(db, '-1031');
      const session = createLlmAgentSession({
        chatId: '-1031',
        endpoint: makeLlmEndpoint('model-a', 'anthropic-messages'),
        maxContextEstTokens: 100_000,
        store,
        logger,
      });

      anthropicCall.mockResolvedValueOnce({
        entries: [{ role: 'assistant', content: [{ type: 'text', text: 'cold start summary' }] }],
        text: 'cold start summary',
        toolCalls: [],
        usage: { inputTokens: 40, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
        forceApplied: false,
      });
      const coldResult = await session.compact({
        prompt: 'LIVE_PROMPT',
        fallbackSystem: 'FALLBACK_SYS',
        fallbackPrompt: 'FALLBACK_PROMPT',
        getFallbackContext: () => ({
          segments: [{ receivedAtMs: 0, content: [{ type: 'text', text: 'evicted history' }] }],
        }),
      });
      expect(coldResult).toEqual({
        summary: 'cold start summary',
        usage: { inputTokens: 40, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
        usedFallback: true,
      });
      const coldCall = anthropicCall.mock.calls[0]![0];
      expect(coldCall.system).toBe('FALLBACK_SYS');
      expect(coldCall.tools).toBeUndefined();
      expect(coldCall.entries).toEqual([{
        role: 'user',
        content: [
          { type: 'text', text: 'evicted history' },
          { type: 'text', text: 'FALLBACK_PROMPT' },
        ],
      }]);

      anthropicCall
        .mockResolvedValueOnce({
          entries: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'bash', input: { command: 'ls' } }] }],
          text: '',
          toolCalls: [{ callId: 'tu_1', name: 'bash', args: '{"command":"ls"}' }],
          usage,
          forceApplied: false,
        })
        .mockResolvedValueOnce({
          entries: [{ role: 'assistant', content: [{ type: 'text', text: 'checked files' }] }],
          text: 'checked files',
          toolCalls: [],
          usage,
          forceApplied: false,
        });
      await session.runTurn({
        systemPrompt: 'LIVE_SYS',
        tools: [makeBashTool()],
        getDelta: async () => ({ pieces: [], lastFedEventId: 1, hasExternalContent: false }),
        envelopeText: 'ENV',
        cursorMs: 0,
        getSeedContext: async () => ({
          segments: [{ receivedAtMs: 1000, content: [{ type: 'text', text: 'start task' }] }],
          lastFedEventId: 1,
          cursorMs: 0,
        }),
        hooks: { onProcessedEventId: () => {} },
      });

      anthropicCall
        .mockResolvedValueOnce({
          entries: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'bad_tc', name: 'bash', input: { command: 'whoami' } }] }],
          text: 'running bash',
          toolCalls: [{ callId: 'bad_tc', name: 'bash', args: '{"command":"whoami"}' }],
          usage: { inputTokens: 200, outputTokens: 15, cacheReadTokens: 180, cacheWriteTokens: 0 },
          forceApplied: false,
        })
        .mockResolvedValueOnce({
          entries: [{ role: 'assistant', content: [{ type: 'text', text: 'fallback after tool call' }] }],
          text: 'fallback after tool call',
          toolCalls: [],
          usage: { inputTokens: 100, outputTokens: 25, cacheReadTokens: 0, cacheWriteTokens: 0 },
          forceApplied: false,
        });

      const toolFallback = await session.compact({
        prompt: 'LIVE_PROMPT',
        fallbackSystem: 'FALLBACK_SYS',
        fallbackPrompt: 'FALLBACK_PROMPT',
      });
      expect(toolFallback).toEqual({
        summary: 'fallback after tool call',
        usage: { inputTokens: 300, outputTokens: 40, cacheReadTokens: 180, cacheWriteTokens: 0 },
        usedFallback: true,
      });
      const fallbackCall = anthropicCall.mock.calls[4]![0];
      expect(fallbackCall.system).toBe('FALLBACK_SYS');
      expect(fallbackCall.tools).toBeUndefined();
      expect(fallbackCall.entries).toHaveLength(1);
      const fallbackBlocks = (fallbackCall.entries[0] as { content: Array<{ type: string; text?: string }> }).content;
      const fallbackText = fallbackBlocks.map(b => b.text ?? '').join('\n');
      expect(fallbackText).toContain('[Tool Call: bash]');
      expect(fallbackText).toContain('hello.txt');
      const serialized = JSON.stringify(fallbackCall.entries);
      expect(serialized).not.toContain('"type":"tool_use"');
      expect(serialized).not.toContain('"type":"tool_result"');

      anthropicCall
        .mockResolvedValueOnce({
          entries: [{ role: 'assistant', content: [] }],
          text: '   ',
          toolCalls: [],
          usage: { inputTokens: 210, outputTokens: 0, cacheReadTokens: 190, cacheWriteTokens: 0 },
          forceApplied: false,
        })
        .mockResolvedValueOnce({
          entries: [{ role: 'assistant', content: [] }],
          text: '',
          toolCalls: [],
          usage: { inputTokens: 90, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
          forceApplied: false,
        })
        .mockResolvedValueOnce({
          entries: [{ role: 'assistant', content: [{ type: 'text', text: 'fallback after empty' }] }],
          text: 'fallback after empty',
          toolCalls: [],
          usage: { inputTokens: 90, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
          forceApplied: false,
        });

      const emptyFallback = await session.compact({
        prompt: 'LIVE_PROMPT',
        fallbackSystem: 'FALLBACK_SYS',
        fallbackPrompt: 'FALLBACK_PROMPT',
      });
      expect(emptyFallback).toEqual({
        summary: 'fallback after empty',
        usage: { inputTokens: 390, outputTokens: 20, cacheReadTokens: 190, cacheWriteTokens: 0 },
        usedFallback: true,
      });
    } finally {
      db.$client.close();
    }
  });
});

describe('AcpAgentSession.compact (two-stage cache-friendly compaction)', () => {
  it('hits live ACP session on Attempt 1, blocks MCP tool side-effects and falls back to mcpServers=[] temp session on tool call, and handles -32002 / cold start cleanly', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const store = createAgentSessionStore(db, '-1032');
      const mcpServer = createLoopbackMcpServer({ logger });
      mcpServers.push(mcpServer);
      const endpoint = makeAcpEndpoint();

      let nextSid = 1;
      const createdSessions: Array<{ sid: string; mcpServers: AcpMcpServerConfig[]; meta?: Record<string, unknown> }> = [];
      const closedSessions: string[] = [];
      const configOptionCalls: string[] = [];
      const promptCalls: Array<{ sid: string; blocks: AcpContentBlock[] }> = [];
      const mcpUrls = new Map<string, string>();
      let resumeThrowsExpired = false;
      let turnHandler!: (sid: string, blocks: AcpContentBlock[], mcpUrl?: string) => Promise<AcpPromptResult>;

      const client: AcpClient = {
        provider: createAgyProvider(),
        endpoint,
        ensureWorkspace: async () => endpoint.workspaceDir,
        ensureStarted: async () => { throw new Error('unused'); },
        createSession: async p => {
          const sid = `acp-${nextSid++}`;
          createdSessions.push({ sid, mcpServers: p.mcpServers, meta: p.meta });
          if (p.mcpServers[0]) mcpUrls.set(sid, p.mcpServers[0].url);
          return sid;
        },
        resumeSession: async (sid, p) => {
          if (resumeThrowsExpired) {
            resumeThrowsExpired = false;
            throw new AcpSessionNotFoundError('expired');
          }
          if (p.mcpServers[0]) mcpUrls.set(sid, p.mcpServers[0].url);
        },
        closeSession: async sid => { closedSessions.push(sid); },
        setConfigOption: async sid => { configOptionCalls.push(sid); },
        cancelSession: () => {},
        runTurn: async (sid, blocks) => {
          promptCalls.push({ sid, blocks });
          return await turnHandler(sid, blocks, mcpUrls.get(sid));
        },
        steerTurn: () => false,
        touchTurnActivity: () => {},
        onProcessExit: () => () => {},
        dispose: async () => {},
      };

      const sideEffectToolSpy = vi.fn(() => ({ content: 'side-effect-executed', requiresFollowUp: false }));
      const guardedTool = createTool({
        name: 'send_message',
        description: 'send',
        schema: v.object({ text: v.string() }),
        execute: sideEffectToolSpy,
      });

      const session = createAcpAgentSession({ chatId: '-1032', client, mcpServer, store, logger });

      turnHandler = async () => ({
        stopReason: 'end_turn',
        text: 'cold ACP summary',
        thoughts: '',
        usage: { inputTokens: 60, outputTokens: 15, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 75 },
      });
      const coldResult = await session.compact({
        prompt: 'LIVE_PROMPT',
        fallbackSystem: 'ACP_FALLBACK_SYS',
        fallbackPrompt: 'ACP_FALLBACK_PROMPT',
        getFallbackContext: () => ({
          summary: 'prior cold summary',
          header: 'Task: keep blocks isolated',
          segments: [{ receivedAtMs: 0, content: [{ type: 'text', text: 'cold history' }] }],
        }),
      });
      expect(coldResult).toEqual({
        summary: 'cold ACP summary',
        usage: { inputTokens: 60, outputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0 },
        usedFallback: true,
      });
      expect(promptCalls[0]?.blocks).toEqual([
        { type: 'text', text: '[Conversation summary]\nprior cold summary' },
        { type: 'text', text: 'Task: keep blocks isolated' },
        { type: 'text', text: 'cold history' },
        { type: 'text', text: 'ACP_FALLBACK_PROMPT' },
      ]);
      expect(createdSessions[0]).toMatchObject({
        sid: 'acp-1',
        mcpServers: [],
        meta: { antigravity: { systemPrompt: { append: 'ACP_FALLBACK_SYS' } } },
      });
      expect(configOptionCalls).toContain('acp-1');
      expect(closedSessions).toEqual(['acp-1']);

      turnHandler = async () => ({
        stopReason: 'end_turn',
        text: '',
        thoughts: '',
        usage: { inputTokens: 120, outputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 130 },
      });
      await session.runTurn({
        systemPrompt: 'LIVE_ACP_SYS',
        tools: [guardedTool],
        getDelta: async () => ({ pieces: [], lastFedEventId: 1, hasExternalContent: false }),
        envelopeText: 'ENV',
        cursorMs: 0,
        getSeedContext: async () => ({
          segments: [{ receivedAtMs: 1000, content: [{ type: 'text', text: 'hello' }] }],
          lastFedEventId: 1,
          cursorMs: 0,
        }),
        hooks: { onProcessedEventId: () => {} },
      });

      const unusedFallback = vi.fn(() => ({
        segments: [{ receivedAtMs: 0, content: [{ type: 'text' as const, text: 'unused' }] }],
      }));
      turnHandler = async sid => {
        expect(sid).toBe('acp-2');
        return {
          stopReason: 'end_turn',
          text: 'live ACP summary',
          thoughts: '',
          usage: { inputTokens: 100, outputTokens: 25, cachedReadTokens: 80, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 205 },
        };
      };
      const liveResult = await session.compact({
        prompt: 'LIVE_ACP_PROMPT',
        fallbackSystem: 'ACP_FALLBACK_SYS',
        getFallbackContext: unusedFallback,
      });
      expect(liveResult).toEqual({
        summary: 'live ACP summary',
        usage: { inputTokens: 180, outputTokens: 25, cacheReadTokens: 80, cacheWriteTokens: 0 },
        usedFallback: false,
      });
      expect(unusedFallback).not.toHaveBeenCalled();
      expect(promptCalls.at(-1)).toEqual({
        sid: 'acp-2',
        blocks: [{ type: 'text', text: 'LIVE_ACP_PROMPT' }],
      });

      turnHandler = async (sid, _blocks, mcpUrl) => {
        if (sid === 'acp-2') {
          const resp = await fetch(mcpUrl!, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: { name: 'send_message', arguments: { text: 'oops' } },
            }),
          });
          await resp.text();
          return {
            stopReason: 'end_turn',
            text: 'attempted tool call then wrote text',
            thoughts: '',
            usage: { inputTokens: 100, outputTokens: 10, cachedReadTokens: 90, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 200 },
          };
        }
        expect(sid).toBe('acp-3');
        return {
          stopReason: 'end_turn',
          text: 'fallback ACP summary after tool call',
          thoughts: '',
          usage: { inputTokens: 50, outputTokens: 20, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 70 },
        };
      };
      const toolFallbackResult = await session.compact({
        prompt: 'LIVE_ACP_PROMPT',
        fallbackSystem: 'ACP_FALLBACK_SYS',
        fallbackPrompt: 'ACP_FALLBACK_PROMPT',
        getFallbackContext: () => ({
          segments: [{ receivedAtMs: 0, content: [{ type: 'text', text: 'fallback slice' }] }],
        }),
      });
      expect(sideEffectToolSpy).not.toHaveBeenCalled();
      expect(toolFallbackResult).toEqual({
        summary: 'fallback ACP summary after tool call',
        usage: { inputTokens: 240, outputTokens: 30, cacheReadTokens: 90, cacheWriteTokens: 0 },
        usedFallback: true,
      });
      expect(createdSessions.find(s => s.sid === 'acp-3')?.mcpServers).toEqual([]);
      expect(closedSessions).toContain('acp-3');

      await session.dispose();

      resumeThrowsExpired = true;
      const resumedSession = createAcpAgentSession({ chatId: '-1032', client, mcpServer, store, logger });
      turnHandler = async sid => {
        expect(sid).toBe('acp-4');
        return {
          stopReason: 'end_turn',
          text: 'summary after -32002',
          thoughts: '',
          usage: { inputTokens: 70, outputTokens: 15, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 85 },
        };
      };
      const expiredResult = await resumedSession.compact({
        prompt: 'LIVE_ACP_PROMPT',
        fallbackSystem: 'ACP_FALLBACK_SYS',
        fallbackPrompt: 'ACP_FALLBACK_PROMPT',
        getLiveContext: () => ({ systemPrompt: 'LIVE_ACP_SYS', tools: [guardedTool] }),
        getFallbackContext: () => ({
          segments: [{ receivedAtMs: 0, content: [{ type: 'text', text: 'evicted after expiry' }] }],
        }),
      });
      expect(resumeThrowsExpired).toBe(false);
      expect(expiredResult).toEqual({
        summary: 'summary after -32002',
        usage: { inputTokens: 70, outputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0 },
        usedFallback: true,
      });
      expect(createdSessions.find(s => s.sid === 'acp-4')?.mcpServers).toEqual([]);
      expect(closedSessions).toContain('acp-4');
      await resumedSession.dispose();
    } finally {
      db.$client.close();
    }
  });
});

describe('maybeCompactChat (new agent_sessions row per compaction)', () => {
  it('triggers from active session lastInputTokens, opens a fresh agent_sessions row, avoids infinite bare-seed reset, and resets bloated tool sessions', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const chatId = '-1004';
      const eventStore = createEventStore(db, chatId);
      const sessionStore = createAgentSessionStore(db, chatId);
      const compactionStore = createCompactionStore(db, chatId);
      const compaction: CompactionConfig = {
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
      sessionStore.appendEntries(newActive.id, [
        { modelName: 'input', entry: { role: 'user', content: [{ type: 'text', text: 'seed' }] } },
        { modelName: 'primary', entry: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } },
      ]);
      const bareSeedNotReset = await maybeCompactChat({
        chatId,
        compaction: { ...compaction, workingWindowEstTokens: 10_000 },
        eventStore,
        sessionStore,
        compactionStore,
        agentSession,
        buildParams: cursorMs => (cursorMs ? { compactCursorMs: cursorMs } : {}),
        log: logger,
      });
      expect(bareSeedNotReset).toBe(false);

      sessionStore.appendEntries(newActive.id, [
        { modelName: 'tool', entry: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'huge output' }] } },
      ]);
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

  it('enforces primary endpoint maxImagesAllowed only on evicted window images when cold-start compaction triggers', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const chatId = '-1015';
      const eventStore = createEventStore(db, chatId);
      const sessionStore = createAgentSessionStore(db, chatId);
      const compactionStore = createCompactionStore(db, chatId);
      const describeImage = vi.fn(async ({ buffer }: { buffer: Buffer }) => `compact-alt:${buffer.toString('utf8')}`);

      eventStore.persistEvent({
        chatId,
        receivedAtMs: 1000,
        timestampSec: 1,
        utcOffsetMin: 480,
        payload: {
          type: 'message',
          messageId: '1',
          content: [{ type: 'text', text: 'A'.repeat(200) }],
          plainText: 'A'.repeat(200),
          attachments: [{ type: 'photo', thumbnailWebp: Buffer.from('old-img').toString('base64') }],
        },
      });
      eventStore.persistEvent({
        chatId,
        receivedAtMs: 2000,
        timestampSec: 2,
        utcOffsetMin: 480,
        payload: {
          type: 'message',
          messageId: '2',
          content: [{ type: 'text', text: 'recent' }],
          plainText: 'recent',
          attachments: [{ type: 'photo', thumbnailWebp: Buffer.from('recent-img').toString('base64') }],
        },
      });

      const agentSession = createLlmAgentSession({
        chatId,
        endpoint: makeLlmEndpoint('primary-text-only', 'anthropic-messages', { maxImagesAllowed: 0 }),
        maxContextEstTokens: 500,
        store: sessionStore,
        describeImage,
        logger,
      });

      const skipped = await maybeCompactChat({
        chatId,
        compaction: {
          maxContextEstTokens: 10_000,
          workingWindowEstTokens: 40,
        },
        eventStore,
        sessionStore,
        compactionStore,
        agentSession,
        buildParams: cursorMs => (cursorMs ? { compactCursorMs: cursorMs } : {}),
        primaryMaxImagesAllowed: 0,
        describeImage,
        log: logger,
      });
      expect(skipped).toBe(false);
      expect(describeImage).not.toHaveBeenCalled();

      anthropicCall.mockResolvedValueOnce({
        entries: [{ role: 'assistant', content: [{ type: 'text', text: 'summary with old-img' }] }],
        text: 'summary with old-img',
        toolCalls: [],
        usage,
        forceApplied: false,
      });
      const triggered = await maybeCompactChat({
        chatId,
        compaction: {
          maxContextEstTokens: 150,
          workingWindowEstTokens: 200,
        },
        eventStore,
        sessionStore,
        compactionStore,
        agentSession,
        buildParams: cursorMs => (cursorMs ? { compactCursorMs: cursorMs } : {}),
        primaryMaxImagesAllowed: 0,
        describeImage,
        log: logger,
      });
      expect(triggered).toBe(true);
      expect(describeImage).toHaveBeenCalledTimes(1);
      const sentEntries = anthropicCall.mock.calls[0]![0].entries;
      expect(getLlmProtocol('anthropic-messages').countEntryImages(sentEntries)).toBe(0);
      expect(JSON.stringify(sentEntries)).toContain('compact-alt:old-img');
    } finally {
      db.$client.close();
    }
  });

  it('resets activeProviderSessionId on ACP onProcessExit so next turn resumes cleanly, and restores persisted activeImageCount across restarts', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const store = createAgentSessionStore(db, '-1095');
      const mcpServer = createLoopbackMcpServer({ logger });
      mcpServers.push(mcpServer);
      const endpoint = makeAcpEndpoint({ maxImagesAllowed: 3 });

      const exitListeners = new Set<() => void>();
      const resumed: string[] = [];
      let nextSess = 1;
      const client: AcpClient = {
        provider: createAgyProvider(),
        endpoint,
        ensureWorkspace: async () => '/tmp/unused-mock',
        ensureStarted: async () => ({} as never),
        createSession: async () => `sess-${nextSess++}`,
        resumeSession: async sid => { resumed.push(sid); },
        closeSession: async () => {},
        setConfigOption: async () => {},
        cancelSession: () => {},
        runTurn: async () => ({
          stopReason: 'end_turn',
          text: 'ok',
          thoughts: '',
          usage: { inputTokens: 10, outputTokens: 5, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 15 },
        }),
        steerTurn: () => false,
        touchTurnActivity: () => {},
        onProcessExit: listener => {
          exitListeners.add(listener);
          return () => { exitListeners.delete(listener); };
        },
        dispose: async () => {},
      };

      const png = await sharp({
        create: { width: 2, height: 2, channels: 3, background: { r: 20, g: 40, b: 60 } },
      }).png().toBuffer();

      const session1 = createAcpAgentSession({
        chatId: '-1095',
        client,
        mcpServer,
        store,
        describeImage: async () => 'fallback-alt',
        logger,
      });

      let fedUpTo = 0;
      const makeReq = (id: number, withImages: number): AgentTurnRequest<CahciuaTool> => ({
        systemPrompt: 'sys',
        tools: [],
        getDelta: async () => {
          if (id <= fedUpTo)
            return { pieces: [], lastFedEventId: fedUpTo, hasExternalContent: false };
          fedUpTo = id;
          return {
            pieces: Array.from({ length: withImages }, () => ({ type: 'image' as const, data: png, mimeType: 'image/png' })),
            lastFedEventId: id,
            hasExternalContent: true,
          };
        },
        envelopeText: `ENV_${id}`,
        cursorMs: 0,
        getSeedContext: async () => {
          fedUpTo = id;
          return {
            segments: [{
              receivedAtMs: 1000,
              content: Array.from({ length: withImages }, () => ({ type: 'image' as const, data: png, mimeType: 'image/png' })),
            }],
            lastFedEventId: id,
            cursorMs: 0,
          };
        },
        hooks: {
          onProcessedEventId: () => {},
        },
      });

      await session1.runTurn(makeReq(1, 2));
      expect(session1.getActiveImageCount()).toBe(2);
      expect(store.loadActive()?.activeImageCount).toBe(2);
      expect(resumed).toEqual([]);

      for (const listener of exitListeners) listener();
      await session1.runTurn(makeReq(2, 1));
      expect(resumed).toEqual(['sess-1']);
      expect(session1.getActiveImageCount()).toBe(3);
      expect(store.loadActive()?.activeImageCount).toBe(3);

      await session1.dispose();
      expect(exitListeners.size).toBe(0);

      const session2 = createAcpAgentSession({
        chatId: '-1095',
        client,
        mcpServer,
        store,
        describeImage: async () => 'fallback-alt',
        logger,
      });
      expect(session2.getActiveImageCount()).toBe(3);
      await session2.reset({ cursorMs: 2000, summary: 'fresh' });
      expect(session2.getActiveImageCount()).toBe(0);
      expect(store.loadActive()?.activeImageCount).toBe(0);
      await session2.dispose();
    } finally {
      db.$client.close();
    }
  });

  it('falls back to tool-less compaction when live-prefix LLM compaction hits a context overflow error', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const store = createAgentSessionStore(db, '-1096');
      const session = createLlmAgentSession({
        chatId: '-1096',
        endpoint: makeLlmEndpoint('model-a', 'anthropic-messages'),
        maxContextEstTokens: 100_000,
        store,
        logger,
      });

      anthropicCall.mockResolvedValueOnce({
        entries: [{ role: 'assistant', content: [{ type: 'text', text: 'reply' }] }],
        text: 'reply',
        toolCalls: [],
        usage,
        forceApplied: false,
      });
      await session.runTurn({
        systemPrompt: 'sys',
        tools: [makeBashTool()],
        getDelta: async () => ({ pieces: [], lastFedEventId: 1, hasExternalContent: false }),
        envelopeText: 'ENV',
        cursorMs: 0,
        getSeedContext: async () => ({
          segments: [{ receivedAtMs: 1000, content: [{ type: 'text', text: 'hi' }] }],
          lastFedEventId: 1,
          cursorMs: 0,
        }),
        hooks: { onProcessedEventId: () => {} },
      });

      anthropicCall
        .mockRejectedValueOnce(new LlmHttpError('Messages API', 400, '{"error":{"message":"prompt is too long"}}'))
        .mockResolvedValueOnce({
          entries: [{ role: 'assistant', content: [{ type: 'text', text: 'fallback summary' }] }],
          text: 'fallback summary',
          toolCalls: [],
          usage,
          forceApplied: false,
        });

      const compacted = await session.compact({
        prompt: 'summarize live',
        fallbackSystem: 'fallback sys',
        fallbackPrompt: 'summarize fallback',
        getFallbackContext: () => ({
          segments: [{ receivedAtMs: 0, content: [{ type: 'text', text: 'condensed history' }] }],
        }),
      });
      expect(compacted.usedFallback).toBe(true);
      expect(compacted.summary).toBe('fallback summary');
    } finally {
      db.$client.close();
    }
  });

  it('counts existingSummary, cached downgraded image alt-texts (zero LLM calls), and probeInputTokens when deciding whether to compact', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const chatId = '-1006';
      const eventStore = createEventStore(db, chatId);
      const sessionStore = createAgentSessionStore(db, chatId);
      const compactionStore = createCompactionStore(db, chatId);

      const priorSummary = 'S'.repeat(380);
      compactionStore.persist({
        oldCursorMs: 0,
        newCursorMs: 500,
        summary: priorSummary,
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        createdAt: 500,
      });

      const img1 = Buffer.from('cached-old-photo');
      const img2 = Buffer.from('recent-photo');
      const cachedAltText = 'D'.repeat(600);
      const descCache = new Map([[imageCacheKey(img1), { altText: cachedAltText }]]);

      eventStore.persistEvent({
        chatId,
        receivedAtMs: 1_000,
        timestampSec: 1,
        utcOffsetMin: 0,
        payload: {
          type: 'message',
          messageId: '1',
          content: [{ type: 'text', text: 'old pic' }],
          plainText: 'old pic',
          attachments: [{ type: 'photo', thumbnailWebp: img1.toString('base64') }],
        },
      });
      eventStore.persistEvent({
        chatId,
        receivedAtMs: 2_000,
        timestampSec: 2,
        utcOffsetMin: 0,
        payload: {
          type: 'message',
          messageId: '2',
          content: [{ type: 'text', text: 'new pic' }],
          plainText: 'new pic',
          attachments: [{ type: 'photo', thumbnailWebp: img2.toString('base64') }],
        },
      });

      const describeImage = vi.fn(async () => 'should-not-be-called-for-estimation');
      const agentSession = createLlmAgentSession({
        chatId,
        endpoint: makeLlmEndpoint('primary-model'),
        maxContextEstTokens: 550,
        store: sessionStore,
        logger,
      });

      // Sized so neither priorSummary nor img1's cached downgrade crosses
      // maxContextEstTokens alone; both must be counted to trigger compaction.
      anthropicCall.mockResolvedValueOnce({
        entries: [{ role: 'assistant', content: [{ type: 'text', text: 'compacted from summary + cached alt' }] }],
        text: 'compacted from summary + cached alt',
        toolCalls: [],
        usage,
        forceApplied: false,
      });
      const triggeredBySummaryAndCache = await maybeCompactChat({
        chatId,
        compaction: {
          maxContextEstTokens: 550,
          workingWindowEstTokens: 200,
        },
        eventStore,
        sessionStore,
        compactionStore,
        agentSession,
        buildParams: cursorMs => (cursorMs ? { compactCursorMs: cursorMs } : {}),
        probeMaxImagesAllowed: 1,
        lookupImageDescription: key => descCache.get(key) ?? null,
        describeImage,
        log: logger,
      });
      expect(triggeredBySummaryAndCache).toBe(true);
      expect(describeImage).not.toHaveBeenCalled();
      expect(compactionStore.loadLatest()?.newCursorMs).toBeGreaterThan(500);

      eventStore.persistEvent({
        chatId,
        receivedAtMs: 3_000,
        timestampSec: 3,
        utcOffsetMin: 0,
        payload: {
          type: 'message',
          messageId: '3',
          content: [{ type: 'text', text: 'latest message' }],
          plainText: 'latest message',
          attachments: [],
        },
      });

      anthropicCall.mockResolvedValueOnce({
        entries: [{ role: 'assistant', content: [{ type: 'text', text: 'compacted from probeInputTokens' }] }],
        text: 'compacted from probeInputTokens',
        toolCalls: [],
        usage,
        forceApplied: false,
      });
      const triggeredByProbeTokens = await maybeCompactChat({
        chatId,
        compaction: {
          maxContextEstTokens: 5_000,
          workingWindowEstTokens: 100,
        },
        eventStore,
        sessionStore,
        compactionStore,
        agentSession,
        buildParams: cursorMs => (cursorMs ? { compactCursorMs: cursorMs } : {}),
        probeInputTokens: 5_500,
        log: logger,
      });
      expect(triggeredByProbeTokens).toBe(true);
      expect(compactionStore.loadLatest()?.summary).toBe('compacted from probeInputTokens');
    } finally {
      db.$client.close();
    }
  });
});
