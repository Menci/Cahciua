import { Format, initLogger, LogLevel, useLogger } from '@guiiai/logg';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../llm/call', () => ({ callLlm: vi.fn() }));

import { createLlmPrimarySession, LLM_ADAPTER_KIND } from './llm-adapter';
import { createMemoryPrimarySessionStore } from './types';
import type { PrimaryTurnRequest } from './types';
import { callLlm } from '../../llm/call';
import type { LlmEndpoint } from '../../llm/types';
import type { RenderedContext } from '../../rendering/types';
import { createTool } from '../tools/create-tool';
import type { TurnResponseV2 } from '../types';

initLogger(LogLevel.Error, Format.Pretty);
const logger = useLogger('llm-adapter-test');
const mockCallLlm = vi.mocked(callLlm);

const makeEndpoint = (model = 'model-a'): LlmEndpoint => ({
  apiBaseUrl: 'https://llm.example',
  apiKey: 'key',
  model,
  apiFormat: 'anthropic-messages',
});

const usage = { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 1 };

const makeSendMessageTool = () => createTool({
  name: 'send_message',
  description: 'send',
  parameters: {
    type: 'object',
    properties: {
      text: { type: 'string' },
      still_working: { type: 'boolean' },
    },
    required: ['text'],
  },
  execute: input => {
    const { still_working } = input as { text: string; still_working?: boolean };
    return { content: JSON.stringify({ ok: true, message_id: '55' }), requiresFollowUp: still_working ?? false };
  },
});

const rcWith = (receivedAtMs: number, text: string): RenderedContext => [{
  receivedAtMs,
  senderId: 'u1',
  content: [{ type: 'text', text }],
}];

beforeEach(() => {
  mockCallLlm.mockReset();
});

describe('createLlmPrimarySession', () => {
  it('seeds from canonical context, retains silent turns + per-turn envelopes, and feeds only deltas on later turns', async () => {
    const store = createMemoryPrimarySessionStore();
    const session = createLlmPrimarySession({
      chatId: '-1001',
      endpoint: makeEndpoint('model-a'),
      maxContextEstTokens: 100_000,
      store,
      logger,
    });

    const persistedTRs: TurnResponseV2[] = [];
    const run = (
      deltaText: string,
      envelopeText: string,
      watermarkId: number,
      watermarkMs: number,
      seedSummary?: string,
      seedRc?: RenderedContext,
    ) => {
      const req: PrimaryTurnRequest = {
        systemPrompt: 'sys',
        tools: [makeSendMessageTool()],
        delta: {
          pieces: [{ type: 'text', text: deltaText }],
          watermark: { lastFedEventId: watermarkId, lastFedEventMs: watermarkMs },
          hasExternalContent: true,
        },
        envelopeText,
        compactionCursorMs: 0,
        getSeedContext: async () => ({
          summary: seedSummary,
          rc: seedRc ?? rcWith(watermarkMs, deltaText),
          turnResponses: [],
          watermark: { lastFedEventId: watermarkId, lastFedEventMs: watermarkMs },
          compactionCursorMs: 0,
        }),
        hooks: {
          checkInterrupt: () => false,
          persistTurnResponse: async tr => { persistedTRs.push(tr); },
          onProcessedAt: () => {},
        },
      };
      return session.runTurn(req);
    };

    // Turn 1 (cold seed): silent plain-text turn with no tool calls.
    mockCallLlm.mockResolvedValueOnce({
      entries: [{
        kind: 'message',
        role: 'assistant',
        parts: [
          { kind: 'reasoning', data: { source: 'anthropicMessages', data: { type: 'thinking', thinking: 'hmm', signature: 'sig1' } } },
          { kind: 'text', text: 'Staying quiet for turn 1.' },
        ],
        reasoning: undefined,
      }],
      usage,
    });

    await run('<message id="1">hello</message>', 'ENV_TURN_1', 1, 1000, 'earlier summary');
    expect(session.getWatermark()).toEqual({ lastFedEventId: 1, lastFedEventMs: 1000 });

    // Turn 2 (warm delta): receives exact Turn 1 prefix + silent reply + Turn 2 delta.
    mockCallLlm.mockResolvedValueOnce({
      entries: [{
        kind: 'message',
        role: 'assistant',
        parts: [{ kind: 'toolCall', callId: 'c1', name: 'send_message', args: JSON.stringify({ text: 'hi!' }) }],
        reasoning: undefined,
      }],
      usage,
    });

    await run('<message id="2">still there?</message>', 'ENV_TURN_2', 2, 2000);

    const turn2Entries = mockCallLlm.mock.calls[1]![1];
    const textDump = turn2Entries.flatMap(entry => {
      if (entry.kind === 'toolResult') return [typeof entry.payload === 'string' ? entry.payload : ''];
      return entry.parts.flatMap(part => {
        if (part.kind === 'text') return [part.text];
        if (part.kind === 'reasoning') return [JSON.stringify(part.data)];
        return [];
      });
    }).join('\n');
    expect(textDump).toContain('earlier summary');
    expect(textDump).toContain('ENV_TURN_1');
    expect(textDump).toContain('Staying quiet for turn 1.');
    expect(textDump).toContain('<message id="2">still there?</message>');
    expect(textDump).toContain('ENV_TURN_2');
    // Same model keeps reasoning intact.
    expect(textDump).toContain('sig1');
    // Turn 1's message was not re-sent inside Turn 2's user message.
    const lastUser = turn2Entries[turn2Entries.length - 1]!;
    expect(JSON.stringify(lastUser)).not.toContain('hello');

    // Turn 3 with a DIFFERENT LLM model: continues primary_session_entries directly and strips incompatible reasoning.
    const switchedSession = createLlmPrimarySession({
      chatId: '-1001',
      endpoint: makeEndpoint('model-b'),
      maxContextEstTokens: 100_000,
      store,
      logger,
    });
    mockCallLlm.mockResolvedValueOnce({
      entries: [{
        kind: 'message',
        role: 'assistant',
        parts: [{ kind: 'text', text: 'switched ok' }],
        reasoning: undefined,
      }],
      usage,
    });

    await switchedSession.runTurn({
      systemPrompt: 'sys',
      tools: [makeSendMessageTool()],
      delta: {
        pieces: [{ type: 'text', text: '<message id="3">ping</message>' }],
        watermark: { lastFedEventId: 3, lastFedEventMs: 3000 },
        hasExternalContent: true,
      },
      envelopeText: 'ENV_TURN_3',
      compactionCursorMs: 0,
      getSeedContext: async () => { throw new Error('should not re-seed on LLM->LLM switch'); },
      hooks: {
        checkInterrupt: () => false,
        persistTurnResponse: async tr => { persistedTRs.push(tr); },
        onProcessedAt: () => {},
      },
    });

    const turn3Serialized = JSON.stringify(mockCallLlm.mock.calls[2]![1]);
    expect(turn3Serialized).toContain('Staying quiet for turn 1.');
    expect(turn3Serialized).not.toContain('sig1');
  });

  it('pauses typing and exits on send_message(still_working=false), continues when still_working=true', async () => {
    const store = createMemoryPrimarySessionStore();
    const session = createLlmPrimarySession({
      chatId: '-1002',
      endpoint: makeEndpoint(),
      maxContextEstTokens: 100_000,
      store,
      logger,
    });

    const stillWorkingCalls: boolean[] = [];
    mockCallLlm
      .mockResolvedValueOnce({
        entries: [{
          kind: 'message',
          role: 'assistant',
          parts: [{ kind: 'toolCall', callId: 's1', name: 'send_message', args: JSON.stringify({ text: 'working...', still_working: true }) }],
          reasoning: undefined,
        }],
        usage,
      })
      .mockResolvedValueOnce({
        entries: [{
          kind: 'message',
          role: 'assistant',
          parts: [{ kind: 'toolCall', callId: 's2', name: 'send_message', args: JSON.stringify({ text: 'all done!' }) }],
          reasoning: undefined,
        }],
        usage,
      });

    await session.runTurn({
      systemPrompt: 'sys',
      tools: [makeSendMessageTool()],
      delta: {
        pieces: [{ type: 'text', text: '<message id="1">go</message>' }],
        watermark: { lastFedEventId: 1, lastFedEventMs: 1000 },
        hasExternalContent: true,
      },
      envelopeText: 'ENV',
      compactionCursorMs: 0,
      getSeedContext: async () => ({
        rc: rcWith(1000, '<message id="1">go</message>'),
        turnResponses: [],
        watermark: { lastFedEventId: 1, lastFedEventMs: 1000 },
        compactionCursorMs: 0,
      }),
      hooks: {
        onSendMessageCompleted: sw => { stillWorkingCalls.push(sw); },
        checkInterrupt: () => false,
        persistTurnResponse: async () => {},
        onProcessedAt: () => {},
      },
    });

    expect(mockCallLlm).toHaveBeenCalledTimes(2);
    expect(stillWorkingCalls).toEqual([true, false]);
  });

  it('re-seeds from canonical context after ACP->LLM switch (Scheme B) and after compaction reset', async () => {
    const store = createMemoryPrimarySessionStore();
    // Simulate previous ACP session state in store.
    store.upsertSession({
      chatId: '-1003',
      generation: 4,
      adapterKind: 'acp:agy:agy',
      modelName: 'claude-sonnet|high',
      systemHash: 'hash',
      providerSessionId: 'acp-sess-9',
      compactionCursorMs: 0,
      lastFedEventId: 10,
      lastFedEventMs: 5000,
      needsSeed: false,
      updatedAt: 5001,
    });

    const session = createLlmPrimarySession({
      chatId: '-1003',
      endpoint: makeEndpoint('gpt-5'),
      maxContextEstTokens: 100_000,
      store,
      logger,
    });

    // Cross-adapter watermark starts empty until re-seeded.
    expect(session.getWatermark()).toEqual({ lastFedEventId: 0, lastFedEventMs: 0 });

    const acpShadowTr: TurnResponseV2 = {
      requestedAtMs: 2000,
      modelName: 'acp:agy:claude-sonnet',
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      entries: [
        { kind: 'message', role: 'assistant', parts: [{ kind: 'toolCall', callId: 'acp-1', name: 'bash', args: '{"command":"ls"}' }], reasoning: undefined },
        { kind: 'toolResult', callId: 'acp-1', payload: '{"ok":true}', requiresFollowUp: false },
      ],
    };

    mockCallLlm.mockResolvedValue({
      entries: [{ kind: 'message', role: 'assistant', parts: [{ kind: 'text', text: 'ok' }], reasoning: undefined }],
      usage,
    });

    const getSeedContext = vi.fn(async () => ({
      summary: 'prior summary',
      rc: rcWith(3000, '<message id="11">after switch</message>'),
      turnResponses: [acpShadowTr],
      watermark: { lastFedEventId: 11, lastFedEventMs: 3000 },
      compactionCursorMs: 0,
    }));

    await session.runTurn({
      systemPrompt: 'sys',
      tools: [],
      delta: {
        pieces: [{ type: 'text', text: '<message id="11">after switch</message>' }],
        watermark: { lastFedEventId: 11, lastFedEventMs: 3000 },
        hasExternalContent: true,
      },
      envelopeText: 'ENV',
      compactionCursorMs: 0,
      getSeedContext,
      hooks: { checkInterrupt: () => false, persistTurnResponse: async () => {}, onProcessedAt: () => {} },
    });

    expect(getSeedContext).toHaveBeenCalledOnce();
    const sentEntries = mockCallLlm.mock.calls[0]![1];
    expect(JSON.stringify(sentEntries)).toContain('acp-1');
    expect(JSON.stringify(sentEntries)).toContain('prior summary');
    expect(store.loadSession('-1003')).toMatchObject({
      generation: 5,
      adapterKind: LLM_ADAPTER_KIND,
      needsSeed: false,
      lastFedEventId: 11,
    });

    // Compaction reset marks needsSeed=true and bumps generation cleanly.
    await session.reset(3001);
    expect(store.loadSession('-1003')).toMatchObject({
      generation: 6,
      compactionCursorMs: 3001,
      needsSeed: true,
    });
    expect(await store.loadEntries('-1003', 5)).toEqual([]);
  });

  it('does not advance watermark or mutate ledger when step 1 callLlm throws', async () => {
    const store = createMemoryPrimarySessionStore();
    const session = createLlmPrimarySession({
      chatId: '-1004',
      endpoint: makeEndpoint(),
      maxContextEstTokens: 100_000,
      store,
      logger,
    });

    mockCallLlm.mockRejectedValueOnce(new Error('network down'));

    await expect(session.runTurn({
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
        rc: rcWith(1000, '<message id="1">hi</message>'),
        turnResponses: [],
        watermark: { lastFedEventId: 1, lastFedEventMs: 1000 },
        compactionCursorMs: 0,
      }),
      hooks: { checkInterrupt: () => false, persistTurnResponse: async () => {}, onProcessedAt: () => {} },
    })).rejects.toThrow('network down');

    expect(store.loadSession('-1004')).toBeNull();
    expect(session.getWatermark()).toEqual({ lastFedEventId: 0, lastFedEventMs: 0 });
  });
});
