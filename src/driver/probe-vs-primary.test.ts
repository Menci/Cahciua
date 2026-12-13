import { Format, initLogger, LogLevel, useLogger } from '@guiiai/logg';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../llm/call', async importOriginal => {
  const actual = await importOriginal<typeof import('../llm/call')>();
  return {
    ...actual,
    callLlm: vi.fn(),
  };
});

import { createDriver } from './index';
import { createMemoryPrimarySessionStore } from './primary';
import type { TurnResponseV2 } from './types';
import type { ResolvedChatConfig } from '../config/config';
import { callLlm } from '../llm/call';
import type { RenderedContext } from '../rendering/types';
import type { ConversationEntry } from '../unified-api/types';

initLogger(LogLevel.Log, Format.Pretty);
const logger = useLogger('probe-vs-primary-test');

const mockCallLlm = vi.mocked(callLlm);

const makeChatConfig = (): ResolvedChatConfig => ({
  primary: {
    kind: 'llm',
    model: {
      apiBaseUrl: 'mock',
      apiKey: 'k',
      model: 'mock-primary',
      apiFormat: 'openai-chat',
    },
  },
  systemFiles: [],
  sendTypingAction: false,
  blockedUserIds: [],
  debounce: { initialDelayMs: 1, typingExtendMs: 1, maxDelayMs: 50 },
  compaction: {
    model: { apiBaseUrl: 'mock', apiKey: 'k', model: 'mock-compact', apiFormat: 'openai-chat' },
    maxContextEstTokens: 200000,
    workingWindowEstTokens: 8000,
  },
  probe: {
    model: { apiBaseUrl: 'mock', apiKey: 'k', model: 'mock-probe', apiFormat: 'openai-chat' },
  },
  imageToText: { enabled: false, maxConcurrency: 1 },
  animationToText: { enabled: false, maxFrames: 0, maxConcurrency: 1 },
  customEmojiToText: { enabled: false, maxFrames: 0, maxConcurrency: 1 },
  tools: { banSpammer: false, bash: { backgroundThresholdSec: 10 } },
});

const buildRC = (): RenderedContext => [
  {
    receivedAtMs: 1000,
    senderId: 'user1',
    content: [{ type: 'text', text: '<message id="1" sender="Alice (@alice)" t="2025-01-01T00:00:01+00:00">hello bot</message>' }],
  },
  {
    receivedAtMs: 2000,
    senderId: 'bot',
    isMyself: true,
    isSelfSent: true,
    content: [{ type: 'text', text: '<message id="2" sender="Bot (@bot)" myself="true" t="2025-01-01T00:00:02+00:00">hi alice</message>' }],
  },
  {
    receivedAtMs: 3000,
    senderId: 'user1',
    content: [{ type: 'text', text: '<message id="3" sender="Alice (@alice)" t="2025-01-01T00:00:03+00:00">how are you?</message>' }],
  },
];

const buildTRs = (): TurnResponseV2[] => [{
  requestedAtMs: 2000,
  modelName: 'mock-primary',
  inputTokens: 100,
  outputTokens: 50,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  entries: [
    {
      kind: 'message',
      role: 'assistant',
      parts: [
        { kind: 'toolCall', callId: 'call1', name: 'send_message', args: JSON.stringify({ text: 'hi alice' }) },
        { kind: 'toolCall', callId: 'call2', name: 'bash', args: JSON.stringify({ command: 'date', timeout_seconds: 5 }) },
      ],
      reasoning: undefined,
    },
    {
      kind: 'toolResult',
      callId: 'call1',
      payload: JSON.stringify({ ok: true, message_id: '2' }),
      requiresFollowUp: false,
    },
    {
      kind: 'toolResult',
      callId: 'call2',
      payload: JSON.stringify({ exit_code: 0, output: 'Mon Jan  1 00:00:02 UTC 2025\n' }),
      requiresFollowUp: false,
    },
  ],
}];

const collectUserText = (entries: ConversationEntry[]): string =>
  entries.flatMap(e =>
    e.kind === 'message' && e.role === 'user'
      ? e.parts.flatMap(p => p.kind === 'text' ? [p.text] : [])
      : []).join('\n');

const collectAssistantToolCallNames = (entries: ConversationEntry[]): string[] =>
  entries.flatMap(e =>
    e.kind === 'message' && e.role === 'assistant'
      ? e.parts.flatMap(p => p.kind === 'toolCall' ? [p.name] : [])
      : []);

describe('probe vs primary view of bot\'s own messages', () => {
  it('probe sees bot xml in chat history; primary sees only the assistant tool call', async () => {
    mockCallLlm.mockReset();

    mockCallLlm.mockImplementation(async (config, _entries) => {
      if (config.model === 'mock-probe') {
        const out: ConversationEntry[] = [{
          kind: 'message',
          role: 'assistant',
          parts: [{
            kind: 'toolCall',
            callId: 'probe1',
            name: 'decide',
            args: JSON.stringify({
              should_act: 'send_message',
              reason: 'Alice asked the bot directly. Plausible: (a) react 👀 to acknowledge then reply, (b) reply with a brief comment, (c) search for current info first then send the findings.',
            }),
          }],
          reasoning: undefined,
        }];
        return { entries: out, usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 } };
      }
      const out: ConversationEntry[] = [{
        kind: 'message',
        role: 'assistant',
        parts: [{
          kind: 'toolCall',
          callId: 'primary1',
          name: 'send_message',
          args: JSON.stringify({ text: 'I am fine, thanks!' }),
        }],
        reasoning: undefined,
      }];
      return { entries: out, usage: { inputTokens: 20, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 } };
    });

    const trs = buildTRs();
    const persistedTRs: TurnResponseV2[] = [];

    const driver = createDriver(
      { chatIds: ['-100123'], resolveChatConfig: () => makeChatConfig() },
      {
        loadTurnResponses: async () => [...trs, ...persistedTRs],
        persistTurnResponse: async (_, tr) => { persistedTRs.push(tr); },
        persistProbeResponse: async () => {},
        loadLastActivatedProbe: async () => null,
        sendMessage: async () => ({ messageId: 999, date: 0 }),
        banSpammer: async () => ({ status: 'rejected' as const, reason: 'unknown_message' as const }),
        setMessageReaction: async () => {},
        sendTypingAction: async () => {},
        onDebounceStateChange: () => {},
        loadCompaction: () => null,
        loadLastProbeTime: () => 0,
        persistCompaction: () => {},
        setCompactCursor: () => [],
        getChatTitle: () => 'Test',
        runtimeConfig: { shell: ['/bin/bash', '-c'], writeFile: ['cat'], readFile: ['cat'], writeFileSizeLimit: 1024, readFileSizeLimit: 1024 },
        loadMessageAttachments: () => undefined,
        messageExists: () => true,
        downloadMessageMedia: async () => undefined,
        readOldMessages: () => '',
        resolveModel: () => ({ apiBaseUrl: 'mock', apiKey: 'k', model: 'mock', apiFormat: 'openai-chat' }),
        backgroundTask: {
          startTask: () => 0,
          killTask: () => ({ ok: true }),
          getActiveTasks: () => [],
          readTaskOutput: async () => ({ content: '', totalLines: 0, truncated: false }),
        },
        logger,
      },
    );

    driver.handleEvent('-100123', buildRC());

    await vi.waitFor(() => expect(mockCallLlm).toHaveBeenCalledTimes(2), { timeout: 1000, interval: 10 });

    const calls = mockCallLlm.mock.calls;
    const probeCall = calls.find(c => c[0]!.model === 'mock-probe');
    const primaryCall = calls.find(c => c[0]!.model === 'mock-primary');
    expect(probeCall).toBeDefined();
    expect(primaryCall).toBeDefined();

    const probeUserText = collectUserText(probeCall![1]);
    const primaryUserText = collectUserText(primaryCall![1]);

    // Probe sees the bot's outgoing message as an XML <message> with myself="true".
    expect(probeUserText).toContain('myself="true"');
    expect(probeUserText).toContain('hi alice');
    expect(probeUserText).toContain('hello bot');
    expect(probeUserText).toContain('how are you?');

    // Probe sees non-send-message tool calls as <tool-call> XML elements.
    expect(probeUserText).toContain('<tool-call name="bash"');
    expect(probeUserText).toContain('Mon Jan  1 00:00:02 UTC 2025');
    expect(probeUserText).not.toContain('<tool-call name="send_message"');

    // Primary does NOT see the bot's outgoing message as user-side XML.
    expect(primaryUserText).not.toContain('hi alice');
    expect(primaryUserText).toContain('hello bot');
    expect(primaryUserText).toContain('how are you?');
    expect(primaryUserText).not.toContain('Mon Jan  1 00:00:02 UTC 2025');

    // Primary DOES see the assistant's send_message tool call (real assistant entry).
    const primaryAssistantToolCalls = collectAssistantToolCallNames(primaryCall![1]);
    expect(primaryAssistantToolCalls).toContain('send_message');
    expect(primaryAssistantToolCalls).toContain('bash');

    // Primary's per-turn envelope carries the probe's reason and never sets forceToolChoice.
    expect(primaryUserText).toContain('Plausible: (a) react 👀');
    expect(primaryCall![0]!.forceToolChoice).toBeUndefined();

    // Probe sees no real assistant tool calls in its context.
    const probeAssistantToolCalls = collectAssistantToolCallNames(probeCall![1]);
    expect(probeAssistantToolCalls).toEqual([]);

    await driver.stop();
  });

  it('never forces primary tool_choice or fallback when primary finishes silently with plain text, and retains the turn in stateful history', async () => {
    mockCallLlm.mockReset();

    const store = createMemoryPrimarySessionStore();
    let primaryCallCount = 0;

    mockCallLlm.mockImplementation(async config => {
      if (config.model === 'mock-probe') {
        return {
          entries: [{
            kind: 'message', role: 'assistant', reasoning: undefined,
            parts: [{
              kind: 'toolCall', callId: 'p1', name: 'decide',
              args: JSON.stringify({ should_act: 'send_message', reason: 'addressed' }),
            }],
          }],
          usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 },
        };
      }
      primaryCallCount++;
      return {
        entries: [{
          kind: 'message', role: 'assistant', reasoning: undefined,
          parts: [{ kind: 'text', text: 'Decided not to chime in after all.' }],
        }],
        usage: { inputTokens: 20, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
      };
    });

    const persistedTRs: TurnResponseV2[] = [];
    const sendMessageCalls: unknown[] = [];

    const driver = createDriver(
      { chatIds: ['-100124'], resolveChatConfig: () => makeChatConfig() },
      {
        loadTurnResponses: async () => [...persistedTRs],
        persistTurnResponse: async (_, tr) => { persistedTRs.push(tr); },
        persistProbeResponse: async () => {},
        loadLastActivatedProbe: async () => null,
        sendMessage: async (_chatId, text) => { sendMessageCalls.push(text); return { messageId: 999, date: 0 }; },
        banSpammer: async () => ({ status: 'rejected' as const, reason: 'unknown_message' as const }),
        setMessageReaction: async () => {},
        sendTypingAction: async () => {},
        onDebounceStateChange: () => {},
        loadCompaction: () => null,
        loadLastProbeTime: () => 0,
        persistCompaction: () => {},
        setCompactCursor: () => [],
        getChatTitle: () => 'Test',
        runtimeConfig: { shell: ['/bin/bash', '-c'], writeFile: ['cat'], readFile: ['cat'], writeFileSizeLimit: 1024, readFileSizeLimit: 1024 },
        loadMessageAttachments: () => undefined,
        messageExists: () => true,
        downloadMessageMedia: async () => undefined,
        readOldMessages: () => '',
        resolveModel: () => ({ apiBaseUrl: 'mock', apiKey: 'k', model: 'mock', apiFormat: 'openai-chat' }),
        primarySessionStore: store,
        backgroundTask: {
          startTask: () => 0,
          killTask: () => ({ ok: true }),
          getActiveTasks: () => [],
          readTaskOutput: async () => ({ content: '', totalLines: 0, truncated: false }),
        },
        logger,
      },
    );

    driver.handleEvent('-100124', buildRC());

    await vi.waitFor(() => expect(persistedTRs).toHaveLength(1), { timeout: 1000, interval: 10 });
    await new Promise(resolve => setTimeout(resolve, 60));

    expect(primaryCallCount).toBe(1);
    expect(mockCallLlm).toHaveBeenCalledTimes(2);
    expect(mockCallLlm.mock.calls[1]![0]!.forceToolChoice).toBeUndefined();
    expect(mockCallLlm.mock.calls[1]![0]!.needsForcedOutput).toBeUndefined();
    expect(sendMessageCalls).toEqual([]);

    // The silent turn and its per-turn envelope remain stored in the primary session ledger.
    const session = store.loadSession('-100124');
    expect(session).not.toBeNull();
    expect(session!.needsSeed).toBe(false);
    const entries = await store.loadEntries('-100124', session!.generation);
    expect(entries.some(row =>
      row.entry.kind === 'message'
      && row.entry.role === 'assistant'
      && row.entry.parts.some(p => p.kind === 'text' && p.text.includes('Decided not to chime in')))).toBe(true);

    await driver.stop();
  });
});
