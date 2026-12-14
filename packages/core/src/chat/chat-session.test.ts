import type { AgentSession, AgentTurnDelta, ChatEvent, ChatPlatform } from '@cahciua/contracts';
import {
  createAgentSessionStore,
  createCompactionStore,
  createDatabase,
  createEventStore,
  createProbeStore,
  runMigrations,
} from '@cahciua/db';
import { getLlmProtocol } from '@cahciua/llm';
import type { LlmCallResult, LlmEndpoint } from '@cahciua/llm';
import { Format, initLogger, LogLevel, useLogger } from '@guiiai/logg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createChatSession } from './chat-session';
import { classifyTrigger, computeDebounceDelayMs } from './phase';
import { createLlmAgentSession } from '../agent';
import type { ResolvedChatConfig } from '../config/config';
import { renderOldMessagesXml } from '../context';
import { createPrimaryTools } from '../tools';
import type { CahciuaTool } from '../tools';

initLogger(LogLevel.Error, Format.Pretty);
const logger = useLogger('chat-session-test');
const mockCallLlm = vi.spyOn(getLlmProtocol('anthropic-messages'), 'call');

const makeEndpoint = (model = 'model'): LlmEndpoint => ({
  apiBaseUrl: 'https://llm.example',
  apiKey: 'key',
  model,
  apiFormat: 'anthropic-messages',
});

const makeChatConfig = (debounce = { initialDelayMs: 10, typingExtendMs: 10, maxDelayMs: 50 }): ResolvedChatConfig => ({
  primary: { kind: 'llm', model: makeEndpoint('primary-model') },
  probe: { model: makeEndpoint('probe-model') },
  compaction: { model: makeEndpoint('compact-model'), maxContextEstTokens: 50_000, workingWindowEstTokens: 10_000 },
  debounce,
  systemFiles: [],
  blockedUserIds: [],
  sendTypingAction: true,
  tools: { bash: { defaultWaitMs: 5000 }, banSpammer: false },
});

const makeFakePlatform = () => {
  const sent: Array<{ chatId: string; text: string }> = [];
  const pollingStates: boolean[] = [];
  let typingCalls = 0;
  const platform: ChatPlatform = {
    channelName: 'telegram',
    botUserId: 'bot-1',
    start: async () => {},
    stop: async () => {},
    sendMessage: async (chatId, text) => {
      sent.push({ chatId, text });
      return { messageId: String(100 + sent.length), date: Math.floor(Date.now() / 1000) };
    },
    setMessageReaction: async () => {},
    sendTypingAction: async () => { typingCalls++; },
    setTypingPolling: (_chatId, active) => { pollingStates.push(active); },
    downloadMessageMedia: async () => undefined,
    banSpammer: async () => ({
      status: 'completed',
      userId: 'u1',
      ban: { status: 'unresolved' },
      deletion: { deletedMessageIds: [], unavailableMessageIds: [], notDeletableMessageIds: [], failedMessageIds: [] },
    }),
  };
  return { platform, sent, pollingStates, get typingCalls() { return typingCalls; } };
};

const makeTools = (
  chatId: string,
  chatConfig: ResolvedChatConfig,
  platform: ChatPlatform,
  eventStore: ReturnType<typeof createEventStore>,
): CahciuaTool[] => createPrimaryTools({
  chatId,
  chatConfig,
  runtimeConfig: {
    shell: ['sh', '-c'],
    writeFile: ['sh', '-c', 'cat > "$1"', '--'],
    readFile: ['cat'],
    writeFileSizeLimit: 1024 * 1024,
    readFileSizeLimit: 1024 * 1024,
  },
  sendMessage: (text, replyToMessageId, attachments) => platform.sendMessage(chatId, text, replyToMessageId, attachments),
  banSpammer: messageId => platform.banSpammer(chatId, messageId),
  setMessageReaction: (messageId, emoji) => platform.setMessageReaction(chatId, messageId, emoji),
  loadMessageAttachments: messageId => eventStore.loadMessageAttachments(messageId),
  loadMessageLinkPreviews: messageId => eventStore.loadMessageLinkPreviews(messageId),
  messageExists: messageId => eventStore.messageExists(messageId),
  downloadMessageMedia: messageId => platform.downloadMessageMedia(chatId, messageId),
  downloadWebPagePhoto: messageId => platform.downloadWebPagePhoto?.(chatId, messageId) ?? Promise.resolve(undefined),
  downloadPreviewImage: async () => Buffer.alloc(0),
  readOldMessages: messageIds =>
    renderOldMessagesXml(eventStore.loadEventsByMessageIds(messageIds), {
      botUserId: platform.botUserId,
      lookupMessageSnapshot: eventStore.loadMessageSnapshot,
    }),
  backgroundTask: {
    runCommand: async () => ({
      status: 'completed',
      exitCode: 0,
      output: '',
      truncated: false,
      totalLines: 0,
      totalBytes: 0,
    }),
    listTasks: () => [],
    readTaskOutput: async () => ({ status: 'completed', content: '', totalLines: 0, truncated: false }),
    killTask: () => ({ ok: true }),
  },
  log: logger,
});

const usage = { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 };

const decideResult = (
  shouldAct: 'send_message' | 'any' | 'no_action',
  reason = 'ok',
): LlmCallResult => ({
  entries: [{
    role: 'assistant',
    content: [{ type: 'tool_use', id: 'p1', name: 'decide', input: { should_act: shouldAct, reason } }],
  }],
  text: '',
  toolCalls: [{ callId: 'p1', name: 'decide', args: JSON.stringify({ should_act: shouldAct, reason }) }],
  usage,
  forceApplied: true,
});

const makeMessageEvent = (
  chatId: string,
  messageId: string,
  text: string,
  ts: number,
  options?: { senderId?: string; isSelfSent?: boolean },
): ChatEvent => ({
  chatId,
  receivedAtMs: ts,
  timestampSec: Math.floor(ts / 1000),
  utcOffsetMin: 480,
  payload: {
    type: 'message',
    messageId,
    sender: { id: options?.senderId ?? 'u1', displayName: 'Alice', isBot: false },
    content: [{ type: 'text', text }],
    plainText: text,
    attachments: [],
    ...(options?.isSelfSent ? { isSelfSent: true } : {}),
  },
});

const waitUntil = async (predicate: () => boolean, timeoutMs = 2000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
};

beforeEach(() => { mockCallLlm.mockReset(); });
afterEach(() => { vi.useRealTimers(); });

describe('computeDebounceDelayMs', () => {
  it('enforces initial delay, typing extension, and maxDelayMs hard cap', () => {
    const debounce = { initialDelayMs: 100, typingExtendMs: 300, maxDelayMs: 250 };

    expect(computeDebounceDelayMs({
      kind: 'debouncing',
      windowStartMs: 1_000,
      triggerSenderId: 'u1',
      triggerLatestMs: 1_000,
    }, 1_000, debounce)).toBe(100);

    expect(computeDebounceDelayMs({
      kind: 'debouncing',
      windowStartMs: 1_000,
      triggerSenderId: 'u1',
      triggerLatestMs: 1_000,
      lastTypingMs: 1_050,
    }, 1_050, { initialDelayMs: 100, typingExtendMs: 300, maxDelayMs: 500 })).toBe(300);

    expect(computeDebounceDelayMs({
      kind: 'debouncing',
      windowStartMs: 1_000,
      triggerSenderId: 'u1',
      triggerLatestMs: 1_000,
      lastTypingMs: 1_050,
    }, 1_050, debounce)).toBe(200);

    expect(computeDebounceDelayMs({
      kind: 'debouncing',
      windowStartMs: 1_000,
      triggerSenderId: 'u1',
      triggerLatestMs: 1_000,
      lastTypingMs: 1_200,
    }, 1_300, debounce)).toBe(0);
  });
});

describe('classifyTrigger', () => {
  it('triggers on external live chat_profile events and ignores sync, bot, and blocked chat_profile events', () => {
    const blocked = new Set(['bad1']);
    const makeProfileEvent = (
      origin: 'live' | 'sync',
      actor?: { id: string; displayName: string; isBot: boolean },
    ): ChatEvent => ({
      chatId: '-1004',
      receivedAtMs: 10_000,
      timestampSec: 10,
      utcOffsetMin: 480,
      payload: {
        type: 'chat_profile',
        profile: { title: 'Updated Room' },
        ...(actor ? { actor } : {}),
        origin,
      },
    });

    expect(classifyTrigger(makeProfileEvent('sync'), 'bot-1', blocked)).toEqual({ triggers: false });
    expect(classifyTrigger(makeProfileEvent('live', { id: 'bot-1', displayName: 'Bot', isBot: true }), 'bot-1', blocked))
      .toEqual({ triggers: false });
    expect(classifyTrigger(makeProfileEvent('live', { id: 'bad1', displayName: 'Spam', isBot: false }), 'bot-1', blocked))
      .toEqual({ triggers: false });
    expect(classifyTrigger(makeProfileEvent('live', { id: 'u1', displayName: 'Alice', isBot: false }), 'bot-1', blocked))
      .toEqual({ triggers: true, senderId: 'u1' });
    expect(classifyTrigger(makeProfileEvent('live'), 'bot-1', blocked))
      .toEqual({ triggers: true });
  });
});

describe('ChatSession', () => {
  it('reschedules debounce on onTyping and same-sender bursts in memory with zero SQLite queries', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      vi.useFakeTimers();
      vi.setSystemTime(1_000);

      const chatId = '-1000';
      const fake = makeFakePlatform();
      const chatConfig = makeChatConfig({ initialDelayMs: 100, typingExtendMs: 300, maxDelayMs: 250 });
      const eventStore = createEventStore(db, chatId);
      const sessionStore = createAgentSessionStore(db, chatId);
      const probeStore = createProbeStore(db, chatId);
      const compactionStore = createCompactionStore(db, chatId);
      const loadEventsSpy = vi.spyOn(eventStore, 'loadEvents');

      const session = createChatSession({
        chatId,
        chatConfig,
        channelName: fake.platform.channelName,
        botUserId: fake.platform.botUserId,
        tools: makeTools(chatId, chatConfig, fake.platform, eventStore),
        agentSession: createLlmAgentSession({
          chatId,
          endpoint: makeEndpoint('primary-model'),
          maxContextEstTokens: 50_000,
          store: sessionStore,
          logger,
        }),
        eventStore,
        sessionStore,
        probeStore,
        compactionStore,
        getActiveBackgroundTasks: () => [],
        sendTypingAction: () => fake.platform.sendTypingAction(chatId),
        setTypingPolling: active => fake.platform.setTypingPolling(chatId, active),
        buildContextParams: cursorMs => ({
          ...(cursorMs != null && cursorMs > 0 ? { compactCursorMs: cursorMs } : {}),
          botUserId: fake.platform.botUserId,
          lookupMessageSnapshot: eventStore.loadMessageSnapshot,
        }),
        logger,
      });

      // Unarmed before start(): onEvent/onTyping do not touch DB or schedule timers.
      const ev1 = makeMessageEvent(chatId, '1', 'first', 1_000);
      const p1 = eventStore.persistEvent(ev1);
      session.onEvent(p1.id, ev1);
      session.onTyping();
      await vi.advanceTimersByTimeAsync(500);
      expect(mockCallLlm).not.toHaveBeenCalled();
      expect(loadEventsSpy).not.toHaveBeenCalled();
      expect(fake.pollingStates).toEqual([]);

      // start() reconciles from DB once and enters debouncing.
      vi.setSystemTime(1_000);
      session.start();
      expect(loadEventsSpy).toHaveBeenCalledTimes(1);
      expect(fake.pollingStates).toEqual([true]);

      loadEventsSpy.mockClear();
      vi.setSystemTime(1_050);
      session.onTyping();
      expect(loadEventsSpy).not.toHaveBeenCalled();
      expect(fake.pollingStates).toEqual([true]);

      // Same-sender burst also extends in memory without scanning SQLite.
      const ev2 = makeMessageEvent(chatId, '2', 'second', 1_060);
      const p2 = eventStore.persistEvent(ev2);
      session.onEvent(p2.id, ev2);
      expect(loadEventsSpy).not.toHaveBeenCalled();

      mockCallLlm.mockResolvedValueOnce(decideResult('no_action', 'chatter'));
      await vi.advanceTimersByTimeAsync(199);
      expect(mockCallLlm).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(mockCallLlm).toHaveBeenCalledTimes(1);
      expect(fake.pollingStates).toEqual([true, false]);

      await session.dispose();
    } finally {
      db.$client.close();
    }
  });

  it('freezes Probe-seen messages via probe_logs.fedUpToEventId and wakes Primary on send_message', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const chatId = '-1001';
      const fake = makeFakePlatform();
      const chatConfig = makeChatConfig();
      const eventStore = createEventStore(db, chatId);
      const sessionStore = createAgentSessionStore(db, chatId);
      const probeStore = createProbeStore(db, chatId);
      const compactionStore = createCompactionStore(db, chatId);

      const session = createChatSession({
        chatId,
        chatConfig,
        channelName: fake.platform.channelName,
        botUserId: fake.platform.botUserId,
        tools: makeTools(chatId, chatConfig, fake.platform, eventStore),
        agentSession: createLlmAgentSession({
          chatId,
          endpoint: makeEndpoint('primary-model'),
          maxContextEstTokens: 50_000,
          store: sessionStore,
          logger,
        }),
        eventStore,
        sessionStore,
        probeStore,
        compactionStore,
        getActiveBackgroundTasks: () => [],
        sendTypingAction: () => fake.platform.sendTypingAction(chatId),
        setTypingPolling: active => fake.platform.setTypingPolling(chatId, active),
        buildContextParams: cursorMs => ({
          ...(cursorMs != null && cursorMs > 0 ? { compactCursorMs: cursorMs } : {}),
          botUserId: fake.platform.botUserId,
          lookupMessageSnapshot: eventStore.loadMessageSnapshot,
        }),
        logger,
      });
      session.start();

      const emitMsg = (messageId: string, text: string, ts: number) => {
        const ev = makeMessageEvent(chatId, messageId, text, ts);
        const persisted = eventStore.persistEvent(ev);
        session.onEvent(persisted.id, ev);
      };

      mockCallLlm.mockResolvedValueOnce(decideResult('no_action', 'chatter'));
      const t1 = Date.now();
      emitMsg('1', 'seen original', t1);
      await waitUntil(() => mockCallLlm.mock.calls.length === 1);
      expect(fake.sent).toHaveLength(0);

      const t2 = Date.now() + 50;
      eventStore.persistEvent({
        chatId,
        receivedAtMs: t2,
        timestampSec: Math.floor(t2 / 1000),
        utcOffsetMin: 480,
        payload: {
          type: 'edit',
          messageId: '1',
          sender: { id: 'u1', displayName: 'Alice', isBot: false },
          content: [{ type: 'text', text: 'seen edited' }],
          plainText: 'seen edited',
          attachments: [],
        },
      });

      mockCallLlm
        .mockResolvedValueOnce(decideResult('send_message', 'direct question'))
        .mockResolvedValueOnce({
          entries: [{
            role: 'assistant',
            content: [{ type: 'tool_use', id: 's1', name: 'send_message', input: { text: 'hello!' } }],
          }],
          text: '',
          toolCalls: [{ callId: 's1', name: 'send_message', args: JSON.stringify({ text: 'hello!' }) }],
          usage,
          forceApplied: false,
        });

      emitMsg('2', 'hey bot?', t2 + 5);

      await waitUntil(() => fake.sent.length === 1);
      expect(fake.sent[0]).toEqual({ chatId, text: 'hello!' });
      expect(fake.typingCalls).toBeGreaterThanOrEqual(1);

      const probe2First = mockCallLlm.mock.calls[1]![0].entries[0]!;
      const probe2Blocks = Array.isArray(probe2First.content) ? probe2First.content : [];
      const probe2Text = probe2Blocks
        .map(block => (typeof block === 'object' && block !== null && 'text' in block && typeof block.text === 'string' ? block.text : ''))
        .join('\n');
      expect(probe2Text).toContain('seen original');
      expect(probe2Text).toContain('<message-edited id="1"');
      expect(probe2Text).toContain('hey bot?');

      await session.dispose();
    } finally {
      db.$client.close();
    }
  });

  it('skips Probe on interrupted continuation and steers active sessions only during running_primary', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const chatId = '-1002';
      const fake = makeFakePlatform();
      const chatConfig = makeChatConfig();
      const eventStore = createEventStore(db, chatId);
      const sessionStore = createAgentSessionStore(db, chatId);
      const probeStore = createProbeStore(db, chatId);
      const compactionStore = createCompactionStore(db, chatId);
      const now = Date.now();

      eventStore.persistEvent(makeMessageEvent(chatId, '1', 'go', now - 100));
      probeStore.persistLog({
        requestedAtMs: now - 80,
        fedUpToEventId: 1,
        decision: 'any',
        reason: 'silent tool',
        modelName: 'probe-model',
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        createdAt: now - 80,
      });
      const interruptedRow = sessionStore.create({
        adapterKind: 'acp:agy:agy',
        modelName: 'claude',
        systemHash: '',
        providerSessionId: 'p1',
        cursorMs: 0,
        seedSummary: null,
        lastFedEventId: 1,
        lastInputTokens: 20,
        interrupted: true,
        needsSeed: false,
      });

      let envelope = '';
      let releaseTurn!: () => void;
      const turnGate = new Promise<void>(r => { releaseTurn = r; });
      const steered: AgentTurnDelta[] = [];
      let lastFedEventId = 1;
      let activeGetDelta: (() => AgentTurnDelta) | null = null;
      const notifySpy = vi.fn(() => {
        if (!activeGetDelta) return;
        const delta = activeGetDelta();
        if (delta.hasExternalContent) {
          steered.push(delta);
          lastFedEventId = delta.lastFedEventId;
        }
      });

      const mockAgent: AgentSession<CahciuaTool> = {
        adapterKind: 'acp:agy:agy',
        modelDisplayName: 'claude',
        getLastFedEventId: () => lastFedEventId,
        runTurn: async req => {
          envelope = req.envelopeText;
          activeGetDelta = req.getDelta;
          await turnGate;
          activeGetDelta = null;
          sessionStore.update(interruptedRow.id, { interrupted: false, lastFedEventId });
          req.hooks.onProcessedEventId(lastFedEventId);
        },
        notifyNewEvents: notifySpy,
        reset: async next => sessionStore.create({
          adapterKind: 'acp:agy:agy',
          modelName: 'claude',
          systemHash: '',
          providerSessionId: null,
          cursorMs: next.cursorMs,
          seedSummary: next.summary ?? null,
          lastFedEventId: 0,
          lastInputTokens: 0,
          interrupted: false,
          needsSeed: true,
        }),
        dispose: async () => {},
      };

      const session = createChatSession({
        chatId,
        chatConfig,
        channelName: fake.platform.channelName,
        botUserId: fake.platform.botUserId,
        tools: makeTools(chatId, chatConfig, fake.platform, eventStore),
        agentSession: mockAgent,
        eventStore,
        sessionStore,
        probeStore,
        compactionStore,
        getActiveBackgroundTasks: () => [],
        sendTypingAction: () => fake.platform.sendTypingAction(chatId),
        setTypingPolling: active => fake.platform.setTypingPolling(chatId, active),
        buildContextParams: cursorMs => ({
          ...(cursorMs != null && cursorMs > 0 ? { compactCursorMs: cursorMs } : {}),
          botUserId: fake.platform.botUserId,
          lookupMessageSnapshot: eventStore.loadMessageSnapshot,
        }),
        logger,
      });
      session.start();

      await waitUntil(() => envelope.length > 0);
      expect(mockCallLlm).not.toHaveBeenCalled();
      expect(envelope).toContain('reply_optional');
      expect(envelope).not.toContain('reply_required');

      const ev2 = makeMessageEvent(chatId, '2', 'steer me', now + 50);
      const p2 = eventStore.persistEvent(ev2);
      session.onEvent(p2.id, ev2);

      await waitUntil(() => steered.length === 1);
      expect(notifySpy).toHaveBeenCalledTimes(1);
      expect(steered[0]!.pieces.map(p => p.type === 'text' ? p.text : '').join('\n')).toContain('steer me');

      releaseTurn();
      await waitUntil(() => !(sessionStore.loadActive()?.interrupted ?? false));

      // Verify notifyNewEvents is NOT called while in the probing phase.
      notifySpy.mockClear();
      let releaseProbe!: () => void;
      const probeGate = new Promise<void>(r => { releaseProbe = r; });
      mockCallLlm
        .mockImplementationOnce(async () => {
          await probeGate;
          return decideResult('no_action', 'wait');
        })
        .mockResolvedValueOnce(decideResult('no_action', 'done'));

      const ev3 = makeMessageEvent(chatId, '3', 'triggers probe', Date.now() + 100);
      const p3 = eventStore.persistEvent(ev3);
      session.onEvent(p3.id, ev3);
      await waitUntil(() => mockCallLlm.mock.calls.length === 1);

      const ev4 = makeMessageEvent(chatId, '4', 'arrives during probe', Date.now() + 120);
      const p4 = eventStore.persistEvent(ev4);
      session.onEvent(p4.id, ev4);
      expect(notifySpy).not.toHaveBeenCalled();

      releaseProbe();
      await waitUntil(() => mockCallLlm.mock.calls.length === 2);
      expect(notifySpy).not.toHaveBeenCalled();

      await session.dispose();
    } finally {
      db.$client.close();
    }
  });

  it('holds failed phase until a newer external event arrives', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      vi.useFakeTimers();
      vi.setSystemTime(10_000);

      const chatId = '-1003';
      const fake = makeFakePlatform();
      const chatConfig = makeChatConfig({ initialDelayMs: 50, typingExtendMs: 50, maxDelayMs: 100 });
      const eventStore = createEventStore(db, chatId);
      const sessionStore = createAgentSessionStore(db, chatId);
      const probeStore = createProbeStore(db, chatId);
      const compactionStore = createCompactionStore(db, chatId);

      const session = createChatSession({
        chatId,
        chatConfig,
        channelName: fake.platform.channelName,
        botUserId: fake.platform.botUserId,
        tools: makeTools(chatId, chatConfig, fake.platform, eventStore),
        agentSession: createLlmAgentSession({
          chatId,
          endpoint: makeEndpoint('primary-model'),
          maxContextEstTokens: 50_000,
          store: sessionStore,
          logger,
        }),
        eventStore,
        sessionStore,
        probeStore,
        compactionStore,
        getActiveBackgroundTasks: () => [],
        sendTypingAction: () => fake.platform.sendTypingAction(chatId),
        setTypingPolling: active => fake.platform.setTypingPolling(chatId, active),
        buildContextParams: cursorMs => ({
          ...(cursorMs != null && cursorMs > 0 ? { compactCursorMs: cursorMs } : {}),
          botUserId: fake.platform.botUserId,
          lookupMessageSnapshot: eventStore.loadMessageSnapshot,
        }),
        logger,
      });
      session.start();

      mockCallLlm
        .mockRejectedValueOnce(new Error('upstream 503'))
        .mockResolvedValueOnce(decideResult('no_action', 'recovered'));

      const ev1 = makeMessageEvent(chatId, '1', 'trigger failure', 10_000);
      const p1 = eventStore.persistEvent(ev1);
      session.onEvent(p1.id, ev1);

      await vi.advanceTimersByTimeAsync(50);
      expect(mockCallLlm).toHaveBeenCalledTimes(1);

      // Typing and non-triggering events do not unlock failed phase.
      session.onTyping();
      const selfEv = makeMessageEvent(chatId, '2', 'echo', Date.now(), { senderId: 'bot-1', isSelfSent: true });
      const pSelf = eventStore.persistEvent(selfEv);
      session.onEvent(pSelf.id, selfEv);
      await vi.advanceTimersByTimeAsync(200);
      expect(mockCallLlm).toHaveBeenCalledTimes(1);

      // A newer external event unlocks failed phase and triggers a fresh debounce.
      const ev3 = makeMessageEvent(chatId, '3', 'try again', Date.now());
      const p3 = eventStore.persistEvent(ev3);
      session.onEvent(p3.id, ev3);
      await vi.advanceTimersByTimeAsync(50);
      expect(mockCallLlm).toHaveBeenCalledTimes(2);

      await session.dispose();
    } finally {
      db.$client.close();
    }
  });
});
