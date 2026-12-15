import { createAgyProvider, createLoopbackMcpServer } from '@cahciua/acp';
import type { AcpClient, AcpContentBlock, AcpEndpoint } from '@cahciua/acp';
import type { AgentSession, AgentTurnDelta, ChatEvent, ChatPlatform } from '@cahciua/contracts';
import {
  createAgentSessionStore,
  createChatSettingsStore,
  createCompactionStore,
  createDatabase,
  createEventStore,
  createProbeStore,
  createSubagentStore,
  createToolOutputStore,
  runMigrations,
} from '@cahciua/db';
import { getLlmProtocol, LlmHttpError } from '@cahciua/llm';
import type { LlmCallResult, LlmEndpoint } from '@cahciua/llm';
import { Format, initLogger, LogLevel, useLogger } from '@guiiai/logg';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createChatSession } from './chat-session';
import { isAuthorizedOperator, parseOperatorCommand } from './commands';
import { classifyEventWakeup, computeDebounceDelayMs } from './phase';
import { createSubagentManager } from '../agent';
import { createAcpAgentSession } from '../agent/acp-session';
import { createLlmAgentSession } from '../agent/llm-session';
import type { ResolvedChatConfig } from '../config/config';
import { renderOldMessagesXml } from '../context';
import { createInternalTools, createPrimaryTools } from '../tools';
import type { CahciuaTool, InternalToolsDependencies } from '../tools';

initLogger(LogLevel.Error, Format.Pretty);
const logger = useLogger('chat-session-test');
const mockCallLlm = vi.spyOn(getLlmProtocol('anthropic-messages'), 'call');

const makeEndpoint = (model = 'model'): LlmEndpoint => ({
  apiBaseUrl: 'https://llm.example',
  apiKey: 'key',
  model,
  apiFormat: 'anthropic-messages',
});

const makeChatConfig = (
  debounce = { initialDelayMs: 10, typingExtendMs: 10, maxDelayMs: 50 },
  blockedUserIds: string[] = [],
): ResolvedChatConfig => ({
  primary: { kind: 'llm', modelKey: 'primary', model: makeEndpoint('primary-model') },
  probe: { model: makeEndpoint('probe-model') },
  compaction: { maxContextEstTokens: 50_000, workingWindowEstTokens: 10_000 },
  debounce,
  systemFiles: [],
  blockedUserIds,
  sendTypingAction: true,
  tools: { bash: { defaultWaitMs: 5000 }, banSpammer: false },
});

const makeOperatorDeps = (db: ReturnType<typeof createDatabase>, chatId: string) => ({
  chatSettingsStore: createChatSettingsStore(db, chatId),
  getBotUsername: () => undefined,
  sendOperatorReply: async () => {},
});

const stubCompact: AgentSession<CahciuaTool>['compact'] = async () => ({
  summary: '',
  usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  usedFallback: false,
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
    sendSticker: async (chatId, sticker, _replyToMessageId, caption) => {
      sent.push({
        chatId,
        text: caption ? `[${sticker.attachment.type}:${sticker.sourceMessageId}] ${caption}` : `[${sticker.attachment.type}:${sticker.sourceMessageId}]`,
      });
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
  toolsConfig: chatConfig.tools,
  runtimeConfig: {
    shell: ['sh', '-c'],
    writeFile: ['sh', '-c', 'cat > "$1"', '--'],
    readFile: ['cat'],
    writeFileSizeLimit: 1024 * 1024,
    readFileSizeLimit: 1024 * 1024,
  },
  sendMessage: (text, replyToMessageId, attachments) => platform.sendMessage(chatId, text, replyToMessageId, attachments),
  sendSticker: (sticker, replyToMessageId, caption) => platform.sendSticker(chatId, sticker, replyToMessageId, caption),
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
  toolOutputStore: {
    save: (_toolName, content) => ({
      id: 1,
      byteLength: Buffer.byteLength(content, 'utf8'),
      totalLines: content.length === 0 ? 0 : content.split('\n').length,
    }),
    readSlice: () => null,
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

const sendMsgResult = (id: string, text: string): LlmCallResult => ({
  entries: [{ role: 'assistant', content: [{ type: 'tool_use', id, name: 'send_message', input: { text } }] }],
  text: '',
  toolCalls: [{ callId: id, name: 'send_message', args: JSON.stringify({ text }) }],
  usage,
  forceApplied: false,
});

const makeMessageEvent = (
  chatId: string,
  messageId: string,
  text: string,
  ts: number,
  options?: { senderId?: string; isSelfSent?: boolean; role?: 'creator' | 'admin' },
): ChatEvent => ({
  chatId,
  receivedAtMs: ts,
  timestampSec: Math.floor(ts / 1000),
  utcOffsetMin: 480,
  payload: {
    type: 'message',
    messageId,
    sender: {
      id: options?.senderId ?? 'u1',
      displayName: 'Alice',
      isBot: false,
      ...(options?.role ? { role: options.role } : {}),
    },
    content: [{ type: 'text', text }],
    plainText: text,
    attachments: [],
    ...(options?.isSelfSent ? { isSelfSent: true } : {}),
  },
});

const makePhotoEvent = (
  chatId: string,
  messageId: string,
  caption: string,
  thumbnail: string | Buffer,
  ts: number,
): ChatEvent => ({
  chatId,
  receivedAtMs: ts,
  timestampSec: Math.floor(ts / 1000),
  utcOffsetMin: 480,
  payload: {
    type: 'message',
    messageId,
    sender: { id: 'u1', displayName: 'Alice', isBot: false },
    content: [{ type: 'text', text: caption }],
    plainText: caption,
    attachments: [{
      type: 'photo',
      thumbnailWebp: (Buffer.isBuffer(thumbnail) ? thumbnail : Buffer.from(thumbnail)).toString('base64'),
    }],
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

describe('classifyEventWakeup', () => {
  it('routes every event payload cleanly into direct_primary, probe, or passive tiers', () => {
    const policy = { botUserId: 'bot-1', blockedUserIds: new Set(['bad1']) };
    const base = { chatId: '-1004', receivedAtMs: 10_000, timestampSec: 10, utcOffsetMin: 480 };
    const alice = { id: 'u1', displayName: 'Alice', isBot: false };
    const bot = { id: 'bot-1', displayName: 'Bot', isBot: true };

    expect(classifyEventWakeup({
      ...base,
      payload: { type: 'agent_message', fromAgentId: 'sa-1', messageType: 'result', content: 'done', final: true },
    }, policy)).toBe('direct_primary');
    expect(classifyEventWakeup({
      ...base,
      payload: { type: 'task_completed', taskId: 1, taskType: 'shell_execute', finalSummary: 'ok', hasFullOutput: false },
    }, policy)).toBe('direct_primary');

    expect(classifyEventWakeup(makeMessageEvent('-1004', '1', 'hi', 10_000), policy)).toBe('probe');
    expect(classifyEventWakeup({
      ...base,
      payload: { type: 'edit', messageId: '1', sender: alice, content: [{ type: 'text', text: 'ed' }], plainText: 'ed', attachments: [] },
    }, policy)).toBe('probe');
    expect(classifyEventWakeup({
      ...base,
      payload: { type: 'chat_profile', profile: { title: 'Updated Room' }, actor: alice, origin: 'live' },
    }, policy)).toBe('probe');

    expect(classifyEventWakeup({
      ...base,
      payload: { type: 'reaction', messageId: '1', added: [{ reaction: { kind: 'emoji', emoji: '👍' }, actor: alice }], removed: [] },
    }, policy)).toBe('passive');
    expect(classifyEventWakeup({
      ...base,
      payload: { type: 'message_enrich', messageId: '1', linkPreviews: [] },
    }, policy)).toBe('passive');
    expect(classifyEventWakeup({
      ...base,
      payload: { type: 'delete', messageIds: ['1'] },
    }, policy)).toBe('passive');
    expect(classifyEventWakeup({
      ...base,
      payload: { type: 'service', actor: alice, action: { action: 'member_left', member: alice } },
    }, policy)).toBe('passive');
    expect(classifyEventWakeup({
      ...base,
      payload: { type: 'tool_call', callId: 'c1', name: 'bash', args: '{}' },
    }, policy)).toBe('passive');
    expect(classifyEventWakeup({
      ...base,
      payload: { type: 'chat_profile', profile: { title: 'Sync' }, origin: 'sync' },
    }, policy)).toBe('passive');
    expect(classifyEventWakeup({
      ...base,
      payload: { type: 'chat_profile', profile: { title: 'Bot' }, actor: bot, origin: 'live' },
    }, policy)).toBe('passive');
    expect(classifyEventWakeup(makeMessageEvent('-1004', '2', 'self', 10_000, { isSelfSent: true }), policy)).toBe('passive');
    expect(classifyEventWakeup(makeMessageEvent('-1004', '3', 'bad', 10_000, { senderId: 'bad1' }), policy)).toBe('passive');
    expect(classifyEventWakeup({
      ...base,
      payload: { type: 'edit', messageId: '2', sender: bot, content: [], plainText: '', attachments: [] },
    }, policy)).toBe('passive');
  });
});

describe('parseOperatorCommand and isAuthorizedOperator', () => {
  it('matches bare and @botUsername slash commands case-insensitively and gates on creator/admin roles', () => {
    expect(parseOperatorCommand('/compact')).toBe('compact');
    expect(parseOperatorCommand('  /OFFLINE@Cahciua_Bot  ', 'cahciua_bot')).toBe('offline');
    expect(parseOperatorCommand('/Online@cahciua_bot', 'Cahciua_Bot')).toBe('online');
    expect(parseOperatorCommand('/offline@other_bot', 'cahciua_bot')).toBeNull();
    expect(parseOperatorCommand('/offline@cahciua_bot', undefined)).toBeNull();
    expect(parseOperatorCommand('/compact extra')).toBeNull();
    expect(parseOperatorCommand('/unknown')).toBeNull();

    expect(isAuthorizedOperator({ id: '1', displayName: 'A', isBot: false, role: 'creator' })).toBe(true);
    expect(isAuthorizedOperator({ id: '2', displayName: 'B', isBot: false, role: 'admin' })).toBe(true);
    expect(isAuthorizedOperator({ id: '3', displayName: 'C', isBot: false })).toBe(false);
    expect(isAuthorizedOperator(undefined)).toBe(false);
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
      const chatConfig = makeChatConfig({ initialDelayMs: 100, typingExtendMs: 300, maxDelayMs: 250 }, ['bad1']);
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
        ...makeOperatorDeps(db, chatId),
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
      session.onTyping('u1', false);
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
      session.onTyping('u1', false);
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

      // Typing from bots, blocked users, or other senders must not extend a fresh debounce window.
      vi.setSystemTime(2_000);
      const ev3 = makeMessageEvent(chatId, '3', 'third', 2_000);
      const p3 = eventStore.persistEvent(ev3);
      session.onEvent(p3.id, ev3);
      await vi.advanceTimersByTimeAsync(50);
      session.onTyping('bot-1', false);
      session.onTyping('bad1', false);
      session.onTyping('u2', false);
      session.onTyping('u1', true);
      mockCallLlm.mockResolvedValueOnce(decideResult('no_action', 'ignored typing'));
      await vi.advanceTimersByTimeAsync(50);
      expect(mockCallLlm).toHaveBeenCalledTimes(2);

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
        ...makeOperatorDeps(db, chatId),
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
      let activeGetDelta: (() => Promise<AgentTurnDelta>) | null = null;
      const notifySpy = vi.fn(() => {
        if (!activeGetDelta) return;
        void activeGetDelta().then(delta => {
          if (delta.hasExternalContent) {
            steered.push(delta);
            lastFedEventId = delta.lastFedEventId;
          }
        });
      });

      const mockAgent: AgentSession<CahciuaTool> = {
        adapterKind: 'acp:agy:agy',
        modelDisplayName: 'claude',
        hasActiveSession: () => true,
        getLastFedEventId: () => lastFedEventId,
        getActiveImageCount: () => 0,
        runTurn: async req => {
          envelope = req.envelopeText;
          activeGetDelta = req.getDelta;
          await turnGate;
          activeGetDelta = null;
          sessionStore.update(interruptedRow.id, { interrupted: false, lastFedEventId });
          req.hooks.onProcessedEventId(lastFedEventId);
        },
        compact: stubCompact,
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
        ...makeOperatorDeps(db, chatId),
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
        ...makeOperatorDeps(db, chatId),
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
      session.onTyping('u1', false);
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

  it('applies independent maxImagesAllowed budgets to Probe and Primary without Probe cache robbing Primary of native thumbnails', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const chatId = '-1009';
      const fake = makeFakePlatform();
      const chatConfig: ResolvedChatConfig = {
        ...makeChatConfig(),
        primary: { kind: 'llm', modelKey: 'primary', model: { ...makeEndpoint('primary-model'), maxImagesAllowed: 10 } },
        probe: { model: { ...makeEndpoint('probe-model'), maxImagesAllowed: 1 } },
      };
      const eventStore = createEventStore(db, chatId);
      const sessionStore = createAgentSessionStore(db, chatId);
      const probeStore = createProbeStore(db, chatId);
      const compactionStore = createCompactionStore(db, chatId);
      const describeImage = vi.fn(async ({ buffer }: { buffer: Buffer }) => `desc:${buffer.toString('utf8')}`);

      const session = createChatSession({
        chatId,
        chatConfig,
        channelName: fake.platform.channelName,
        botUserId: fake.platform.botUserId,
        tools: makeTools(chatId, chatConfig, fake.platform, eventStore),
        agentSession: createLlmAgentSession({
          chatId,
          endpoint: chatConfig.primary.kind === 'llm' ? chatConfig.primary.model : makeEndpoint('primary-model'),
          maxContextEstTokens: 50_000,
          store: sessionStore,
          describeImage,
          logger,
        }),
        eventStore,
        sessionStore,
        probeStore,
        compactionStore,
        ...makeOperatorDeps(db, chatId),
        getActiveBackgroundTasks: () => [],
        sendTypingAction: () => fake.platform.sendTypingAction(chatId),
        setTypingPolling: active => fake.platform.setTypingPolling(chatId, active),
        buildContextParams: cursorMs => ({
          ...(cursorMs != null && cursorMs > 0 ? { compactCursorMs: cursorMs } : {}),
          botUserId: fake.platform.botUserId,
          lookupMessageSnapshot: eventStore.loadMessageSnapshot,
        }),
        describeImage,
        logger,
      });

      const now = Date.now();
      for (let i = 1; i <= 3; i++)
        eventStore.persistEvent(makePhotoEvent(chatId, String(i), `photo ${i}`, `thumb-${i}`, now + i * 10));

      mockCallLlm
        .mockResolvedValueOnce(decideResult('send_message', 'photos'))
        .mockResolvedValueOnce(sendMsgResult('s1', 'saw all 3!'));

      session.start();
      await waitUntil(() => fake.sent.length === 1);

      const protocol = getLlmProtocol('anthropic-messages');
      const probeEntries = mockCallLlm.mock.calls[0]![0].entries;
      const primaryEntries = mockCallLlm.mock.calls[1]![0].entries;

      expect(protocol.countEntryImages(probeEntries)).toBe(1);
      expect(JSON.stringify(probeEntries)).toContain('desc:thumb-1');
      expect(JSON.stringify(probeEntries)).toContain('desc:thumb-2');

      expect(protocol.countEntryImages(primaryEntries)).toBe(3);

      await session.dispose();
    } finally {
      db.$client.close();
    }
  });

  it('keeps warm LLM turns append-only within budget and re-seeds with headroom + captions on overflow (including prior read_image slots)', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const chatId = '-1010';
      const fake = makeFakePlatform();
      const realWebp = await sharp({
        create: { width: 2, height: 2, channels: 4, background: { r: 20, g: 120, b: 220, alpha: 1 } },
      }).webp().toBuffer();
      fake.platform.downloadMessageMedia = async () => realWebp;

      const chatConfig: ResolvedChatConfig = {
        ...makeChatConfig(),
        primary: { kind: 'llm', modelKey: 'primary', model: { ...makeEndpoint('primary-model'), maxImagesAllowed: 4 } },
        probe: { model: makeEndpoint('probe-model') },
      };
      const eventStore = createEventStore(db, chatId);
      const sessionStore = createAgentSessionStore(db, chatId);
      const probeStore = createProbeStore(db, chatId);
      const compactionStore = createCompactionStore(db, chatId);
      const describeImage = vi.fn(async ({ buffer, caption }: { buffer: Buffer; caption?: string }) =>
        `desc:${buffer.toString('utf8')}${caption ? `(${caption})` : ''}`);

      const agentSession = createLlmAgentSession({
        chatId,
        endpoint: chatConfig.primary.kind === 'llm' ? chatConfig.primary.model : makeEndpoint('primary-model'),
        maxContextEstTokens: 50_000,
        store: sessionStore,
        describeImage,
        logger,
      });

      const session = createChatSession({
        chatId,
        chatConfig,
        channelName: fake.platform.channelName,
        botUserId: fake.platform.botUserId,
        tools: makeTools(chatId, chatConfig, fake.platform, eventStore),
        agentSession,
        eventStore,
        sessionStore,
        probeStore,
        compactionStore,
        ...makeOperatorDeps(db, chatId),
        getActiveBackgroundTasks: () => [],
        sendTypingAction: () => fake.platform.sendTypingAction(chatId),
        setTypingPolling: active => fake.platform.setTypingPolling(chatId, active),
        buildContextParams: cursorMs => ({
          ...(cursorMs != null && cursorMs > 0 ? { compactCursorMs: cursorMs } : {}),
          botUserId: fake.platform.botUserId,
          lookupMessageSnapshot: eventStore.loadMessageSnapshot,
        }),
        describeImage,
        logger,
      });

      const emitPhoto = (messageId: string, caption: string, label: string, ts: number) => {
        const ev = makePhotoEvent(chatId, messageId, caption, label, ts);
        const persisted = eventStore.persistEvent(ev);
        session.onEvent(persisted.id, ev);
      };

      const protocol = getLlmProtocol('anthropic-messages');
      const baseTs = Date.now();

      mockCallLlm
        .mockResolvedValueOnce(decideResult('send_message', 'turn 1'))
        .mockResolvedValueOnce(sendMsgResult('s1', 'reply 1'));
      session.start();
      emitPhoto('1', 'sunset', 'p1', baseTs + 10);
      emitPhoto('2', 'mountain', 'p2', baseTs + 20);
      await waitUntil(() => fake.sent.length === 1);

      const s1Id = sessionStore.loadActive()!.id;
      const turn1Entries = structuredClone(mockCallLlm.mock.calls[1]![0].entries);
      expect(protocol.countEntryImages(turn1Entries)).toBe(2);
      expect(agentSession.getActiveImageCount()).toBe(2);

      mockCallLlm
        .mockResolvedValueOnce(decideResult('send_message', 'turn 2'))
        .mockResolvedValueOnce({
          entries: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'ri1', name: 'read_image', input: { file_id: '3:0' } }] }],
          text: '',
          toolCalls: [{ callId: 'ri1', name: 'read_image', args: JSON.stringify({ file_id: '3:0' }) }],
          usage,
          forceApplied: false,
        })
        .mockResolvedValueOnce(sendMsgResult('s2', 'reply 2'));
      emitPhoto('3', 'ocean', 'p3', baseTs + 100);
      await waitUntil(() => fake.sent.length === 2);

      expect(sessionStore.loadActive()!.id).toBe(s1Id);
      expect(agentSession.getActiveImageCount()).toBe(4);
      const turn2Step1Entries = mockCallLlm.mock.calls[3]![0].entries;
      expect(turn2Step1Entries.slice(0, turn1Entries.length)).toEqual(turn1Entries);
      expect(protocol.countEntryImages(mockCallLlm.mock.calls[4]![0].entries)).toBe(4);

      mockCallLlm
        .mockResolvedValueOnce(decideResult('send_message', 'turn 3'))
        .mockResolvedValueOnce(sendMsgResult('s3', 'reply 3'));
      emitPhoto('4', 'forest', 'p4', baseTs + 200);
      emitPhoto('5', 'desert', 'p5', baseTs + 210);
      await waitUntil(() => fake.sent.length === 3);

      const s2Id = sessionStore.loadActive()!.id;
      expect(s2Id).toBeGreaterThan(s1Id);
      expect(agentSession.getActiveImageCount()).toBe(2);

      const turn3Entries = structuredClone(mockCallLlm.mock.calls[6]![0].entries);
      expect(protocol.countEntryImages(turn3Entries)).toBe(2);
      const turn3Json = JSON.stringify(turn3Entries);
      expect(turn3Json).toContain('<image type=\\"photo\\" file-id=\\"1:0\\">desc:p1(sunset)</image>');
      expect(turn3Json).toContain('<image type=\\"photo\\" file-id=\\"2:0\\">desc:p2(mountain)</image>');
      expect(turn3Json).toContain('<image type=\\"photo\\" file-id=\\"3:0\\">desc:p3(ocean)</image>');
      expect(turn3Json).toContain('<attachment type=\\"photo\\" file-id=\\"4:0\\"/>');
      expect(turn3Json).toContain('<attachment type=\\"photo\\" file-id=\\"5:0\\"/>');
      expect(turn3Json).toContain('[Tool Call: read_image @ ');
      expect(turn3Json).toContain('[Image description:');

      await session.dispose();
    } finally {
      db.$client.close();
    }
  });

  it('downgrades ACP mid-turn steer photos inline as XML with captions and re-seeds on turn-boundary overflow', async () => {
    const db = createDatabase(':memory:', logger);
    const mcpServer = createLoopbackMcpServer({ logger });
    try {
      runMigrations(db, logger);
      const chatId = '-1011';
      const fake = makeFakePlatform();

      const makeWebp = (r: number) =>
        sharp({ create: { width: 1, height: 1, channels: 4, background: { r, g: 30, b: 60, alpha: 1 } } })
          .webp()
          .toBuffer();
      const img1 = await makeWebp(10);
      const img2 = await makeWebp(20);
      const img3 = await makeWebp(30);
      const img4 = await makeWebp(40);

      const labelByHex = new Map([
        [img1.toString('hex'), 'p1'],
        [img2.toString('hex'), 'p2'],
        [img3.toString('hex'), 'p3'],
        [img4.toString('hex'), 'p4'],
      ]);
      const describeImage = vi.fn(async ({ buffer, caption, detail }: { buffer: Buffer; caption?: string; detail?: 'low' | 'high' }) =>
        `${detail ?? 'low'}:${labelByHex.get(buffer.toString('hex')) ?? 'unknown'}${caption ? `(${caption})` : ''}`);

      const acpEndpoint: AcpEndpoint = {
        name: 'agy',
        provider: 'agy',
        model: 'claude-sonnet',
        command: 'agy',
        args: [],
        workspaceDir: '/tmp/unused',
        turnTimeoutSec: 30,
        processPerSession: false,
        maxImagesAllowed: 2,
      };
      const chatConfig: ResolvedChatConfig = {
        ...makeChatConfig(),
        primary: { kind: 'acp', acp: acpEndpoint },
        probe: { model: makeEndpoint('probe-model') },
      };

      const eventStore = createEventStore(db, chatId);
      const sessionStore = createAgentSessionStore(db, chatId);
      const probeStore = createProbeStore(db, chatId);
      const compactionStore = createCompactionStore(db, chatId);

      const createdSessions: string[] = [];
      const closedSessions: string[] = [];
      const promptsBySession: Array<{ sid: string; blocks: AcpContentBlock[] }> = [];
      const capturedSteers: AcpContentBlock[][] = [];
      let turn1Started!: () => void;
      const turn1StartedP = new Promise<void>(r => { turn1Started = r; });
      let releaseTurn1!: () => void;
      const turn1Gate = new Promise<void>(r => { releaseTurn1 = r; });

      const client: AcpClient = {
        provider: createAgyProvider(),
        endpoint: acpEndpoint,
        ensureWorkspace: async () => acpEndpoint.workspaceDir,
        ensureStarted: async () => { throw new Error('unused'); },
        createSession: async () => {
          const sid = `acp-${createdSessions.length + 1}`;
          createdSessions.push(sid);
          return sid;
        },
        resumeSession: async () => {},
        closeSession: async sid => { closedSessions.push(sid); },
        setConfigOption: async () => {},
        cancelSession: () => {},
        runTurn: async (sid, blocks) => {
          promptsBySession.push({ sid, blocks });
          if (promptsBySession.length === 1) {
            turn1Started();
            await turn1Gate;
          }
          return {
            stopReason: 'end_turn',
            text: '',
            thoughts: '',
            usage: { inputTokens: 40, outputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: 50 },
          };
        },
        steerTurn: (_sid, blocks) => {
          capturedSteers.push(blocks);
          return true;
        },
        touchTurnActivity: () => {},
        onProcessExit: () => () => {},
        dispose: async () => {},
      };

      const agentSession = createAcpAgentSession({
        chatId,
        client,
        mcpServer,
        store: sessionStore,
        describeImage,
        logger,
      });

      const session = createChatSession({
        chatId,
        chatConfig,
        channelName: fake.platform.channelName,
        botUserId: fake.platform.botUserId,
        tools: makeTools(chatId, chatConfig, fake.platform, eventStore),
        agentSession,
        eventStore,
        sessionStore,
        probeStore,
        compactionStore,
        ...makeOperatorDeps(db, chatId),
        getActiveBackgroundTasks: () => [],
        sendTypingAction: () => fake.platform.sendTypingAction(chatId),
        setTypingPolling: active => fake.platform.setTypingPolling(chatId, active),
        buildContextParams: cursorMs => ({
          ...(cursorMs != null && cursorMs > 0 ? { compactCursorMs: cursorMs } : {}),
          botUserId: fake.platform.botUserId,
          lookupMessageSnapshot: eventStore.loadMessageSnapshot,
        }),
        describeImage,
        logger,
      });

      const emitPhoto = (messageId: string, caption: string, buf: Buffer, ts: number) => {
        const ev = makePhotoEvent(chatId, messageId, caption, buf, ts);
        const persisted = eventStore.persistEvent(ev);
        session.onEvent(persisted.id, ev);
      };

      const baseTs = Date.now();
      mockCallLlm
        .mockResolvedValueOnce(decideResult('any', 'turn 1'))
        .mockResolvedValueOnce(decideResult('any', 'turn 2'));

      session.start();
      emitPhoto('1', 'cat', img1, baseTs + 10);
      await turn1StartedP;

      expect(createdSessions).toEqual(['acp-1']);
      expect(promptsBySession[0]!.blocks.filter(b => b.type === 'image')).toHaveLength(1);
      expect(agentSession.getActiveImageCount()).toBe(1);

      // Persist both photos before notifying so a single mid-turn steer exceeds the remaining image slot.
      const ev2 = makePhotoEvent(chatId, '2', 'dog', img2, baseTs + 50);
      const ev3 = makePhotoEvent(chatId, '3', 'bird', img3, baseTs + 60);
      eventStore.persistEvent(ev2);
      const p3 = eventStore.persistEvent(ev3);
      session.onEvent(p3.id, ev3);

      await waitUntil(() => capturedSteers.length === 1);
      const steerBlocks = capturedSteers[0]!;
      expect(steerBlocks.filter(b => b.type === 'image')).toHaveLength(1);
      const steerText = steerBlocks
        .filter((b): b is Extract<AcpContentBlock, { type: 'text' }> => b.type === 'text')
        .map(b => b.text)
        .join('\n');
      expect(steerText).toContain('<image type="photo" file-id="2:0">low:p2(dog)</image>');
      expect(steerText).toContain('<attachment type="photo" file-id="3:0"/>');
      expect(steerText).not.toContain('[Image description:');
      expect(agentSession.getActiveImageCount()).toBe(2);

      releaseTurn1();
      await waitUntil(() => sessionStore.loadActive()?.lastFedEventId === p3.id);

      emitPhoto('4', 'fox', img4, baseTs + 200);
      await waitUntil(() => promptsBySession.length === 2);

      expect(closedSessions).toEqual(['acp-1']);
      expect(createdSessions).toEqual(['acp-1', 'acp-2']);
      const reseedBlocks = promptsBySession[1]!.blocks;
      expect(reseedBlocks.map(b => b.type)).toEqual(['text', 'image', 'text']);
      const reseedText = reseedBlocks
        .filter((b): b is Extract<AcpContentBlock, { type: 'text' }> => b.type === 'text')
        .map(b => b.text)
        .join('\n');
      expect(reseedText).toContain('<image type="photo" file-id="1:0">low:p1(cat)</image>');
      expect(reseedText).toContain('<image type="photo" file-id="2:0">low:p2(dog)</image>');
      expect(reseedText).toContain('<image type="photo" file-id="3:0">low:p3(bird)</image>');
      expect(reseedText).toContain('<attachment type="photo" file-id="4:0"/>');
      expect(reseedText).not.toContain('[Image description:');
      expect(agentSession.getActiveImageCount()).toBe(1);

      await session.dispose();
    } finally {
      await mcpServer.close();
      db.$client.close();
    }
  });

  it('never resets or sends native images on seed or warm turns under maxImagesAllowed=0', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const chatId = '-1012';
      const fake = makeFakePlatform();
      const chatConfig: ResolvedChatConfig = {
        ...makeChatConfig(),
        primary: { kind: 'llm', modelKey: 'primary', model: { ...makeEndpoint('text-only'), maxImagesAllowed: 0 } },
        probe: { model: makeEndpoint('probe-model') },
      };
      const eventStore = createEventStore(db, chatId);
      const sessionStore = createAgentSessionStore(db, chatId);
      const probeStore = createProbeStore(db, chatId);
      const compactionStore = createCompactionStore(db, chatId);
      const describeImage = vi.fn(async ({ buffer, caption }: { buffer: Buffer; caption?: string }) =>
        `alt:${buffer.toString('utf8')}(${caption ?? ''})`);

      const agentSession = createLlmAgentSession({
        chatId,
        endpoint: chatConfig.primary.kind === 'llm' ? chatConfig.primary.model : makeEndpoint('text-only'),
        maxContextEstTokens: 50_000,
        store: sessionStore,
        describeImage,
        logger,
      });

      const session = createChatSession({
        chatId,
        chatConfig,
        channelName: fake.platform.channelName,
        botUserId: fake.platform.botUserId,
        tools: makeTools(chatId, chatConfig, fake.platform, eventStore),
        agentSession,
        eventStore,
        sessionStore,
        probeStore,
        compactionStore,
        ...makeOperatorDeps(db, chatId),
        getActiveBackgroundTasks: () => [],
        sendTypingAction: () => fake.platform.sendTypingAction(chatId),
        setTypingPolling: active => fake.platform.setTypingPolling(chatId, active),
        buildContextParams: cursorMs => ({
          ...(cursorMs != null && cursorMs > 0 ? { compactCursorMs: cursorMs } : {}),
          botUserId: fake.platform.botUserId,
          lookupMessageSnapshot: eventStore.loadMessageSnapshot,
        }),
        describeImage,
        logger,
      });

      const emitPhoto = (messageId: string, caption: string, label: string, ts: number) => {
        const ev = makePhotoEvent(chatId, messageId, caption, label, ts);
        const persisted = eventStore.persistEvent(ev);
        session.onEvent(persisted.id, ev);
      };

      const protocol = getLlmProtocol('anthropic-messages');
      const baseTs = Date.now();

      mockCallLlm
        .mockResolvedValueOnce(decideResult('send_message', 'turn 1'))
        .mockResolvedValueOnce(sendMsgResult('s1', 'ok 1'));
      session.start();
      emitPhoto('1', 'first', 'z1', baseTs + 10);
      await waitUntil(() => fake.sent.length === 1);

      const s1Id = sessionStore.loadActive()!.id;
      const turn1Entries = mockCallLlm.mock.calls[1]![0].entries;
      expect(protocol.countEntryImages(turn1Entries)).toBe(0);
      expect(JSON.stringify(turn1Entries)).toContain('<image type=\\"photo\\" file-id=\\"1:0\\">alt:z1(first)</image>');

      mockCallLlm
        .mockResolvedValueOnce(decideResult('send_message', 'turn 2'))
        .mockResolvedValueOnce(sendMsgResult('s2', 'ok 2'));
      emitPhoto('2', 'second', 'z2', baseTs + 100);
      await waitUntil(() => fake.sent.length === 2);

      expect(sessionStore.loadActive()!.id).toBe(s1Id);
      const turn2Entries = mockCallLlm.mock.calls[3]![0].entries;
      expect(protocol.countEntryImages(turn2Entries)).toBe(0);
      expect(JSON.stringify(turn2Entries)).toContain('<image type=\\"photo\\" file-id=\\"2:0\\">alt:z2(second)</image>');
      expect(agentSession.getActiveImageCount()).toBe(0);

      await session.dispose();
    } finally {
      db.$client.close();
    }
  });

  it('resets a persisted session with native images under maxImagesAllowed=0 and stays warm once active images are 0', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const chatId = '-1013';
      const fake = makeFakePlatform();
      const eventStore = createEventStore(db, chatId);
      const sessionStore = createAgentSessionStore(db, chatId);
      const probeStore = createProbeStore(db, chatId);
      const compactionStore = createCompactionStore(db, chatId);
      const describeImage = vi.fn(async ({ buffer, caption }: { buffer: Buffer; caption?: string }) =>
        `alt:${buffer.toString('utf8')}(${caption ?? ''})`);
      const protocol = getLlmProtocol('anthropic-messages');
      const baseTs = Date.now();

      const buildContextParams = (cursorMs?: number) => ({
        ...(cursorMs != null && cursorMs > 0 ? { compactCursorMs: cursorMs } : {}),
        botUserId: fake.platform.botUserId,
        lookupMessageSnapshot: eventStore.loadMessageSnapshot,
      });

      const visionEndpoint = makeEndpoint('vision-model');
      const visionConfig: ResolvedChatConfig = {
        ...makeChatConfig(),
        primary: { kind: 'llm', modelKey: 'vision', model: visionEndpoint },
        probe: { model: makeEndpoint('probe-model') },
      };
      const visionAgent = createLlmAgentSession({
        chatId,
        endpoint: visionEndpoint,
        maxContextEstTokens: 50_000,
        store: sessionStore,
        logger,
      });
      const visionSession = createChatSession({
        chatId,
        chatConfig: visionConfig,
        channelName: fake.platform.channelName,
        botUserId: fake.platform.botUserId,
        tools: makeTools(chatId, visionConfig, fake.platform, eventStore),
        agentSession: visionAgent,
        eventStore,
        sessionStore,
        probeStore,
        compactionStore,
        ...makeOperatorDeps(db, chatId),
        getActiveBackgroundTasks: () => [],
        sendTypingAction: () => fake.platform.sendTypingAction(chatId),
        setTypingPolling: active => fake.platform.setTypingPolling(chatId, active),
        buildContextParams,
        logger,
      });

      mockCallLlm
        .mockResolvedValueOnce(decideResult('send_message', 'turn 1'))
        .mockResolvedValueOnce(sendMsgResult('s1', 'vision reply'));
      visionSession.start();
      const ev1 = makePhotoEvent(chatId, '1', 'first', 'p1', baseTs + 10);
      const p1 = eventStore.persistEvent(ev1);
      visionSession.onEvent(p1.id, ev1);
      await waitUntil(() => fake.sent.length === 1 && sessionStore.loadActive()?.lastFedEventId === p1.id);

      const s1Id = sessionStore.loadActive()!.id;
      expect(visionAgent.getActiveImageCount()).toBe(1);
      await visionSession.dispose();

      const textOnlyEndpoint: LlmEndpoint = { ...makeEndpoint('text-only'), maxImagesAllowed: 0 };
      const textOnlyConfig: ResolvedChatConfig = {
        ...makeChatConfig(),
        primary: { kind: 'llm', modelKey: 'text-only', model: textOnlyEndpoint },
        probe: { model: makeEndpoint('probe-model') },
      };
      const textOnlyAgent = createLlmAgentSession({
        chatId,
        endpoint: textOnlyEndpoint,
        maxContextEstTokens: 50_000,
        store: sessionStore,
        describeImage,
        logger,
      });
      expect(textOnlyAgent.hasActiveSession()).toBe(true);
      expect(textOnlyAgent.getActiveImageCount()).toBe(1);

      const textOnlySession = createChatSession({
        chatId,
        chatConfig: textOnlyConfig,
        channelName: fake.platform.channelName,
        botUserId: fake.platform.botUserId,
        tools: makeTools(chatId, textOnlyConfig, fake.platform, eventStore),
        agentSession: textOnlyAgent,
        eventStore,
        sessionStore,
        probeStore,
        compactionStore,
        ...makeOperatorDeps(db, chatId),
        getActiveBackgroundTasks: () => [],
        sendTypingAction: () => fake.platform.sendTypingAction(chatId),
        setTypingPolling: active => fake.platform.setTypingPolling(chatId, active),
        buildContextParams,
        describeImage,
        logger,
      });

      mockCallLlm
        .mockResolvedValueOnce(decideResult('send_message', 'turn 2'))
        .mockResolvedValueOnce(sendMsgResult('s2', 'reseeded reply'));
      textOnlySession.start();
      const ev2 = makeMessageEvent(chatId, '2', 'follow up', baseTs + 100);
      const p2 = eventStore.persistEvent(ev2);
      textOnlySession.onEvent(p2.id, ev2);
      await waitUntil(() => fake.sent.length === 2 && sessionStore.loadActive()?.lastFedEventId === p2.id);

      const s2Id = sessionStore.loadActive()!.id;
      expect(s2Id).toBeGreaterThan(s1Id);
      const turn2Entries = mockCallLlm.mock.calls[3]![0].entries;
      expect(protocol.countEntryImages(turn2Entries)).toBe(0);
      expect(JSON.stringify(turn2Entries)).toContain('<image type=\\"photo\\" file-id=\\"1:0\\">alt:p1(first)</image>');
      expect(textOnlyAgent.getActiveImageCount()).toBe(0);

      mockCallLlm
        .mockResolvedValueOnce(decideResult('send_message', 'turn 3'))
        .mockResolvedValueOnce(sendMsgResult('s3', 'warm reply'));
      const ev3 = makePhotoEvent(chatId, '3', 'third', 'p3', baseTs + 200);
      const p3 = eventStore.persistEvent(ev3);
      textOnlySession.onEvent(p3.id, ev3);
      await waitUntil(() => fake.sent.length === 3 && sessionStore.loadActive()?.lastFedEventId === p3.id);

      expect(sessionStore.loadActive()!.id).toBe(s2Id);
      const turn3Entries = mockCallLlm.mock.calls[5]![0].entries;
      expect(protocol.countEntryImages(turn3Entries)).toBe(0);
      expect(JSON.stringify(turn3Entries)).toContain('<image type=\\"photo\\" file-id=\\"3:0\\">alt:p3(third)</image>');
      expect(textOnlyAgent.getActiveImageCount()).toBe(0);

      await textOnlySession.dispose();
    } finally {
      db.$client.close();
    }
  });

  it('bypasses debounce and Probe on subagent agent_message results and wakes Primary directly', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const chatId = '-1009';
      const fake = makeFakePlatform();
      const chatConfig = makeChatConfig({ initialDelayMs: 10, typingExtendMs: 10, maxDelayMs: 50 });
      const eventStore = createEventStore(db, chatId);
      const sessionStore = createAgentSessionStore(db, chatId);
      const probeStore = createProbeStore(db, chatId);
      const compactionStore = createCompactionStore(db, chatId);
      const subagentStore = createSubagentStore(db, chatId);

      const internalDeps = {
        chatId,
        toolsConfig: chatConfig.tools,
        runtimeConfig: {
          shell: ['sh', '-c'],
          writeFile: ['sh', '-c', 'cat > "$1"', '--'],
          readFile: ['cat'],
          writeFileSizeLimit: 1024 * 1024,
          readFileSizeLimit: 1024 * 1024,
        },
        loadMessageAttachments: messageId => eventStore.loadMessageAttachments(messageId),
        loadMessageLinkPreviews: messageId => eventStore.loadMessageLinkPreviews(messageId),
        downloadMessageMedia: messageId => fake.platform.downloadMessageMedia(chatId, messageId),
        downloadWebPagePhoto: messageId => fake.platform.downloadWebPagePhoto?.(chatId, messageId) ?? Promise.resolve(undefined),
        downloadPreviewImage: async () => Buffer.alloc(0),
        readOldMessages: () => '',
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
        toolOutputStore: createToolOutputStore(db, chatId),
        log: logger,
      } satisfies InternalToolsDependencies;

      const subagentModel = makeEndpoint('subagent-model');
      let dispatchToChat: (id: number, event: ChatEvent) => void = () => {};
      const subagentManager = createSubagentManager({
        chatId,
        config: {
          backend: { kind: 'llm', modelKey: 'subagent', model: subagentModel },
          maxConcurrent: 2,
          presets: new Map(),
        },
        maxContextEstTokens: chatConfig.compaction.maxContextEstTokens,
        models: new Map([['subagent', subagentModel]]),
        createInternalTools: () => createInternalTools(internalDeps),
        subagentStore,
        createSessionStore: role => createAgentSessionStore(db, chatId, role),
        onAgentMessageEvent: event => {
          const { id } = eventStore.persistEvent(event);
          dispatchToChat(id, event);
        },
        logger,
      });

      const primaryAgent = createLlmAgentSession({
        chatId,
        endpoint: makeEndpoint('primary-model'),
        maxContextEstTokens: 50_000,
        store: sessionStore,
        logger,
      });
      const primaryDisposeSpy = vi.spyOn(primaryAgent, 'dispose');

      const chatSession = createChatSession({
        chatId,
        chatConfig,
        channelName: fake.platform.channelName,
        botUserId: fake.platform.botUserId,
        tools: createPrimaryTools({
          ...internalDeps,
          sendMessage: (text, replyTo, attachments) => fake.platform.sendMessage(chatId, text, replyTo, attachments),
          sendSticker: (sticker, replyTo, caption) => fake.platform.sendSticker(chatId, sticker, replyTo, caption),
          banSpammer: messageId => fake.platform.banSpammer(chatId, messageId),
          setMessageReaction: (messageId, emoji) => fake.platform.setMessageReaction(chatId, messageId, emoji),
          messageExists: messageId => eventStore.messageExists(messageId),
          subagents: subagentManager,
        }),
        agentSession: primaryAgent,
        eventStore,
        sessionStore,
        probeStore,
        compactionStore,
        ...makeOperatorDeps(db, chatId),
        getActiveBackgroundTasks: () => [],
        getActiveSubagents: subagentManager.getActiveSubagents,
        sendTypingAction: () => fake.platform.sendTypingAction(chatId),
        setTypingPolling: active => fake.platform.setTypingPolling(chatId, active),
        buildContextParams: cursorMs => ({
          ...(cursorMs != null && cursorMs > 0 ? { compactCursorMs: cursorMs } : {}),
          botUserId: fake.platform.botUserId,
          lookupMessageSnapshot: eventStore.loadMessageSnapshot,
        }),
        logger,
      });
      dispatchToChat = (id, event) => { chatSession.onEvent(id, event); };
      chatSession.start();
      subagentManager.start();

      let releaseSubagent!: () => void;
      const subagentGate = new Promise<void>(r => { releaseSubagent = r; });
      let primaryTurnCount = 0;
      let probeTurnCount = 0;
      let primarySawAgentMessage = '';

      mockCallLlm.mockImplementation(async params => {
        if (params.endpoint.model === 'probe-model') {
          probeTurnCount++;
          return decideResult('send_message', 'user asked for research');
        }
        if (params.endpoint.model === 'subagent-model') {
          await subagentGate;
          return {
            entries: [{
              role: 'assistant',
              content: [{ type: 'tool_use', id: 'fin-1', name: 'finalize_subagent', input: { message: 'Found answer: 42' } }],
            }],
            text: '',
            toolCalls: [{ callId: 'fin-1', name: 'finalize_subagent', args: JSON.stringify({ message: 'Found answer: 42' }) }],
            usage,
            forceApplied: false,
          };
        }
        primaryTurnCount++;
        if (primaryTurnCount === 1) {
          return {
            entries: [{
              role: 'assistant',
              content: [{ type: 'tool_use', id: 'st-1', name: 'start_subagent', input: { task: 'Compute answer' } }],
            }],
            text: '',
            toolCalls: [{ callId: 'st-1', name: 'start_subagent', args: JSON.stringify({ task: 'Compute answer' }) }],
            usage,
            forceApplied: false,
          };
        }
        if (primaryTurnCount === 2)
          return sendMsgResult('sm-1', 'Working on it!');
        primarySawAgentMessage = JSON.stringify(params.entries);
        return sendMsgResult('sm-2', 'The answer is 42.');
      });

      const ev1 = makeMessageEvent(chatId, '1', 'please research the answer', Date.now());
      const p1 = eventStore.persistEvent(ev1);
      chatSession.onEvent(p1.id, ev1);

      await waitUntil(() => fake.sent.length === 1);
      expect(fake.sent[0]!.text).toBe('Working on it!');
      expect(probeTurnCount).toBe(1);
      expect(subagentManager.getActiveSubagents()).toEqual([
        expect.objectContaining({ subagentId: 'sa-1', status: 'running', task: 'Compute answer' }),
      ]);

      releaseSubagent();
      await waitUntil(() => fake.sent.length === 2);
      expect(fake.sent[1]!.text).toBe('The answer is 42.');
      expect(probeTurnCount).toBe(1);
      expect(primarySawAgentMessage).toContain('Found answer: 42');
      expect(primarySawAgentMessage).toContain('reply_optional');

      await chatSession.dispose();
      await subagentManager.dispose();
      expect(primaryDisposeSpy).toHaveBeenCalledTimes(1);
    } finally {
      db.$client.close();
    }
  });

  it('bypasses debounce, steers running_primary, wakes on restart reconciliation, and reconciles after probing for agent_message events', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const fake = makeFakePlatform();
      const chatId2 = '-1014';
      const eventStore2 = createEventStore(db, chatId2);
      const sessionStore2 = createAgentSessionStore(db, chatId2);
      const probeStore2 = createProbeStore(db, chatId2);
      const compactionStore2 = createCompactionStore(db, chatId2);
      const longDebounceConfig = makeChatConfig({ initialDelayMs: 60_000, typingExtendMs: 60_000, maxDelayMs: 60_000 });

      eventStore2.persistEvent({
        chatId: chatId2,
        receivedAtMs: Date.now(),
        timestampSec: Math.floor(Date.now() / 1000),
        utcOffsetMin: 0,
        payload: {
          type: 'agent_message',
          fromAgentId: 'sa-1',
          messageType: 'update',
          content: 'Persisted before restart',
          final: false,
        },
      });

      const notifySpy = vi.fn();
      let primaryRuns = 0;
      let completedRuns = 0;
      let releaseRun2!: () => void;
      const run2Gate = new Promise<void>(r => { releaseRun2 = r; });
      let run2Started!: () => void;
      const run2StartedP = new Promise<void>(r => { run2Started = r; });
      const seenEnvelopes: string[] = [];
      let lastFed2 = 0;

      const mockAgent2: AgentSession<CahciuaTool> = {
        adapterKind: 'acp:agy:agy',
        modelDisplayName: 'claude',
        hasActiveSession: () => lastFed2 > 0,
        getLastFedEventId: () => lastFed2,
        getActiveImageCount: () => 0,
        runTurn: async req => {
          primaryRuns++;
          seenEnvelopes.push(req.envelopeText);
          const seed = await req.getSeedContext();
          lastFed2 = seed.lastFedEventId;
          if (primaryRuns === 2) {
            run2Started();
            await run2Gate;
          }
          req.hooks.onProcessedEventId(lastFed2);
          completedRuns++;
        },
        compact: stubCompact,
        notifyNewEvents: notifySpy,
        reset: async next => sessionStore2.create({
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

      const chatSession2 = createChatSession({
        chatId: chatId2,
        chatConfig: longDebounceConfig,
        channelName: fake.platform.channelName,
        botUserId: fake.platform.botUserId,
        tools: makeTools(chatId2, longDebounceConfig, fake.platform, eventStore2),
        agentSession: mockAgent2,
        eventStore: eventStore2,
        sessionStore: sessionStore2,
        probeStore: probeStore2,
        compactionStore: compactionStore2,
        ...makeOperatorDeps(db, chatId2),
        getActiveBackgroundTasks: () => [],
        sendTypingAction: () => fake.platform.sendTypingAction(chatId2),
        setTypingPolling: active => fake.platform.setTypingPolling(chatId2, active),
        buildContextParams: cursorMs => ({
          ...(cursorMs != null && cursorMs > 0 ? { compactCursorMs: cursorMs } : {}),
          botUserId: fake.platform.botUserId,
          lookupMessageSnapshot: eventStore2.loadMessageSnapshot,
        }),
        logger,
      });

      chatSession2.start();
      await waitUntil(() => completedRuns === 1 && fake.pollingStates.length === 0);
      // Allow post-turn reconcileFromStore to settle to idle before sending userEv.
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(mockCallLlm).not.toHaveBeenCalled();
      expect(seenEnvelopes[0]).toContain('reply_optional');

      const userEv = makeMessageEvent(chatId2, '10', 'casual chat', Date.now());
      const pUser = eventStore2.persistEvent(userEv);
      chatSession2.onEvent(pUser.id, userEv);
      expect(fake.pollingStates).toEqual([true]);

      const qEv: ChatEvent = {
        chatId: chatId2,
        receivedAtMs: Date.now() + 1,
        timestampSec: Math.floor(Date.now() / 1000),
        utcOffsetMin: 0,
        payload: {
          type: 'agent_message',
          fromAgentId: 'sa-1',
          messageType: 'question',
          content: 'Need quick clarification',
          final: false,
        },
      };
      const pQ = eventStore2.persistEvent(qEv);
      chatSession2.onEvent(pQ.id, qEv);
      expect(fake.pollingStates).toEqual([true, false]);

      await run2StartedP;
      expect(mockCallLlm).not.toHaveBeenCalled();

      const errEv: ChatEvent = {
        chatId: chatId2,
        receivedAtMs: Date.now() + 2,
        timestampSec: Math.floor(Date.now() / 1000),
        utcOffsetMin: 0,
        payload: {
          type: 'agent_message',
          fromAgentId: 'sa-2',
          messageType: 'error',
          content: 'Subagent 2 errored',
          final: true,
        },
      };
      const pErr = eventStore2.persistEvent(errEv);
      chatSession2.onEvent(pErr.id, errEv);
      expect(notifySpy).toHaveBeenCalledTimes(1);

      releaseRun2();
      await waitUntil(() => completedRuns === 3);
      expect(mockCallLlm).not.toHaveBeenCalled();

      await chatSession2.dispose();

      const chatId3 = '-1015';
      const shortConfig = makeChatConfig();
      const eventStore3 = createEventStore(db, chatId3);
      const sessionStore3 = createAgentSessionStore(db, chatId3);
      const probeStore3 = createProbeStore(db, chatId3);
      const compactionStore3 = createCompactionStore(db, chatId3);
      let probe3Calls = 0;
      let releaseProbe3!: () => void;
      const probe3Gate = new Promise<void>(r => { releaseProbe3 = r; });
      let probe3Started!: () => void;
      const probe3StartedP = new Promise<void>(r => { probe3Started = r; });
      let primary3Runs = 0;
      let lastFed3 = 0;

      mockCallLlm.mockReset();
      mockCallLlm.mockImplementationOnce(async () => {
        probe3Calls++;
        probe3Started();
        await probe3Gate;
        return decideResult('no_action', 'ignore chatter');
      });

      const chatSession3 = createChatSession({
        chatId: chatId3,
        chatConfig: shortConfig,
        channelName: fake.platform.channelName,
        botUserId: fake.platform.botUserId,
        tools: makeTools(chatId3, shortConfig, fake.platform, eventStore3),
        agentSession: {
          adapterKind: 'acp:agy:agy',
          modelDisplayName: 'claude',
          hasActiveSession: () => lastFed3 > 0,
          getLastFedEventId: () => lastFed3,
          getActiveImageCount: () => 0,
          runTurn: async req => {
            primary3Runs++;
            const seed = await req.getSeedContext();
            lastFed3 = seed.lastFedEventId;
            req.hooks.onProcessedEventId(lastFed3);
          },
          compact: stubCompact,
          reset: async next => sessionStore3.create({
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
        },
        eventStore: eventStore3,
        sessionStore: sessionStore3,
        probeStore: probeStore3,
        compactionStore: compactionStore3,
        ...makeOperatorDeps(db, chatId3),
        getActiveBackgroundTasks: () => [],
        sendTypingAction: () => fake.platform.sendTypingAction(chatId3),
        setTypingPolling: active => fake.platform.setTypingPolling(chatId3, active),
        buildContextParams: cursorMs => ({
          ...(cursorMs != null && cursorMs > 0 ? { compactCursorMs: cursorMs } : {}),
          botUserId: fake.platform.botUserId,
          lookupMessageSnapshot: eventStore3.loadMessageSnapshot,
        }),
        logger,
      });
      chatSession3.start();

      const chatter = makeMessageEvent(chatId3, '1', 'random chatter', Date.now());
      const pChatter = eventStore3.persistEvent(chatter);
      chatSession3.onEvent(pChatter.id, chatter);
      await probe3StartedP;

      const reportDuringProbe: ChatEvent = {
        chatId: chatId3,
        receivedAtMs: Date.now() + 5,
        timestampSec: Math.floor(Date.now() / 1000),
        utcOffsetMin: 0,
        payload: {
          type: 'agent_message',
          fromAgentId: 'sa-1',
          messageType: 'result',
          content: 'Arrived during probe',
          final: true,
        },
      };
      const pReport = eventStore3.persistEvent(reportDuringProbe);
      chatSession3.onEvent(pReport.id, reportDuringProbe);

      releaseProbe3();
      await waitUntil(() => primary3Runs === 1);
      expect(probe3Calls).toBe(1);

      await chatSession3.dispose();
    } finally {
      db.$client.close();
    }
  });

  it('prevents direct_primary agent_message replay on restart, restores persisted activationAction, and preserves restart warning across transient recovery failure', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const fake = makeFakePlatform();
      const chatId = '-1016';
      const chatConfig = makeChatConfig();
      const eventStore = createEventStore(db, chatId);
      const sessionStore = createAgentSessionStore(db, chatId);
      const probeStore = createProbeStore(db, chatId);
      const compactionStore = createCompactionStore(db, chatId);

      // Persist an agent_message that was already processed by primary (lastFedEventId = 1),
      // while probeStore lags at 0 (no probe_logs written for direct_primary).
      const persistedReport = eventStore.persistEvent({
        chatId,
        receivedAtMs: Date.now() - 200,
        timestampSec: Math.floor((Date.now() - 200) / 1000),
        utcOffsetMin: 0,
        payload: {
          type: 'agent_message',
          fromAgentId: 'sa-1',
          messageType: 'result',
          content: 'Already handled before restart',
          final: true,
        },
      });
      sessionStore.create({
        adapterKind: 'llm:anthropic-messages',
        modelName: 'primary-model',
        systemHash: '',
        providerSessionId: null,
        cursorMs: 0,
        seedSummary: null,
        lastFedEventId: persistedReport.id,
        lastInputTokens: 50,
        interrupted: false,
        activationAction: null,
        needsSeed: false,
      });

      const laggingProbeStore = {
        ...probeStore,
        loadLatestProcessedEventId: () => 0,
      };
      const noReplayRuns = vi.fn(async () => {});
      const noReplaySession = createChatSession({
        chatId,
        chatConfig,
        channelName: fake.platform.channelName,
        botUserId: fake.platform.botUserId,
        tools: makeTools(chatId, chatConfig, fake.platform, eventStore),
        agentSession: {
          adapterKind: 'llm:anthropic-messages',
          modelDisplayName: 'primary-model',
          hasActiveSession: () => true,
          getLastFedEventId: () => persistedReport.id,
          getActiveImageCount: () => 0,
          runTurn: noReplayRuns,
          compact: stubCompact,
          reset: async next => sessionStore.create({
            adapterKind: 'llm:anthropic-messages',
            modelName: 'primary-model',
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
        },
        eventStore,
        sessionStore,
        probeStore: laggingProbeStore,
        compactionStore,
        ...makeOperatorDeps(db, chatId),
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
      noReplaySession.start();
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(noReplayRuns).not.toHaveBeenCalled();
      expect(mockCallLlm).not.toHaveBeenCalled();
      await noReplaySession.dispose();

      // Now test interrupted restart recovery with persisted activationAction='send_message'
      // conflicting with latest probe_logs decision='any', AND a transient failure on the first
      // recovery attempt that must keep pendingRestartRecovery intact until recovery succeeds.
      const chatId2 = '-1017';
      const eventStore2 = createEventStore(db, chatId2);
      const sessionStore2 = createAgentSessionStore(db, chatId2);
      const probeStore2 = createProbeStore(db, chatId2);
      const compactionStore2 = createCompactionStore(db, chatId2);
      const now = Date.now();

      const p1 = eventStore2.persistEvent(makeMessageEvent(chatId2, '1', 'reply required question', now - 100));
      probeStore2.persistLog({
        requestedAtMs: now - 90,
        fedUpToEventId: p1.id,
        decision: 'any',
        reason: 'stale probe log',
        modelName: 'probe-model',
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        createdAt: now - 90,
      });
      const interruptedRow = sessionStore2.create({
        adapterKind: 'llm:anthropic-messages',
        modelName: 'primary-model',
        systemHash: '',
        providerSessionId: null,
        cursorMs: 0,
        seedSummary: null,
        lastFedEventId: p1.id,
        lastInputTokens: 30,
        interrupted: true,
        activationAction: 'send_message',
        needsSeed: false,
      });

      const seenEnvelopes: string[] = [];
      let attempts = 0;
      const recoverySession = createChatSession({
        chatId: chatId2,
        chatConfig,
        channelName: fake.platform.channelName,
        botUserId: fake.platform.botUserId,
        tools: makeTools(chatId2, chatConfig, fake.platform, eventStore2),
        agentSession: {
          adapterKind: 'llm:anthropic-messages',
          modelDisplayName: 'primary-model',
          hasActiveSession: () => true,
          getLastFedEventId: () => p1.id,
          getActiveImageCount: () => 0,
          runTurn: async req => {
            attempts++;
            seenEnvelopes.push(req.envelopeText);
            expect(req.activationAction).toBe('send_message');
            if (attempts === 1) throw new Error('Messages API 503: transient outage');
            sessionStore2.update(interruptedRow.id, { interrupted: false, activationAction: null });
            req.hooks.onProcessedEventId((await req.getDelta()).lastFedEventId);
          },
          compact: stubCompact,
          reset: async next => sessionStore2.create({
            adapterKind: 'llm:anthropic-messages',
            modelName: 'primary-model',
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
        },
        eventStore: eventStore2,
        sessionStore: sessionStore2,
        probeStore: probeStore2,
        compactionStore: compactionStore2,
        ...makeOperatorDeps(db, chatId2),
        getActiveBackgroundTasks: () => [],
        sendTypingAction: () => fake.platform.sendTypingAction(chatId2),
        setTypingPolling: active => fake.platform.setTypingPolling(chatId2, active),
        buildContextParams: cursorMs => ({
          ...(cursorMs != null && cursorMs > 0 ? { compactCursorMs: cursorMs } : {}),
          botUserId: fake.platform.botUserId,
          lookupMessageSnapshot: eventStore2.loadMessageSnapshot,
        }),
        logger,
      });

      recoverySession.start();
      await waitUntil(() => attempts === 1);
      expect(seenEnvelopes[0]).toContain('reply_suggested');
      expect(seenEnvelopes[0]).toContain('process restarted mid-turn');

      // Unlock failed phase with a new external event; retry must STILL render restart warning.
      const ev2 = makeMessageEvent(chatId2, '2', 'ping again', Date.now());
      const p2 = eventStore2.persistEvent(ev2);
      recoverySession.onEvent(p2.id, ev2);

      await waitUntil(() => attempts === 2 && !(sessionStore2.loadActive()?.interrupted ?? false));
      expect(seenEnvelopes[1]).toContain('reply_suggested');
      expect(seenEnvelopes[1]).toContain('process restarted mid-turn');
      expect(mockCallLlm).not.toHaveBeenCalled();

      await recoverySession.dispose();
    } finally {
      db.$client.close();
    }
  });

  it('runs primary cache-friendly compaction end-to-end reusing exact primary systemPrompt and tools on the live prefix', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const chatId = '-1099';
      const fake = makeFakePlatform();
      const eventStore = createEventStore(db, chatId);
      const sessionStore = createAgentSessionStore(db, chatId);
      const probeStore = createProbeStore(db, chatId);
      const compactionStore = createCompactionStore(db, chatId);
      const chatConfig: ResolvedChatConfig = {
        ...makeChatConfig(),
        compaction: { maxContextEstTokens: 200, workingWindowEstTokens: 40 },
      };

      eventStore.persistEvent(makeMessageEvent(chatId, '1', 'A'.repeat(240), 1_000));
      const ev2 = makeMessageEvent(chatId, '2', 'short question', 2_000);
      const p2 = eventStore.persistEvent(ev2);

      mockCallLlm.mockResolvedValueOnce(decideResult('send_message', 'answer question'));
      mockCallLlm.mockResolvedValueOnce({
        entries: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'sm_1', name: 'send_message', input: { text: 'got it' } }] }],
        text: '',
        toolCalls: [{ callId: 'sm_1', name: 'send_message', args: JSON.stringify({ text: 'got it' }) }],
        usage: { inputTokens: 350, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
        forceApplied: false,
      });
      mockCallLlm.mockResolvedValueOnce({
        entries: [{ role: 'assistant', content: [{ type: 'text', text: '## Topics\nCompacted summary (ref: msg#1)' }] }],
        text: '## Topics\nCompacted summary (ref: msg#1)',
        toolCalls: [],
        usage: { inputTokens: 380, outputTokens: 40, cacheReadTokens: 340, cacheWriteTokens: 0 },
        forceApplied: false,
      });

      const agentSession = createLlmAgentSession({
        chatId,
        endpoint: chatConfig.primary.kind === 'llm' ? chatConfig.primary.model : makeEndpoint('primary-model'),
        maxContextEstTokens: chatConfig.compaction.maxContextEstTokens,
        store: sessionStore,
        logger,
      });

      const chatSession = createChatSession({
        chatId,
        chatConfig,
        channelName: fake.platform.channelName,
        botUserId: fake.platform.botUserId,
        tools: makeTools(chatId, chatConfig, fake.platform, eventStore),
        agentSession,
        eventStore,
        sessionStore,
        probeStore,
        compactionStore,
        ...makeOperatorDeps(db, chatId),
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

      chatSession.start();
      chatSession.onEvent(p2.id, ev2);

      await waitUntil(() => compactionStore.loadLatest() !== null);

      const primaryCall = mockCallLlm.mock.calls[1]![0];
      const compactionCall = mockCallLlm.mock.calls[2]![0];
      expect(compactionCall.endpoint.model).toBe('primary-model');
      expect(compactionCall.system).toBe(primaryCall.system);
      expect(compactionCall.tools).toEqual(primaryCall.tools);
      expect(primaryCall.promptCacheKey).toBe(`cahciua:${chatId}:primary`);
      expect(compactionCall.promptCacheKey).toBe(primaryCall.promptCacheKey);

      const latest = compactionStore.loadLatest()!;
      expect(latest.summary).toBe('## Topics\nCompacted summary (ref: msg#1)');
      expect(latest.cacheReadTokens).toBe(340);
      expect(sessionStore.loadActive()?.needsSeed).toBe(true);
      expect(sessionStore.loadActive()?.seedSummary).toBe('## Topics\nCompacted summary (ref: msg#1)');

      await chatSession.dispose();
    } finally {
      db.$client.close();
    }
  });

  it('self-heals from HTTP 400 context overflow via forced compaction/reset and single retry, and checks interrupts without scanning the full compaction window', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const chatId = '-1099';
      const fake = makeFakePlatform();
      const chatConfig = makeChatConfig({ initialDelayMs: 5, typingExtendMs: 5, maxDelayMs: 15 });
      chatConfig.compaction = { maxContextEstTokens: 500_000, workingWindowEstTokens: 100 };

      const eventStore = createEventStore(db, chatId);
      const sessionStore = createAgentSessionStore(db, chatId);
      const probeStore = createProbeStore(db, chatId);
      const compactionStore = createCompactionStore(db, chatId);

      sessionStore.create({
        adapterKind: 'llm:anthropic-messages',
        modelName: 'primary-model',
        systemHash: '',
        providerSessionId: null,
        cursorMs: 0,
        seedSummary: null,
        lastFedEventId: 0,
        lastInputTokens: 1000,
        activeImageCount: 0,
        interrupted: false,
        needsSeed: false,
      });

      const oldEv = makeMessageEvent(chatId, '1', 'A'.repeat(600), 1000);
      const newEv = makeMessageEvent(chatId, '2', 'hello now', 2000);
      eventStore.persistEvent(oldEv);
      const p2 = eventStore.persistEvent(newEv);

      mockCallLlm
        .mockResolvedValueOnce(decideResult('send_message', 'reply'))
        .mockRejectedValueOnce(new LlmHttpError('Messages API', 400, '{"error":{"message":"prompt is too long"}}'))
        .mockResolvedValueOnce({
          entries: [{ role: 'assistant', content: [{ type: 'text', text: 'Emergency summary' }] }],
          text: 'Emergency summary',
          toolCalls: [],
          usage,
          forceApplied: false,
        })
        .mockResolvedValueOnce({
          entries: [{ role: 'assistant', content: [{ type: 'tool_use', id: 'b1', name: 'bash', input: { command: 'echo ok' } }] }],
          text: '',
          toolCalls: [{ callId: 'b1', name: 'bash', args: '{"command":"echo ok"}' }],
          usage,
          forceApplied: false,
        })
        .mockResolvedValueOnce(sendMsgResult('s1', 'recovered reply'));

      const loadLatestIdSpy = vi.spyOn(eventStore, 'loadLatestEventId');
      const agentSession = createLlmAgentSession({
        chatId,
        endpoint: chatConfig.primary.kind === 'llm' ? chatConfig.primary.model : makeEndpoint('primary-model'),
        maxContextEstTokens: chatConfig.compaction.maxContextEstTokens,
        store: sessionStore,
        logger,
      });

      const chatSession = createChatSession({
        chatId,
        chatConfig,
        channelName: fake.platform.channelName,
        botUserId: fake.platform.botUserId,
        tools: makeTools(chatId, chatConfig, fake.platform, eventStore),
        agentSession,
        eventStore,
        sessionStore,
        probeStore,
        compactionStore,
        ...makeOperatorDeps(db, chatId),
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

      chatSession.start();
      chatSession.onEvent(p2.id, newEv);

      await waitUntil(() => fake.sent.length === 1);
      expect(fake.sent[0]!.text).toBe('recovered reply');
      expect(compactionStore.loadLatest()?.summary).toBe('Emergency summary');
      expect(loadLatestIdSpy).toHaveBeenCalled();

      await chatSession.dispose();
    } finally {
      db.$client.close();
    }
  });

  it('keeps Probe frozenCheckpoints across no-op bloated-session resets and forwards stable probe promptCacheKey with coalesced history blocks', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const chatId = '-1099';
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
        ...makeOperatorDeps(db, chatId),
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

      mockCallLlm.mockResolvedValueOnce(decideResult('no_action', 'chatter'));
      const t1 = Date.now();
      const ev1 = makeMessageEvent(chatId, '1', 'original text', t1);
      const p1 = eventStore.persistEvent(ev1);
      session.onEvent(p1.id, ev1);
      await waitUntil(() => mockCallLlm.mock.calls.length === 1);
      expect(mockCallLlm.mock.calls[0]![0].promptCacheKey).toBe(`cahciua:${chatId}:probe`);

      // Reset compaction stamped strictly after Turn 1's probe timestamp so Turn 1's checkpoint survives only because non-advancing resets are ignored.
      compactionStore.persist({
        oldCursorMs: 0,
        newCursorMs: 0,
        summary: '',
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        createdAt: Date.now() + 1_000,
      });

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
          content: [{ type: 'text', text: 'edited after reset' }],
          plainText: 'edited after reset',
          attachments: [],
        },
      });
      mockCallLlm.mockResolvedValueOnce(decideResult('no_action', 'still quiet'));
      const ev2 = makeMessageEvent(chatId, '2', 'follow up', t2 + 5);
      const p2 = eventStore.persistEvent(ev2);
      session.onEvent(p2.id, ev2);
      await waitUntil(() => mockCallLlm.mock.calls.length === 2);

      const probe1Entry = mockCallLlm.mock.calls[0]![0].entries[0]!;
      const probe1Blocks = Array.isArray(probe1Entry.content) ? probe1Entry.content : [];
      // 1 coalesced frozen-bucket history text block + 1 trailing volatile late-binding text block.
      expect(probe1Blocks).toHaveLength(2);

      const probe2Entry = mockCallLlm.mock.calls[1]![0].entries[0]!;
      const probe2Blocks = Array.isArray(probe2Entry.content) ? probe2Entry.content : [];
      // Frozen bucket 0 block (byte-identical to Probe 1) + coalesced bucket 1 history block + trailing volatile late-binding block.
      expect(probe2Blocks).toHaveLength(3);
      expect(probe2Blocks[0]).toEqual(probe1Blocks[0]);
      const frozenBucketText = (probe2Blocks[0] as { text?: string }).text ?? '';
      expect(frozenBucketText).toContain('original text');
      expect(frozenBucketText).not.toContain('edited after reset');
      expect(frozenBucketText).not.toContain('follow up');
      const trailingHistoryText = (probe2Blocks[1] as { text?: string }).text ?? '';
      expect(trailingHistoryText).toContain('<message-edited id="1"');
      expect(trailingHistoryText).toContain('edited after reset');
      expect(trailingHistoryText).toContain('follow up');
      expect(trailingHistoryText).not.toContain('original text');

      await session.dispose();
    } finally {
      db.$client.close();
    }
  });

  it('preserves leading Probe prefix above maxContextEstTokens within the safety ceiling without shifting and triggers post-probe compaction', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const chatId = '-1100';
      const fake = makeFakePlatform();
      const chatConfig: ResolvedChatConfig = {
        ...makeChatConfig(),
        compaction: {
          maxContextEstTokens: 400,
          workingWindowEstTokens: 120,
        },
      };
      const eventStore = createEventStore(db, chatId);
      const sessionStore = createAgentSessionStore(db, chatId);
      const probeStore = createProbeStore(db, chatId);
      const compactionStore = createCompactionStore(db, chatId);

      // Sized between maxContextEstTokens and Probe's safety ceiling so Probe keeps FIRST_ANCHOR while post-probe compaction still triggers.
      const t0 = Date.now() - 5_000;
      eventStore.persistEvent(makeMessageEvent(chatId, '1', `FIRST_ANCHOR ${'a'.repeat(300)}`, t0));
      eventStore.persistEvent(makeMessageEvent(chatId, '2', `SECOND_MSG ${'b'.repeat(300)}`, t0 + 1_000));
      const ev3 = makeMessageEvent(chatId, '3', 'THIRD_MSG short trigger', t0 + 2_000);
      const p3 = eventStore.persistEvent(ev3);

      mockCallLlm
        .mockResolvedValueOnce({
          entries: [{
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'd1', name: 'decide', input: { should_act: 'no_action', reason: 'quiet' } }],
          }],
          text: '',
          toolCalls: [{ callId: 'd1', name: 'decide', args: JSON.stringify({ should_act: 'no_action', reason: 'quiet' }) }],
          usage: { inputTokens: 440, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
          forceApplied: true,
        })
        .mockResolvedValueOnce({
          entries: [{ role: 'assistant', content: [{ type: 'text', text: 'Compacted after probe' }] }],
          text: 'Compacted after probe',
          toolCalls: [],
          usage,
          forceApplied: false,
        });

      const session = createChatSession({
        chatId,
        chatConfig,
        channelName: fake.platform.channelName,
        botUserId: fake.platform.botUserId,
        tools: makeTools(chatId, chatConfig, fake.platform, eventStore),
        agentSession: createLlmAgentSession({
          chatId,
          endpoint: makeEndpoint('primary-model'),
          maxContextEstTokens: chatConfig.compaction.maxContextEstTokens,
          store: sessionStore,
          logger,
        }),
        eventStore,
        sessionStore,
        probeStore,
        compactionStore,
        ...makeOperatorDeps(db, chatId),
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
      session.onEvent(p3.id, ev3);

      await waitUntil(() => compactionStore.loadLatest() !== null);

      const probeEntry = mockCallLlm.mock.calls[0]![0].entries[0]!;
      const probeBlocks = Array.isArray(probeEntry.content) ? probeEntry.content : [];
      const probeHistoryText = (probeBlocks[0] as { text?: string }).text ?? '';
      expect(probeHistoryText).toContain('FIRST_ANCHOR');
      expect(probeHistoryText).toContain('SECOND_MSG');
      expect(probeHistoryText).toContain('THIRD_MSG');
      expect(compactionStore.loadLatest()?.summary).toBe('Compacted after probe');
      expect(compactionStore.loadLatest()!.newCursorMs).toBeGreaterThan(t0);

      await session.dispose();
    } finally {
      db.$client.close();
    }
  });

  it('handles /offline, /online, and /compact for admins only and persists offline state and processed watermark across restarts', async () => {
    const db = createDatabase(':memory:', logger);
    try {
      runMigrations(db, logger);
      const chatId = '-10099';
      const fake = makeFakePlatform();
      const chatConfig = makeChatConfig();
      const eventStore = createEventStore(db, chatId);
      const sessionStore = createAgentSessionStore(db, chatId);
      const probeStore = createProbeStore(db, chatId);
      const compactionStore = createCompactionStore(db, chatId);
      const chatSettingsStore = createChatSettingsStore(db, chatId);
      const operatorReplies: Array<{ text: string; replyTo: string }> = [];

      const createSessionInstance = () => createChatSession({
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
        chatSettingsStore,
        getBotUsername: () => 'cahciua_bot',
        sendOperatorReply: async (text, replyTo) => { operatorReplies.push({ text, replyTo }); },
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

      const session = createSessionInstance();
      session.start();

      let releaseProbe!: () => void;
      const probeGate = new Promise<void>(resolve => { releaseProbe = resolve; });
      mockCallLlm.mockImplementationOnce(async () => {
        await probeGate;
        return decideResult('send_message', 'would act if still online');
      });
      const nonAdminCmd = makeMessageEvent(chatId, '1', '/offline', 1_000, { senderId: 'u-regular' });
      const pNonAdmin = eventStore.persistEvent(nonAdminCmd);
      session.onEvent(pNonAdmin.id, nonAdminCmd);
      await waitUntil(() => mockCallLlm.mock.calls.length === 1);
      expect(chatSettingsStore.isOffline()).toBe(false);
      expect(operatorReplies).toHaveLength(0);

      // Admin /offline arriving mid-Probe must prevent Primary from launching once Probe resolves.
      const offlineCmd = makeMessageEvent(chatId, '2', '/OFFLINE@Cahciua_Bot', 2_000, { senderId: 'u-admin', role: 'admin' });
      const pOff = eventStore.persistEvent(offlineCmd);
      session.onEvent(pOff.id, offlineCmd);
      await waitUntil(() => operatorReplies.length === 1);
      expect(chatSettingsStore.isOffline()).toBe(true);
      expect(operatorReplies[0]!.replyTo).toBe('2');
      releaseProbe();
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(mockCallLlm).toHaveBeenCalledTimes(1);
      expect(fake.sent).toHaveLength(0);

      const missedWhileOffline = makeMessageEvent(chatId, '3', 'hello while offline', 3_000, { senderId: 'u-regular' });
      const pMissed = eventStore.persistEvent(missedWhileOffline);
      session.onEvent(pMissed.id, missedWhileOffline);
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(mockCallLlm).toHaveBeenCalledTimes(1);

      await session.dispose();
      const restarted = createSessionInstance();
      restarted.start();
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(mockCallLlm).toHaveBeenCalledTimes(1);

      // /online advances and persists the processed watermark past the offline backlog.
      const onlineCmd = makeMessageEvent(chatId, '4', '/online', 4_000, { senderId: 'u-creator', role: 'creator' });
      const pOn = eventStore.persistEvent(onlineCmd);
      restarted.onEvent(pOn.id, onlineCmd);
      await waitUntil(() => operatorReplies.length === 2);
      expect(chatSettingsStore.isOffline()).toBe(false);
      expect(chatSettingsStore.loadLastProcessedEventId()).toBe(pOn.id);
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(mockCallLlm).toHaveBeenCalledTimes(1);

      // Restarting immediately after /online must NOT retroactively probe offline backlog messages.
      await restarted.dispose();
      const restartedAfterOnline = createSessionInstance();
      restartedAfterOnline.start();
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(mockCallLlm).toHaveBeenCalledTimes(1);

      mockCallLlm.mockResolvedValueOnce(decideResult('no_action', 'seen'));
      const liveAfterOnline = makeMessageEvent(chatId, '5', 'welcome back', 5_000, { senderId: 'u-regular' });
      const pLive = eventStore.persistEvent(liveAfterOnline);
      restartedAfterOnline.onEvent(pLive.id, liveAfterOnline);
      await waitUntil(() => mockCallLlm.mock.calls.length === 2);
      const probeContext = JSON.stringify(mockCallLlm.mock.calls[1]![0].entries);
      expect(probeContext).toContain('hello while offline');
      expect(probeContext).toContain('welcome back');

      // Back-to-back /compact commands serialize: the first compacts, the queued second finds nothing new.
      let releaseCompact!: () => void;
      const compactGate = new Promise<void>(resolve => { releaseCompact = resolve; });
      mockCallLlm.mockImplementationOnce(async () => {
        await compactGate;
        return {
          entries: [{ role: 'assistant', content: [{ type: 'text', text: 'Manual summary' }] }],
          text: 'Manual summary',
          toolCalls: [],
          usage,
          forceApplied: false,
        };
      });
      const compactCmd = makeMessageEvent(chatId, '6', '/compact', 6_000, { senderId: 'u-admin', role: 'admin' });
      const pCompact = eventStore.persistEvent(compactCmd);
      restartedAfterOnline.onEvent(pCompact.id, compactCmd);
      await waitUntil(() => mockCallLlm.mock.calls.length === 3);

      const compactAgain = makeMessageEvent(chatId, '7', '/compact', 7_000, { senderId: 'u-admin', role: 'admin' });
      const pCompactAgain = eventStore.persistEvent(compactAgain);
      restartedAfterOnline.onEvent(pCompactAgain.id, compactAgain);
      releaseCompact();

      await waitUntil(() => operatorReplies.length === 4);
      expect(operatorReplies[2]!.replyTo).toBe('6');
      expect(operatorReplies[3]!.replyTo).toBe('7');
      expect(operatorReplies[2]!.text).not.toBe(operatorReplies[3]!.text);
      expect(compactionStore.loadLatest()?.summary).toBe('Manual summary');
      expect(chatSettingsStore.loadLastProcessedEventId()).toBe(pCompactAgain.id);
      expect(mockCallLlm).toHaveBeenCalledTimes(3);

      // Restarting after a no-op /compact must not retroactively probe the command message.
      await restartedAfterOnline.dispose();
      const restartedAfterCompact = createSessionInstance();
      restartedAfterCompact.start();
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(mockCallLlm).toHaveBeenCalledTimes(3);

      await restartedAfterCompact.dispose();
    } finally {
      db.$client.close();
    }
  });
});
