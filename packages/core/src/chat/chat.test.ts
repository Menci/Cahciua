import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { DEFAULT_MEMORY_LIMITS, flattenPromptEnvelope } from '@cahciua/contracts';
import type { ChatEvent, ChatPlatform, ChatUser, DecisionAnswer, StoredChatEvent } from '@cahciua/contracts';
import { createChatStores, createDatabase, runMigrations } from '@cahciua/db';
import { createLlmDriver } from '@cahciua/llm';
import type { OpenAiDecisionsEndpoint, OpenAiResponsesEndpoint } from '@cahciua/llm';
import { createLogg } from '@guiiai/logg';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CHAT_SLASH_COMMANDS, isAuthorizedOperator, parseChatSlashCommand } from './commands';
import { selectColdCompactionPrefix, selectCompactionBreakpoint } from './compaction-breakpoint';
import { createChatController } from './controller';
import { evaluateProbeDecisions } from './probe';
import {
  checkSendGuardDeterministic,
  evaluateSendGuardDecisions,
  parseSendGuardJsonResponse,
} from './send-guard';
import { classifyEventWakeup } from './wakeup';
import { reduceChatWindow, renderChatWindowPrompt } from './window-prompt';
import type { ChatEnv } from '../env';
import type { StickerPackService } from '../sticker-packs';

const logger = createLogg('chat-test');

const makeStubStickerPackService = (): StickerPackService => ({
  control: {
    addFavorite: async () => { throw new Error('unused'); },
    removeFavorite: () => ({ removed: false }),
    listFavorites: () => ({ packs: [], total: 0, skipped: 0, shown: 0, omitted: 0 }),
    viewPack: async () => { throw new Error('unused'); },
    resolvePackSticker: async () => { throw new Error('unused'); },
    recordPackUsed: () => {},
  },
  buildWindowSnapshot: () => ({
    favorites: { packs: [], total: 0, skipped: 0, shown: 0, omitted: 0 },
  }),
  onChatProfile: () => {},
  syncTracked: async () => {},
  startPolling: () => {},
  stop: async () => {},
});

const alice: ChatUser = { id: 'u1', displayName: 'Alice', username: 'alice', isBot: false };
const admin: ChatUser = { id: 'u-admin', displayName: 'Admin', username: 'admin', isBot: false, role: 'admin' };
const botUser: ChatUser = { id: 'bot-1', displayName: 'Bot', username: 'mybot', isBot: true };

const makeEvent = (payload: ChatEvent['payload']): ChatEvent => ({
  chatId: '-1001',
  receivedAtMs: Date.now(),
  timestampSec: Math.floor(Date.now() / 1000),
  utcOffsetMin: 480,
  payload,
});

const makeStoredMsg = (
  id: number,
  timestampSec: number,
  text: string,
  extra: { mediaGroupId?: string; isSelfSent?: boolean } = {},
): StoredChatEvent => ({
  id,
  event: {
    chatId: '-1001',
    receivedAtMs: timestampSec * 1000,
    timestampSec,
    utcOffsetMin: 0,
    payload: {
      type: 'message',
      messageId: `m${id}`,
      sender: { id: extra.isSelfSent ? 'bot' : 'u1', displayName: 'Alice', isBot: Boolean(extra.isSelfSent) },
      plainText: text,
      content: [{ type: 'text', text }],
      attachments: [],
      ...extra,
    },
  },
});

const startMockLlm = async (
  handler: (body: Record<string, unknown>, reqIndex: number, url: string) => unknown,
): Promise<{ baseUrl: string; requests: Record<string, unknown>[]; urls: string[]; close: () => Promise<void> }> => {
  const requests: Record<string, unknown>[] = [];
  const urls: string[] = [];
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      const url = req.url ?? '/';
      requests.push(parsed);
      urls.push(url);
      const payload = handler(parsed, requests.length, url);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    urls,
    close: () => new Promise<void>((resolve, reject) => {
      server.close(err => (err ? reject(err) : resolve()));
      server.closeAllConnections();
    }),
  };
};

describe('L6 chat wakeup, commands, breakpoints, probe, and controller', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  it('classifies wakeup routes and parses authorized slash commands accurately', () => {
    const policy = { botUserId: 'bot-1', blockedUserIds: new Set(['u-blocked']) };

    expect(classifyEventWakeup(makeEvent({ type: 'task_completed', taskId: 1, taskType: 'bash', finalSummary: 'ok' }), policy)).toBe('direct_primary');
    expect(classifyEventWakeup(makeEvent({ type: 'agent_message', fromAgentPath: '/root/worker', messageType: 'result', content: 'done' }), policy)).toBe('direct_primary');
    expect(classifyEventWakeup(makeEvent({ type: 'message', messageId: '1', sender: alice, plainText: 'hi', content: [], attachments: [] }), policy)).toBe('probe');
    expect(classifyEventWakeup(makeEvent({ type: 'chat_profile', origin: 'live', actor: alice, profile: { title: 'New' } }), policy)).toBe('probe');
    expect(classifyEventWakeup(makeEvent({ type: 'chat_profile', origin: 'sync', profile: { title: 'Init' } }), policy)).toBe('silent');
    expect(classifyEventWakeup(makeEvent({ type: 'reaction', messageId: '1', added: [], removed: [] }), policy)).toBe('silent');
    expect(classifyEventWakeup(makeEvent({ type: 'delete', messageIds: ['1'] }), policy)).toBe('silent');
    expect(classifyEventWakeup(makeEvent({ type: 'service', action: { action: 'member_left', member: alice } }), policy)).toBe('silent');
    expect(classifyEventWakeup(makeEvent({ type: 'message', messageId: '2', sender: botUser, plainText: 'self', content: [], attachments: [], isSelfSent: true }), policy)).toBe('silent');
    expect(classifyEventWakeup(makeEvent({ type: 'message', messageId: '3', sender: { ...alice, id: 'u-blocked' }, plainText: 'spam', content: [], attachments: [] }), policy)).toBe('silent');

    expect(CHAT_SLASH_COMMANDS.map(c => c.command)).toEqual(['status', 'online', 'offline', 'compact', 'clear']);
    expect(parseChatSlashCommand('/clear', 'mybot')).toBe('clear');
    expect(parseChatSlashCommand('/compact@mybot', 'mybot')).toBe('compact');
    expect(parseChatSlashCommand('/compact@otherbot', 'mybot')).toBeNull();
    expect(parseChatSlashCommand('hello /clear', 'mybot')).toBeNull();
    expect(isAuthorizedOperator(alice)).toBe(false);
    expect(isAuthorizedOperator(alice, new Set(['u1']))).toBe(true);
    expect(isAuthorizedOperator(alice, new Set(['other-uid']))).toBe(false);
    expect(isAuthorizedOperator(admin)).toBe(true);
  });

  it('selects compaction breakpoints by silence gap without splitting albums, and falls back under force=true', () => {
    const events: StoredChatEvent[] = [
      makeStoredMsg(1, 100, 'a'),
      makeStoredMsg(2, 110, 'b'),
      // Large 500s silence gap before event 3 (which starts a 2-message album)
      makeStoredMsg(3, 610, 'album-1', { mediaGroupId: 'alb1' }),
      makeStoredMsg(4, 611, 'album-2', { mediaGroupId: 'alb1' }),
      makeStoredMsg(5, 620, 'tail-1'),
      makeStoredMsg(6, 630, 'tail-2'),
    ];

    const picked = selectCompactionBreakpoint(events, {
      maxContextTokens: 100_000,
      keepMinMessages: 2,
      keepMaxMessages: 4,
      keepMaxTokens: 20_000,
    });
    expect(picked?.nextCursorEventId).toBe(3);
    expect(picked?.anchor?.messageId).toBe('m3');

    const tight = selectCompactionBreakpoint(events, {
      maxContextTokens: 100_000,
      keepMinMessages: 2,
      keepMaxMessages: 3,
      keepMaxTokens: 20_000,
    });
    expect(tight?.nextCursorEventId).toBe(5);

    const interleaved: StoredChatEvent[] = [
      makeStoredMsg(1, 100, 'a'),
      makeStoredMsg(2, 110, 'b'),
      makeStoredMsg(3, 200, 'alb-1', { mediaGroupId: 'alb2' }),
      {
        id: 4,
        event: {
          chatId: '-1001',
          receivedAtMs: 250_000,
          timestampSec: 250,
          utcOffsetMin: 0,
          payload: {
            type: 'message',
            messageId: 'm4',
            sender: { id: 'u-blocked', displayName: 'Spammer', isBot: false },
            plainText: 'secret blocked',
            content: [{ type: 'text', text: 'secret blocked' }],
            attachments: [],
          },
        },
      },
      makeStoredMsg(5, 260, 'alb-2', { mediaGroupId: 'alb2' }),
      makeStoredMsg(6, 270, 'tail-1'),
      makeStoredMsg(7, 280, 'tail-2'),
    ];
    const noSplit = selectCompactionBreakpoint(interleaved, {
      maxContextTokens: 100_000,
      keepMinMessages: 2,
      keepMaxMessages: 3,
      keepMaxTokens: 20_000,
    }, { blockedUserIds: new Set(['u-blocked']) });
    expect(noSplit?.nextCursorEventId).toBe(6);

    const tiny = [makeStoredMsg(1, 100, 'only')];
    expect(selectCompactionBreakpoint(tiny, { maxContextTokens: 100, keepMinMessages: 2, keepMaxMessages: 5, keepMaxTokens: 1000 })).toBeNull();
    expect(selectCompactionBreakpoint(tiny, { maxContextTokens: 100, keepMinMessages: 2, keepMaxMessages: 5, keepMaxTokens: 1000 }, { force: true }))
      .toEqual({ nextCursorEventId: 2 });
  });

  it('orchestrates debounce -> binary JSON Probe -> Primary reply -> /clear and /offline-/online commands', async () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const stores = createChatStores(db, '-1001');

    const mock = await startMockLlm(body => {
      // Stateless Probe calls pass no tools and expect binary JSON `{ act: true }`
      if (!Array.isArray(body.tools) || body.tools.length === 0) {
        expect(body.store).toBe(false);
        return {
          id: 'resp_probe_1',
          object: 'response',
          status: 'completed',
          output: [{
            type: 'message',
            id: 'm_p1',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: '{"act": true, "reason": "direct greeting"}', annotations: [] }],
          }],
          usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110 },
        };
      }
      // Request 2: Primary calls send_message (still_working omitted -> yield, 0 extra round-trips)
      return {
        id: 'resp_primary_1',
        object: 'response',
        status: 'completed',
        output: [{
          type: 'function_call',
          id: 'fc_1',
          call_id: 'call_1',
          name: 'send_message',
          arguments: '{"text":"hey alice!"}',
        }],
        usage: { input_tokens: 200, output_tokens: 15, total_tokens: 215 },
      };
    });
    cleanups.push(mock.close);

    const endpoint: OpenAiResponsesEndpoint = {
      apiFormat: 'responses',
      apiBaseUrl: `${mock.baseUrl}/v1`,
      apiKey: 'k',
      model: 'gpt-test',
    };

    const sentMessages: Array<{ text: string; replyTo?: string }> = [];
    const platform: ChatPlatform = {
      channelName: 'telegram',
      botUserId: 'bot-1',
      botUsername: 'mybot',
      start: async () => {},
      stop: async () => {},
      sendMessage: vi.fn(async (_chatId, text, replyTo) => {
        sentMessages.push({ text, replyTo });
        return { messageId: String(500 + sentMessages.length), date: 1 };
      }),
      sendSticker: vi.fn(async () => ({ messageId: '600', date: 1 })),
      setMessageReaction: vi.fn(async () => {}),
      sendTypingAction: vi.fn(async () => {}),
      setTypingPolling: vi.fn(),
      downloadMessageMedia: vi.fn(async () => undefined),
      banSpammer: vi.fn(async () => ({ status: 'rejected' as const, reason: 'disabled_chat' as const })),
    };

    const env: ChatEnv = {
      chatId: '-1001',
      config: {
        primary: { kind: 'llm', key: 'primary', endpoint },
        systemFiles: [],
        sendTypingAction: true,
        blockedUserIds: new Set(),
        operatorUserIds: new Set(['u-op']),
        debounce: { initialDelayMs: 25, typingExtendMs: 25, maxDelayMs: 80 },
        compaction: { maxContextTokens: 100_000, keepMinMessages: 10, keepMaxMessages: 30, keepMaxTokens: 24_000 },
        probe: { model: endpoint },
        maxAnimationFrames: 5,
        tools: { banSpammer: false },
      },
      services: {
        platform,
        runtime: { shell: ['/bin/bash', '-c'], writeFile: ['tee'], readFile: ['cat'], writeFileSizeLimit: 1_000_000, readFileSizeLimit: 1_000_000 },
        memoryLimits: DEFAULT_MEMORY_LIMITS,
        stickerPacks: makeStubStickerPackService(),
        createDriver: (_ref, scope) => createLlmDriver({ endpoint, ...scope }),
        logger,
      },
      stores,
      logger,
    };

    const controller = createChatController(env);
    cleanups.push(() => controller.dispose());
    await controller.rehydrateOnStart();

    // 1. External user message -> debounce -> Probe -> Primary -> send_message("hey alice!")
    const msg1 = makeEvent({
      type: 'message',
      messageId: '10',
      sender: alice,
      plainText: 'hello bot',
      content: [{ type: 'text', text: 'hello bot' }],
      attachments: [],
    });
    const { id: ev1 } = stores.events.persistEvent(msg1);
    controller.handleEvent(ev1, msg1);

    await vi.waitFor(() => expect(sentMessages).toHaveLength(1), { timeout: 3_000 });
    expect(sentMessages[0]).toEqual({ text: 'hey alice!', replyTo: undefined });
    expect(mock.requests).toHaveLength(2);
    expect(platform.sendTypingAction).not.toHaveBeenCalled();
    expect(stores.window.load().lastProcessedEventId).toBe(ev1);

    // 2. Authorized /clear resets warm session & advances windowEpochId
    const clearMsg = makeEvent({
      type: 'message',
      messageId: '11',
      sender: admin,
      plainText: '/clear',
      content: [{ type: 'text', text: '/clear' }],
      attachments: [],
    });
    const { id: ev2 } = stores.events.persistEvent(clearMsg);
    controller.handleEvent(ev2, clearMsg);

    await vi.waitFor(() => expect(sentMessages).toHaveLength(2), { timeout: 3_000 });
    expect(sentMessages[1]!.text).toContain('Context cleared');
    expect(stores.window.load().windowEpochId).toBe(2);
    expect(stores.session('primary').load()).toBeNull();

    // 3. /offline suppresses ordinary messages, auto-returns online on @mention or reply to bot, and /online resumes explicitly
    const privilegedNonAdmin: ChatUser = { id: 'u-op', displayName: 'Operator', username: 'op', isBot: false };
    const offlineMsg = makeEvent({
      type: 'message',
      messageId: '12',
      sender: privilegedNonAdmin,
      plainText: '/offline',
      content: [{ type: 'text', text: '/offline' }],
      attachments: [],
    });
    const { id: ev3 } = stores.events.persistEvent(offlineMsg);
    controller.handleEvent(ev3, offlineMsg);
    await vi.waitFor(() => expect(stores.window.load().offline).toBe(true), { timeout: 2_000 });
    await vi.waitFor(() => expect(sentMessages).toHaveLength(3), { timeout: 2_000 });
    expect(sentMessages[2]!.text).toBe('Offline mode enabled. I will only respond when @mentioned or replied to, then automatically return online.');

    // Ordinary chatter while offline is ignored and keeps offline=true
    const ignoredChatter = makeEvent({
      type: 'message',
      messageId: '12a',
      sender: alice,
      plainText: 'random chat while offline',
      content: [{ type: 'text', text: 'random chat while offline' }],
      attachments: [],
    });
    const { id: ev3a } = stores.events.persistEvent(ignoredChatter);
    controller.handleEvent(ev3a, ignoredChatter);
    await new Promise(r => setTimeout(r, 80));
    expect(stores.window.load().offline).toBe(true);
    expect(mock.requests).toHaveLength(2);

    // Direct @mention while offline automatically returns online and wakes Probe/Primary
    const mentionWake = makeEvent({
      type: 'message',
      messageId: '12b',
      sender: alice,
      plainText: '@mybot wake up',
      content: [{ type: 'text', text: '@mybot wake up' }],
      attachments: [],
    });
    const { id: ev3b } = stores.events.persistEvent(mentionWake);
    controller.handleEvent(ev3b, mentionWake);
    await vi.waitFor(() => expect(stores.window.load().offline).toBe(false), { timeout: 2_000 });
    await vi.waitFor(() => expect(sentMessages).toHaveLength(4), { timeout: 3_000 });

    // Re-enter offline, then verify reply-to-bot also returns online automatically
    const offlineMsg2 = makeEvent({
      type: 'message',
      messageId: '12c',
      sender: admin,
      plainText: '/offline',
      content: [{ type: 'text', text: '/offline' }],
      attachments: [],
    });
    const { id: ev3c } = stores.events.persistEvent(offlineMsg2);
    controller.handleEvent(ev3c, offlineMsg2);
    await vi.waitFor(() => expect(stores.window.load().offline).toBe(true), { timeout: 2_000 });

    const botEcho = makeEvent({
      type: 'message',
      messageId: '501',
      sender: botUser,
      isSelfSent: true,
      plainText: 'hey alice!',
      content: [{ type: 'text', text: 'hey alice!' }],
      attachments: [],
    });
    stores.events.persistEvent(botEcho);
    const replyWake = makeEvent({
      type: 'message',
      messageId: '12d',
      sender: alice,
      replyToMessageId: '501',
      plainText: 'following up on your reply',
      content: [{ type: 'text', text: 'following up on your reply' }],
      attachments: [],
    });
    const { id: ev3d } = stores.events.persistEvent(replyWake);
    controller.handleEvent(ev3d, replyWake);
    await vi.waitFor(() => expect(stores.window.load().offline).toBe(false), { timeout: 2_000 });

    // Re-enter offline, then verify explicit /online restores online mode with aligned notice
    const offlineMsg3 = makeEvent({
      type: 'message',
      messageId: '12e',
      sender: admin,
      plainText: '/offline',
      content: [{ type: 'text', text: '/offline' }],
      attachments: [],
    });
    const { id: ev3e } = stores.events.persistEvent(offlineMsg3);
    controller.handleEvent(ev3e, offlineMsg3);
    await vi.waitFor(() => expect(stores.window.load().offline).toBe(true), { timeout: 2_000 });

    const onlineMsg = makeEvent({
      type: 'message',
      messageId: '13',
      sender: admin,
      plainText: '/online',
      content: [{ type: 'text', text: '/online' }],
      attachments: [],
    });
    const { id: ev4 } = stores.events.persistEvent(onlineMsg);
    controller.handleEvent(ev4, onlineMsg);
    await vi.waitFor(() => expect(stores.window.load().offline).toBe(false), { timeout: 2_000 });
    await vi.waitFor(() => expect(sentMessages.some(m => m.text === 'Online mode enabled.')).toBe(true), { timeout: 2_000 });
  });

  it('latches failure watermark strictly to evaluated frontier without swallowing concurrent new events', async () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const stores = createChatStores(db, '-1001');

    let requestCount = 0;
    let failFirstTurn = true;
    let releaseFirstRequest!: () => void;
    let firstRequestEntered!: () => void;
    const enteredPromise = new Promise<void>(resolve => { firstRequestEntered = resolve; });

    const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
      req.resume();
      req.on('end', () => {
        void (async () => {
          requestCount++;
          if (failFirstTurn) {
            firstRequestEntered();
            await new Promise<void>(resolve => { releaseFirstRequest = resolve; });
            // Return non-retryable 400 so retry backoff does not inflate timing.
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'bad request', type: 'invalid_request_error' } }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            id: 'resp_recovered',
            object: 'response',
            status: 'completed',
            output: [{ type: 'message', id: 'm1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok', annotations: [] }] }],
            usage: { input_tokens: 100, output_tokens: 5, total_tokens: 105 },
          }));
        })();
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    cleanups.push(() => new Promise<void>((resolve, reject) => {
      server.close(err => (err ? reject(err) : resolve()));
      server.closeAllConnections();
    }));

    const endpoint: OpenAiResponsesEndpoint = {
      apiFormat: 'responses',
      apiBaseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'k',
      model: 'gpt-test',
    };

    const controller = createChatController({
      chatId: '-1001',
      config: {
        primary: { kind: 'llm', key: 'primary', endpoint },
        systemFiles: [],
        sendTypingAction: false,
        blockedUserIds: new Set(),
        operatorUserIds: new Set(),
        debounce: { initialDelayMs: 20, typingExtendMs: 20, maxDelayMs: 40 },
        compaction: { maxContextTokens: 100_000, keepMinMessages: 10, keepMaxMessages: 30, keepMaxTokens: 24_000 },
        probe: { model: endpoint },
        maxAnimationFrames: 5,
        tools: { banSpammer: false },
      },
      services: {
        platform: {
          channelName: 'telegram',
          botUserId: 'bot-1',
          botUsername: 'mybot',
          start: async () => {},
          stop: async () => {},
          sendMessage: vi.fn(async () => ({ messageId: '1', date: 1 })),
          sendSticker: vi.fn(async () => ({ messageId: '2', date: 1 })),
          setMessageReaction: vi.fn(async () => {}),
          sendTypingAction: vi.fn(async () => {}),
          setTypingPolling: vi.fn(),
          downloadMessageMedia: vi.fn(async () => undefined),
          banSpammer: vi.fn(async () => ({ status: 'rejected' as const, reason: 'disabled_chat' as const })),
        },
        runtime: { shell: ['/bin/bash', '-c'], writeFile: ['tee'], readFile: ['cat'], writeFileSizeLimit: 1_000_000, readFileSizeLimit: 1_000_000 },
        memoryLimits: DEFAULT_MEMORY_LIMITS,
        stickerPacks: makeStubStickerPackService(),
        createDriver: (_ref, scope) => createLlmDriver({ endpoint, ...scope }),
        logger,
      },
      stores,
      logger,
    });
    cleanups.push(() => controller.dispose());
    await controller.rehydrateOnStart();

    // Event 1 triggers a Primary turn that will fail while Event 2 arrives concurrently.
    const ev1Payload = makeEvent({ type: 'task_completed', taskId: 1, taskType: 'bash', finalSummary: 'first' });
    const { id: ev1 } = stores.events.persistEvent(ev1Payload);
    controller.handleEvent(ev1, ev1Payload);

    await enteredPromise;

    // Event 2 arrives in DB BEFORE Event 1's failure settles.
    const ev2Payload = makeEvent({ type: 'task_completed', taskId: 2, taskType: 'bash', finalSummary: 'second' });
    const { id: ev2 } = stores.events.persistEvent(ev2Payload);
    controller.handleEvent(ev2, ev2Payload);

    failFirstTurn = false;
    releaseFirstRequest();

    // Event 2 MUST NOT be swallowed by Event 1's failure latch: controller processes Event 2 once and stops.
    await vi.waitFor(() => expect(requestCount).toBe(2), { timeout: 2_000 });
    await vi.waitFor(() => expect(stores.window.load().lastProcessedEventId).toBe(ev2), { timeout: 2_000 });
    await new Promise(r => setTimeout(r, 120));
    expect(requestCount).toBe(2);
  });

  it('broadcasts user memory updates across chats on next message and injects chat memory only at new window start', () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const storesA = createChatStores(db, '-1001');
    const storesB = createChatStores(db, '-1002');

    const stubEndpoint: OpenAiResponsesEndpoint = {
      apiFormat: 'responses',
      apiBaseUrl: 'http://127.0.0.1:1/v1',
      apiKey: 'k',
      model: 'gpt-test',
    };
    const makeEnv = (chatId: string, stores: ReturnType<typeof createChatStores>): ChatEnv => ({
      chatId,
      config: {
        primary: { kind: 'llm', key: 'primary', endpoint: stubEndpoint },
        systemFiles: [],
        sendTypingAction: false,
        blockedUserIds: new Set(),
        operatorUserIds: new Set(),
        debounce: { initialDelayMs: 20, typingExtendMs: 20, maxDelayMs: 40 },
        compaction: { maxContextTokens: 100_000, keepMinMessages: 10, keepMaxMessages: 30, keepMaxTokens: 24_000 },
        probe: { model: stubEndpoint },
        maxAnimationFrames: 5,
        tools: { banSpammer: false },
      },
      services: {
        platform: {
          channelName: 'telegram',
          botUserId: 'bot-1',
          botUsername: 'mybot',
          start: async () => {},
          stop: async () => {},
          sendMessage: vi.fn(async () => ({ messageId: '1', date: 1 })),
          sendSticker: vi.fn(async () => ({ messageId: '2', date: 1 })),
          setMessageReaction: vi.fn(async () => {}),
          sendTypingAction: vi.fn(async () => {}),
          setTypingPolling: vi.fn(),
          downloadMessageMedia: vi.fn(async () => undefined),
          banSpammer: vi.fn(async () => ({ status: 'rejected' as const, reason: 'disabled_chat' as const })),
        },
        runtime: { shell: ['/bin/bash', '-c'], writeFile: ['tee'], readFile: ['cat'], writeFileSizeLimit: 1_000_000, readFileSizeLimit: 1_000_000 },
        memoryLimits: DEFAULT_MEMORY_LIMITS,
        stickerPacks: makeStubStickerPackService(),
        createDriver: (_ref, scope) => createLlmDriver({ endpoint: stubEndpoint, ...scope }),
        logger,
      },
      stores,
      logger,
    });

    const envA = makeEnv('-1001', storesA);
    const envB = makeEnv('-1002', storesB);

    // Alice speaks in Chat B before any memory exists
    storesB.events.persistEvent(makeEvent({
      type: 'message',
      messageId: 'b1',
      sender: alice,
      plainText: 'hello B',
      content: [{ type: 'text', text: 'hello B' }],
      attachments: [],
    }));

    // Chat A updates Alice's cross-chat memory and Chat A's group memory
    storesA.events.persistEvent(makeEvent({
      type: 'message',
      messageId: 'a1',
      sender: alice,
      plainText: 'i moved to Osaka',
      content: [{ type: 'text', text: 'i moved to Osaka' }],
      attachments: [],
    }));
    storesA.memories.saveUser(alice.id, '[2026-12-16] Lives in Osaka');
    storesA.memories.saveChat('[2026-12-16] Group A is about distributed systems');
    const { id: aToolId } = storesA.events.persistEvent(makeEvent({
      type: 'tool_call',
      callId: 't1',
      name: 'edit_memory',
      args: '{"target":"chat","action":"append"}',
    }));

    // Next time Alice speaks in Chat B, Chat B sees <user-updated><memory ...> automatically
    storesB.events.persistEvent(makeEvent({
      type: 'message',
      messageId: 'b2',
      sender: alice,
      plainText: 'back in B',
      content: [{ type: 'text', text: 'back in B' }],
      attachments: [],
    }));
    const promptB = flattenPromptEnvelope(renderChatWindowPrompt(envB, reduceChatWindow({ env: envB, cursorEventId: 0 })))
      .map(p => (p.kind === 'text' ? p.text : ''))
      .join('');
    expect(promptB).toContain('<user-updated uid="u1"');
    expect(promptB).toContain('<memory chars="27" max-chars="2000">\n[2026-12-16] Lives in Osaka\n</memory>');
    expect(promptB).not.toContain('distributed systems');

    // Chat A's current window (cursor 0) does NOT mutate <chat-profile> mid-window, while new window after aToolId loads it
    const promptABefore = flattenPromptEnvelope(renderChatWindowPrompt(envA, reduceChatWindow({ env: envA, cursorEventId: 0 })))
      .map(p => (p.kind === 'text' ? p.text : ''))
      .join('');
    expect(promptABefore).not.toContain('<chat-profile>');

    const promptAAfter = flattenPromptEnvelope(renderChatWindowPrompt(envA, reduceChatWindow({ env: envA, cursorEventId: aToolId + 1 })))
      .map(p => (p.kind === 'text' ? p.text : ''))
      .join('');
    expect(promptAAfter).toContain('<chat-profile>\n<memory chars="49" max-chars="8000">\n[2026-12-16] Group A is about distributed systems\n</memory>\n</chat-profile>');
  });

  it('evaluates Probe v2 and Send Guard pure-binary decision policies deterministically across edge cases', () => {
    const makeProbeAnswers = (overrides: Partial<Record<string, DecisionAnswer>> = {}): Map<string, DecisionAnswer> => {
      const base: Record<string, DecisionAnswer> = {
        directly_engaged: { type: 'predicate', name: 'directly_engaged', probability: 0.01 },
        chatbot_reply_expected: { type: 'predicate', name: 'chatbot_reply_expected', probability: 0.01 },
        directed_to_other_person: { type: 'predicate', name: 'directed_to_other_person', probability: 0.1 },
        should_stay_silent: { type: 'predicate', name: 'should_stay_silent', probability: 0.05 },
        sticker_cue: { type: 'predicate', name: 'sticker_cue', probability: 0.01 },
        should_echo: { type: 'predicate', name: 'should_echo', probability: 0.01 },
      };
      return new Map(Object.entries({ ...base, ...overrides }) as Array<[string, DecisionAnswer]>);
    };

    // Directly engaged and not vetoed -> act
    expect(evaluateProbeDecisions(makeProbeAnswers({
      directly_engaged: { type: 'predicate', name: 'directly_engaged', probability: 0.92 },
    }), { hasModeration: false }).decision).toBe('act');

    // Implicit reply expectation above threshold -> act
    expect(evaluateProbeDecisions(makeProbeAnswers({
      chatbot_reply_expected: { type: 'predicate', name: 'chatbot_reply_expected', probability: 0.12 },
    }), { hasModeration: false }).decision).toBe('act');

    // Directed exclusively to another human or bot vetoes conversational triggers when expectation is low
    const otherVeto = evaluateProbeDecisions(makeProbeAnswers({
      directly_engaged: { type: 'predicate', name: 'directly_engaged', probability: 0.85 },
      chatbot_reply_expected: { type: 'predicate', name: 'chatbot_reply_expected', probability: 0.25 },
      directed_to_other_person: { type: 'predicate', name: 'directed_to_other_person', probability: 0.94 },
    }), { hasModeration: false });
    expect(otherVeto.decision).toBe('no_action');
    expect(otherVeto.reason).toContain('Directed to other person');

    // High-confidence unanswered direct engagement overrides directed_to_other_person (e.g., quoting another user while @-mentioning the bot, or parallel chatter arriving right after a mention)
    const strongDirectOverridesOther = evaluateProbeDecisions(makeProbeAnswers({
      directly_engaged: { type: 'predicate', name: 'directly_engaged', probability: 0.99 },
      chatbot_reply_expected: { type: 'predicate', name: 'chatbot_reply_expected', probability: 0.96 },
      directed_to_other_person: { type: 'predicate', name: 'directed_to_other_person', probability: 0.99 },
    }), { hasModeration: false });
    expect(strongDirectOverridesOther.decision).toBe('act');
    expect(strongDirectOverridesOther.reason).toContain('directly engaged');

    // Hard stay-silent veto still overrides non-@-mention strong direct engagement
    const silentOverridesStrongDirect = evaluateProbeDecisions(makeProbeAnswers({
      directly_engaged: { type: 'predicate', name: 'directly_engaged', probability: 0.99 },
      chatbot_reply_expected: { type: 'predicate', name: 'chatbot_reply_expected', probability: 0.96 },
      should_stay_silent: { type: 'predicate', name: 'should_stay_silent', probability: 0.92 },
    }), { hasModeration: false });
    expect(silentOverridesStrongDirect.decision).toBe('no_action');
    expect(silentOverridesStrongDirect.reason).toContain('Stay-silent veto');

    // Direct @-mention bypasses stay-silent veto so ambient silence rules never mute explicit mentions
    const directMentionBypassesSilent = evaluateProbeDecisions(makeProbeAnswers({
      directly_engaged: { type: 'predicate', name: 'directly_engaged', probability: 0.92 },
      chatbot_reply_expected: { type: 'predicate', name: 'chatbot_reply_expected', probability: 0.93 },
      should_stay_silent: { type: 'predicate', name: 'should_stay_silent', probability: 0.92 },
    }), { hasModeration: false, directBotMention: true });
    expect(directMentionBypassesSilent.decision).toBe('act');
    expect(directMentionBypassesSilent.reason).toContain('mention=true');

    // Stay-silent veto overrides conversational triggers, while spam moderation still triggers silent cleanup
    const silentSpam = evaluateProbeDecisions(makeProbeAnswers({
      directly_engaged: { type: 'predicate', name: 'directly_engaged', probability: 0.9 },
      should_stay_silent: { type: 'predicate', name: 'should_stay_silent', probability: 0.92 },
      sticker_cue: { type: 'predicate', name: 'sticker_cue', probability: 0.95 },
      spam_moderation_needed: { type: 'predicate', name: 'spam_moderation_needed', probability: 0.96 },
    }), { hasModeration: true });
    expect(silentSpam.decision).toBe('act');
    expect(silentSpam.encourageSticker).toBeUndefined();
    expect(silentSpam.reason).toContain('silent ban_spammer cleanup only');

    // Active conversational turn with concrete sticker cue sets advisory encourageSticker
    const playfulCue = evaluateProbeDecisions(makeProbeAnswers({
      directly_engaged: { type: 'predicate', name: 'directly_engaged', probability: 0.88 },
      sticker_cue: { type: 'predicate', name: 'sticker_cue', probability: 0.72 },
    }), { hasModeration: false });
    expect(playfulCue.decision).toBe('act');
    expect(playfulCue.encourageSticker).toBe(true);

    // Sticker cue never wakes Primary on its own when no conversational trigger fires
    const stickerOnlyNoAct = evaluateProbeDecisions(makeProbeAnswers({
      sticker_cue: { type: 'predicate', name: 'sticker_cue', probability: 0.99 },
    }), { hasModeration: false });
    expect(stickerOnlyNoAct.decision).toBe('no_action');
    expect(stickerOnlyNoAct.encourageSticker).toBeUndefined();

    // should_echo triggers act standalone at the calibrated 0.15 threshold and sets encourageEcho when not vetoed
    const echoStandalone = evaluateProbeDecisions(makeProbeAnswers({
      should_echo: { type: 'predicate', name: 'should_echo', probability: 0.18 },
    }), { hasModeration: false });
    expect(echoStandalone.decision).toBe('act');
    expect(echoStandalone.encourageEcho).toBe(true);
    expect(echoStandalone.reason).toContain('group echo moment');

    const echoBelowThreshold = evaluateProbeDecisions(makeProbeAnswers({
      should_echo: { type: 'predicate', name: 'should_echo', probability: 0.10 },
    }), { hasModeration: false });
    expect(echoBelowThreshold.decision).toBe('no_action');
    expect(echoBelowThreshold.encourageEcho).toBeUndefined();

    // should_echo still obeys stay_silent, directed_to_other_person, and spam-moderation vetoes
    const echoBlockedSilent = evaluateProbeDecisions(makeProbeAnswers({
      should_echo: { type: 'predicate', name: 'should_echo', probability: 0.95 },
      should_stay_silent: { type: 'predicate', name: 'should_stay_silent', probability: 0.92 },
    }), { hasModeration: false });
    expect(echoBlockedSilent.decision).toBe('no_action');
    expect(echoBlockedSilent.encourageEcho).toBeUndefined();

    const echoBlockedOther = evaluateProbeDecisions(makeProbeAnswers({
      should_echo: { type: 'predicate', name: 'should_echo', probability: 0.95 },
      directed_to_other_person: { type: 'predicate', name: 'directed_to_other_person', probability: 0.92 },
    }), { hasModeration: false });
    expect(echoBlockedOther.decision).toBe('no_action');
    expect(echoBlockedOther.encourageEcho).toBeUndefined();

    const echoBlockedSpam = evaluateProbeDecisions(makeProbeAnswers({
      should_echo: { type: 'predicate', name: 'should_echo', probability: 0.95 },
      spam_moderation_needed: { type: 'predicate', name: 'spam_moderation_needed', probability: 0.96 },
    }), { hasModeration: true });
    expect(echoBlockedSpam.decision).toBe('act');
    expect(echoBlockedSpam.encourageEcho).toBeUndefined();
    expect(echoBlockedSpam.reason).toContain('silent ban_spammer cleanup only');

    // Refusal defaults safely to no_action
    expect(evaluateProbeDecisions(makeProbeAnswers({
      should_stay_silent: { type: 'refusal', name: 'should_stay_silent', reason: 'safety' },
    }), { hasModeration: false }).decision).toBe('no_action');

    // Send guard JSON parsing & pure-binary decision evaluation
    expect(parseSendGuardJsonResponse('```json\n{"allow": false, "reason": "Too robotic", "suggestion": "Be brief"}\n```'))
      .toEqual({ allow: false, reason: 'Too robotic', suggestion: 'Be brief' });
    expect(parseSendGuardJsonResponse('{"allow": true}')).toEqual({ allow: true });

    // Deterministic send-guard pre-checks (zero-latency format/leak defense)
    expect(checkSendGuardDeterministic({ text: '手滑多套了一层转义，换行到聊天里就成了字面量 \\n。下次换 &lt;br&gt;' })).toBeNull();
    expect(checkSendGuardDeterministic({ text: '先跑 <code>codex debug models --bundled</code> 看一下' })).toBeNull();
    expect(checkSendGuardDeterministic({ text: '看 <code>/sys/devices/system/cpu/cpu0/online</code>' })).toBeNull();
    expect(checkSendGuardDeterministic({ text: '<b>正常粗体</b>\n第二行' })).toBeNull();

    const detLiteralNl = checkSendGuardDeterministic({ text: '光速封顶。\\n真能超光速传信的话' });
    expect(detLiteralNl?.allow).toBe(false);
    const detRawMd = checkSendGuardDeterministic({ text: '建议 **买总成屏** 再试试' });
    expect(detRawMd?.allow).toBe(false);
    const detLeakTag = checkSendGuardDeterministic({ text: '<in-reply-to id="1" sender="A">hi</in-reply-to>' });
    expect(detLeakTag?.allow).toBe(false);
    const detLocalPath = checkSendGuardDeterministic({ text: '我存在 /root/workspace/out.png 里了' });
    expect(detLocalPath?.allow).toBe(false);

    const makeGuardAnswers = (overrides: Partial<Record<string, number>> = {}): Map<string, DecisionAnswer> => {
      const defaults: Record<string, number> = {
        prohibited_or_unsafe_content: 0.01,
        defensive_writing_or_hedging: 0.05,
        ai_assistant_tone_or_cliches: 0.08,
        unsolicited_wall_of_text: 0.03,
        unsolicited_nitpick_or_correction: 0.04,
        redundant_or_turn_stealing: 0.06,
      };
      return new Map(Object.entries({ ...defaults, ...overrides }).map(
        ([name, probability]) => [name, { type: 'predicate', name, probability: probability ?? 0 } satisfies DecisionAnswer],
      ));
    };

    expect(evaluateSendGuardDecisions(makeGuardAnswers())).toEqual({ allow: true });

    const guardDefensive = evaluateSendGuardDecisions(makeGuardAnswers({
      defensive_writing_or_hedging: 0.88,
    }));
    expect(guardDefensive.allow).toBe(false);
    if (!guardDefensive.allow) {
      expect(guardDefensive.reason).toContain('defensive writing');
      expect(guardDefensive.suggestion).toContain('Keep the substantive information');
    }

    const guardWall = evaluateSendGuardDecisions(makeGuardAnswers({
      unsolicited_wall_of_text: 0.82,
    }));
    expect(guardWall.allow).toBe(false);
    if (!guardWall.allow) expect(guardWall.reason).toContain('wall of text');

    const guardNitpick = evaluateSendGuardDecisions(makeGuardAnswers({
      unsolicited_nitpick_or_correction: 0.85,
    }));
    expect(guardNitpick.allow).toBe(false);
    if (!guardNitpick.allow) {
      expect(guardNitpick.reason).toContain('unsolicited nitpicking');
      expect(guardNitpick.suggestion).toContain('sharing/chatting');
    }

    const guardRedundant = evaluateSendGuardDecisions(makeGuardAnswers({
      redundant_or_turn_stealing: 0.81,
    }));
    expect(guardRedundant.allow).toBe(false);
    if (!guardRedundant.allow) {
      expect(guardRedundant.reason).toContain('redundant or turn-stealing');
      expect(guardRedundant.suggestion).toContain('reply_to');
    }

    // Editing an existing message skips redundant_or_turn_stealing while keeping safety/tone checks.
    expect(evaluateSendGuardDecisions(makeGuardAnswers({
      redundant_or_turn_stealing: 0.95,
    }), undefined, { isEdit: true })).toEqual({ allow: true });
    expect(evaluateSendGuardDecisions(makeGuardAnswers({
      redundant_or_turn_stealing: 0.95,
      defensive_writing_or_hedging: 0.90,
    }), undefined, { isEdit: true }).allow).toBe(false);
  });

  it('runs Decisions Probe v2 and Send Guard end-to-end inside ChatController with per-turn rejection cap', async () => {
    let primaryStep = 0;
    let guardCalls = 0;
    const mock = await startMockLlm((body, _idx, url) => {
      if (url === '/v1/decisions' && body.prompt_cache_key === '-1001:probe') {
        return {
          model: 'gpt-6-luna',
          answers: [
            { type: 'predicate', name: 'directly_engaged', probability: 0.96 },
            { type: 'predicate', name: 'chatbot_reply_expected', probability: 0.85 },
            { type: 'predicate', name: 'directed_to_other_person', probability: 0.02 },
            { type: 'predicate', name: 'should_stay_silent', probability: 0.02 },
            { type: 'predicate', name: 'sticker_cue', probability: 0.05 },
            { type: 'predicate', name: 'should_echo', probability: 0.01 },
          ],
          usage: { input_tokens: 100, output_tokens: 0 },
        };
      }
      if (url === '/v1/decisions' && body.prompt_cache_key === '-1001:send-guard') {
        guardCalls++;
        return {
          model: 'gpt-6-luna',
          answers: [
            { type: 'predicate', name: 'prohibited_or_unsafe_content', probability: 0.01 },
            { type: 'predicate', name: 'defensive_writing_or_hedging', probability: 0.05 },
            { type: 'predicate', name: 'ai_assistant_tone_or_cliches', probability: 0.9 },
            { type: 'predicate', name: 'unsolicited_wall_of_text', probability: 0.05 },
            { type: 'predicate', name: 'unsolicited_nitpick_or_correction', probability: 0.04 },
            { type: 'predicate', name: 'redundant_or_turn_stealing', probability: 0.05 },
          ],
          usage: { input_tokens: 110, output_tokens: 0 },
        };
      }
      primaryStep++;
      if (primaryStep === 1) {
        return {
          id: 'resp_1',
          object: 'response',
          status: 'completed',
          output: [{ type: 'function_call', id: 'fc1', call_id: 'c1', name: 'send_message', arguments: '{"text":"Certainly! Here is my formal reply."}' }],
          usage: { input_tokens: 120, output_tokens: 15, total_tokens: 135 },
        };
      }
      if (primaryStep === 2) {
        return {
          id: 'resp_2',
          object: 'response',
          status: 'completed',
          output: [{ type: 'function_call', id: 'fc2', call_id: 'c2', name: 'send_message', arguments: '{"text":"行，我看看"}' }],
          usage: { input_tokens: 140, output_tokens: 10, total_tokens: 150 },
        };
      }
      return {
        id: 'resp_3',
        object: 'response',
        status: 'completed',
        output: [{ type: 'message', id: 'm3', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '', annotations: [] }] }],
        usage: { input_tokens: 150, output_tokens: 2, total_tokens: 152 },
      };
    });
    cleanups.push(mock.close);

    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const stores = createChatStores(db, '-1001');

    const sentTexts: string[] = [];
    const primaryEndpoint: OpenAiResponsesEndpoint = {
      apiFormat: 'responses',
      apiBaseUrl: `${mock.baseUrl}/v1`,
      apiKey: 'k',
      model: 'gpt-main',
    };
    const decisionEndpoint: OpenAiDecisionsEndpoint = {
      apiFormat: 'decisions',
      apiBaseUrl: `${mock.baseUrl}/v1`,
      apiKey: 'k',
      model: 'gpt-6-luna-decisions',
      enablePromptCacheKey: true,
    };

    const env: ChatEnv = {
      chatId: '-1001',
      config: {
        primary: { kind: 'llm', key: 'primary', endpoint: primaryEndpoint },
        systemFiles: [],
        sendTypingAction: false,
        blockedUserIds: new Set(),
        operatorUserIds: new Set(),
        debounce: { initialDelayMs: 5, typingExtendMs: 5, maxDelayMs: 20 },
        compaction: { maxContextTokens: 100_000, keepMinMessages: 5, keepMaxMessages: 10, keepMaxTokens: 4_000 },
        probe: { model: decisionEndpoint },
        sendGuard: { model: decisionEndpoint, maxRejectionsPerTurn: 1 },
        maxAnimationFrames: 5,
        tools: { banSpammer: false },
      },
      services: {
        platform: {
          channelName: 'telegram',
          botUserId: 'bot-1',
          botUsername: 'mybot',
          start: async () => {},
          stop: async () => {},
          sendMessage: vi.fn(async (_cid, text) => {
            sentTexts.push(text);
            return { messageId: String(100 + sentTexts.length), date: 1 };
          }),
          sendSticker: vi.fn(async () => ({ messageId: '200', date: 1 })),
          setMessageReaction: vi.fn(async () => {}),
          sendTypingAction: vi.fn(async () => {}),
          setTypingPolling: vi.fn(),
          downloadMessageMedia: vi.fn(async () => undefined),
          banSpammer: vi.fn(async () => ({ status: 'rejected' as const, reason: 'disabled_chat' as const })),
        },
        runtime: { shell: ['/bin/bash', '-c'], writeFile: ['tee'], readFile: ['cat'], writeFileSizeLimit: 1_000_000, readFileSizeLimit: 1_000_000 },
        memoryLimits: DEFAULT_MEMORY_LIMITS,
        stickerPacks: makeStubStickerPackService(),
        createDriver: (_ref, scope) => createLlmDriver({ endpoint: primaryEndpoint, ...scope }),
        logger,
      },
      stores,
      logger,
    };

    const controller = createChatController(env);
    cleanups.push(() => controller.dispose());
    await controller.rehydrateOnStart();

    const ev = makeEvent({
      type: 'message',
      messageId: 'm1',
      sender: alice,
      plainText: '@mybot help me check this',
      content: [{ type: 'text', text: '@mybot help me check this' }],
      attachments: [],
    });
    const { id } = stores.events.persistEvent(ev);
    controller.handleEvent(id, ev);

    await vi.waitFor(() => expect(sentTexts).toEqual(['行，我看看']), { timeout: 3_000 });
    // First send was blocked by Decisions send guard (maxRejectionsPerTurn=1),
    // second send bypassed guard cap and succeeded without a second guard API call.
    expect(guardCalls).toBe(1);
    expect(mock.urls.filter(u => u === '/v1/decisions')).toHaveLength(2);
  });

  it('does not advance lastProcessedEventId on /status or /compact so unread messages remain unprocessed', async () => {
    const mock = await startMockLlm(() => ({
      id: 'resp_compact',
      object: 'response',
      status: 'completed',
      output: [{ type: 'message', id: 'mc1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Compacted summary.', annotations: [] }] }],
      usage: { input_tokens: 50, output_tokens: 10, total_tokens: 60 },
    }));
    cleanups.push(mock.close);

    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const stores = createChatStores(db, '-1001');

    const sentReplies: string[] = [];
    const primaryEndpoint: OpenAiResponsesEndpoint = {
      apiFormat: 'responses',
      apiBaseUrl: `${mock.baseUrl}/v1`,
      apiKey: 'k',
      model: 'gpt-main',
    };
    const env: ChatEnv = {
      chatId: '-1001',
      config: {
        primary: { kind: 'llm', key: 'primary', endpoint: primaryEndpoint },
        systemFiles: [],
        sendTypingAction: false,
        blockedUserIds: new Set(),
        operatorUserIds: new Set(['op-1']),
        debounce: { initialDelayMs: 60_000, typingExtendMs: 60_000, maxDelayMs: 60_000 },
        compaction: { maxContextTokens: 100_000, keepMinMessages: 5, keepMaxMessages: 10, keepMaxTokens: 4_000 },
        probe: { model: primaryEndpoint },
        maxAnimationFrames: 5,
        tools: { banSpammer: false },
      },
      services: {
        platform: {
          channelName: 'telegram',
          botUserId: 'bot-1',
          botUsername: 'mybot',
          start: async () => {},
          stop: async () => {},
          sendMessage: vi.fn(async (_cid, text) => {
            sentReplies.push(text);
            return { messageId: String(100 + sentReplies.length), date: 1 };
          }),
          sendSticker: vi.fn(async () => ({ messageId: '200', date: 1 })),
          setMessageReaction: vi.fn(async () => {}),
          sendTypingAction: vi.fn(async () => {}),
          setTypingPolling: vi.fn(),
          downloadMessageMedia: vi.fn(async () => undefined),
          banSpammer: vi.fn(async () => ({ status: 'rejected' as const, reason: 'disabled_chat' as const })),
        },
        runtime: { shell: ['/bin/bash', '-c'], writeFile: ['tee'], readFile: ['cat'], writeFileSizeLimit: 1_000_000, readFileSizeLimit: 1_000_000 },
        memoryLimits: DEFAULT_MEMORY_LIMITS,
        stickerPacks: makeStubStickerPackService(),
        createDriver: (_ref, scope) => createLlmDriver({ endpoint: primaryEndpoint, ...scope }),
        logger,
      },
      stores,
      logger,
    };

    const controller = createChatController(env);
    cleanups.push(() => controller.dispose());
    await controller.rehydrateOnStart();

    const unreadMsg = makeEvent({
      type: 'message',
      messageId: 'u1',
      sender: alice,
      plainText: 'unread question before status',
      content: [{ type: 'text', text: 'unread question before status' }],
      attachments: [],
    });
    const { id: unreadId } = stores.events.persistEvent(unreadMsg);
    controller.handleEvent(unreadId, unreadMsg);

    const statusCmd = makeEvent({
      type: 'message',
      messageId: 'cmd1',
      sender: { id: 'op-1', displayName: 'Op', isBot: false },
      plainText: '/status',
      content: [{ type: 'text', text: '/status' }],
      attachments: [],
    });
    const { id: statusId } = stores.events.persistEvent(statusCmd);
    controller.handleEvent(statusId, statusCmd);

    await vi.waitFor(() => expect(sentReplies.some(r => r.includes('<b>Status</b>'))).toBe(true), { timeout: 3_000 });
    expect(stores.window.load().lastProcessedEventId).toBe(0);

    const compactCmd = makeEvent({
      type: 'message',
      messageId: 'cmd2',
      sender: { id: 'op-1', displayName: 'Op', isBot: false },
      plainText: '/compact',
      content: [{ type: 'text', text: '/compact' }],
      attachments: [],
    });
    const { id: compactId } = stores.events.persistEvent(compactCmd);
    controller.handleEvent(compactId, compactCmd);

    await vi.waitFor(() => expect(sentReplies.some(r => r.includes('Context compaction complete.'))).toBe(true), { timeout: 3_000 });
    expect(sentReplies.some(r => r.includes('Compacting conversation context.'))).toBe(true);
    expect(stores.window.load().lastProcessedEventId).toBe(0);
  });

  it('catches up oversized cold backlogs in durable prefix batches before Probe (zero describeImage) and compacts independently on silent events', async () => {
    // 1. Verify album-preserving cold prefix slicing & overflow cut resolution.
    const albumEvents: StoredChatEvent[] = [
      { id: 1, event: makeEvent({ type: 'message', messageId: '1', sender: alice, plainText: 'a'.repeat(400), content: [{ type: 'text', text: 'a'.repeat(400) }], attachments: [], mediaGroupId: 'alb1' }) },
      { id: 2, event: makeEvent({ type: 'message', messageId: '2', sender: alice, plainText: 'b'.repeat(400), content: [{ type: 'text', text: 'b'.repeat(400) }], attachments: [], mediaGroupId: 'alb1' }) },
      { id: 3, event: makeEvent({ type: 'message', messageId: '3', sender: alice, plainText: 'c'.repeat(400), content: [{ type: 'text', text: 'c'.repeat(400) }], attachments: [] }) },
      { id: 4, event: makeEvent({ type: 'message', messageId: '4', sender: alice, plainText: 'd'.repeat(400), content: [{ type: 'text', text: 'd'.repeat(400) }], attachments: [] }) },
    ];
    const prefix = selectColdCompactionPrefix(albumEvents, 200);
    // First album exceeds 200-token budget across events 1+2, so cut lands right after the album (index 2).
    expect(prefix.count).toBe(2);
    // Single album can still split on forced overflow halving when retreating to 0 is impossible.
    expect(prefix.resolveCut(1)).toBe(1);

    const prefixLarger = selectColdCompactionPrefix(albumEvents, 450);
    expect(prefixLarger.count).toBe(3);
    expect(prefixLarger.resolveCut(2)).toBe(2);

    // 2. End-to-end controller backlog catch-up:
    //    - 25 backlog messages with thumbnails (blob persisted)
    //    - Primary has unlimited images; Probe has maxCount: 2
    //    - maxContextTokens = 28_000 so cold backlog triggers multi-batch compaction BEFORE Probe
    let compactCalls = 0;
    let probeCalls = 0;
    const callOrder: string[] = [];
    const mock = await startMockLlm((_body, _idx, url) => {
      if (url === '/v1/decisions') {
        probeCalls += 1;
        callOrder.push(`probe:${probeCalls}`);
        return {
          model: 'gpt-6-luna',
          answers: [
            { type: 'predicate', name: 'directly_engaged', probability: 0.01 },
            { type: 'predicate', name: 'chatbot_reply_expected', probability: 0.02 },
            { type: 'predicate', name: 'directed_to_other_person', probability: 0.01 },
            { type: 'predicate', name: 'should_stay_silent', probability: 0.01 },
            { type: 'predicate', name: 'sticker_cue', probability: 0.01 },
            { type: 'predicate', name: 'should_echo', probability: 0.01 },
          ],
          usage: { input_tokens: 1500, output_tokens: 0 },
        };
      }
      compactCalls += 1;
      callOrder.push(`compact:${compactCalls}`);
      return {
        id: `resp_c_${compactCalls}`,
        object: 'response',
        status: 'completed',
        output: [{ type: 'message', id: `mc_${compactCalls}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: `Batch summary #${compactCalls}`, annotations: [] }] }],
        usage: { input_tokens: 5000, output_tokens: 30, total_tokens: 5030 },
      };
    });
    cleanups.push(mock.close);

    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const stores = createChatStores(db, '-1001');

    const fakeBlob = Buffer.from([
      0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
      0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
      0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
      0xDE, 0x00, 0x00, 0x00, 0x0C, 0x49, 0x44, 0x41,
      0x54, 0x08, 0xD7, 0x63, 0xF8, 0xCF, 0xC0, 0x00,
      0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xDD, 0x8D,
      0xB0, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E,
      0x44, 0xAE, 0x42, 0x60, 0x82,
    ]);
    const thumbHash = stores.persistMediaBlob(fakeBlob);

    for (let i = 1; i <= 25; i++) {
      // Every message ~4,500 chars (~1,250 tokens) + 1 photo (320 tokens) -> 25 msgs ~40k tokens;
      // keeping last 2 msgs leaves ~23 evicted msgs (~36k tokens) > 60% of 30k (18k) -> >= 2 cold batches.
      const body = `msg-${i} ${'hello world '.repeat(350)}`;
      stores.events.persistEvent({
        receivedAtMs: 1_700_000_000_000 + i * 1_000,
        timestampSec: 1_700_000_000 + i,
        utcOffsetMin: 0,
        payload: {
          type: 'message',
          messageId: String(i),
          sender: alice,
          plainText: body,
          content: [{ type: 'text', text: body }],
          attachments: [{ type: 'photo', thumbnailHash: thumbHash }],
        },
      });
    }

    const describeImage = vi.fn(async () => 'should not run on evicted backlog');
    const primaryEndpoint: OpenAiResponsesEndpoint = {
      apiFormat: 'responses',
      apiBaseUrl: `${mock.baseUrl}/v1`,
      apiKey: 'k',
      model: 'gpt-main',
    };
    const decisionEndpoint: OpenAiDecisionsEndpoint = {
      apiFormat: 'decisions',
      apiBaseUrl: `${mock.baseUrl}/v1`,
      apiKey: 'k',
      model: 'gpt-6-luna-decisions',
      images: { maxCount: 2, format: 'jpeg', quality: 80 },
    };

    const env: ChatEnv = {
      chatId: '-1001',
      config: {
        primary: { kind: 'llm', key: 'primary', endpoint: primaryEndpoint },
        systemFiles: [],
        sendTypingAction: false,
        blockedUserIds: new Set(),
        operatorUserIds: new Set(),
        debounce: { initialDelayMs: 5, typingExtendMs: 5, maxDelayMs: 20 },
        compaction: { maxContextTokens: 30_000, keepMinMessages: 2, keepMaxMessages: 2, keepMaxTokens: 4_000 },
        probe: { model: decisionEndpoint },
        maxAnimationFrames: 5,
        tools: { banSpammer: false },
      },
      services: {
        platform: {
          channelName: 'telegram',
          botUserId: 'bot-1',
          botUsername: 'mybot',
          start: async () => {},
          stop: async () => {},
          sendMessage: vi.fn(async () => ({ messageId: '999', date: 1 })),
          sendSticker: vi.fn(async () => ({ messageId: '998', date: 1 })),
          setMessageReaction: vi.fn(async () => {}),
          sendTypingAction: vi.fn(async () => {}),
          setTypingPolling: vi.fn(),
          downloadMessageMedia: vi.fn(async () => undefined),
          banSpammer: vi.fn(async () => ({ status: 'rejected' as const, reason: 'disabled_chat' as const })),
        },
        runtime: { shell: ['/bin/bash', '-c'], writeFile: ['tee'], readFile: ['cat'], writeFileSizeLimit: 1_000_000, readFileSizeLimit: 1_000_000 },
        memoryLimits: DEFAULT_MEMORY_LIMITS,
        stickerPacks: makeStubStickerPackService(),
        createDriver: (_ref, scope) => createLlmDriver({ endpoint: primaryEndpoint, ...scope }),
        logger,
      },
      stores,
      describeImage,
      logger,
    };

    const controller = createChatController(env);
    cleanups.push(() => controller.dispose());
    await controller.rehydrateOnStart();

    await vi.waitFor(() => expect(probeCalls).toBe(1), { timeout: 5_000 });
    // Multiple durable cold compaction batches completed BEFORE Probe ran once.
    expect(compactCalls).toBeGreaterThanOrEqual(2);
    expect(callOrder.at(-1)).toBe('probe:1');
    // Probe only saw the 2 kept tail messages (<= maxCount: 2), so zero image-to-text calls ran.
    expect(describeImage).not.toHaveBeenCalled();
    expect(stores.window.load().windowEpochId).toBe(1 + compactCalls);

    // 3. Independent compaction triggered purely by silent events (Probe never invoked).
    const compactBeforeSilent = compactCalls;
    const probeBeforeSilent = probeCalls;
    for (let i = 26; i <= 45; i++) {
      const ev = makeEvent({
        type: 'message',
        messageId: String(i),
        sender: botUser,
        isSelfSent: true,
        plainText: 'silent echo '.repeat(350),
        content: [{ type: 'text', text: 'silent echo '.repeat(350) }],
        attachments: [],
      });
      const { id } = stores.events.persistEvent(ev);
      controller.handleEvent(id, ev);
    }

    await vi.waitFor(() => expect(compactCalls).toBeGreaterThan(compactBeforeSilent), { timeout: 5_000 });
    expect(probeCalls).toBe(probeBeforeSilent);
  });

  it('executes freeform codemode exec via OpenAI Responses custom_tool_call and clears codemode_store on /clear', async () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const stores = createChatStores(db, '-1001');

    let primaryStep = 0;
    const timeline: string[] = [];
    const mock = await startMockLlm((body, idx) => {
      if (idx === 1) {
        return {
          id: 'resp_probe',
          object: 'response',
          status: 'completed',
          output: [{ type: 'message', id: 'mp', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '{"act":true,"reason":"direct question"}', annotations: [] }] }],
          usage: { input_tokens: 40, output_tokens: 10, total_tokens: 50 },
        };
      }
      primaryStep += 1;
      if (primaryStep === 1) {
        timeline.push('step1');
        const tools = body.tools as Array<Record<string, unknown>>;
        expect(tools.some(t => t.type === 'custom' && t.name === 'exec')).toBe(true);
        return {
          id: 'resp_cm1',
          object: 'response',
          status: 'completed',
          output: [{
            type: 'custom_tool_call',
            id: 'ctc_1',
            call_id: 'call_cm1',
            name: 'exec',
            input: 'const out = await tools.bash({ command: "echo hi-codemode" }); store("k", "v1"); text(out.trim());',
          }],
          usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
        };
      }
      timeline.push('step2');
      const input = body.input as Array<Record<string, unknown>>;
      const customOut = input.find(item => item.type === 'custom_tool_call_output');
      expect(customOut?.call_id).toBe('call_cm1');
      expect(String(customOut?.output)).toContain('hi-codemode');
      return {
        id: 'resp_cm2',
        object: 'response',
        status: 'completed',
        output: [{
          type: 'function_call',
          id: 'fc_cm2',
          call_id: 'call_cm2',
          name: 'send_message',
          arguments: '{"text":"done via exec"}',
        }],
        usage: { input_tokens: 140, output_tokens: 15, total_tokens: 155 },
      };
    });
    cleanups.push(mock.close);

    const endpoint: OpenAiResponsesEndpoint = {
      apiFormat: 'responses',
      apiBaseUrl: `${mock.baseUrl}/v1`,
      apiKey: 'k',
      model: 'gpt-test',
    };
    const sentTexts: string[] = [];
    const controller = createChatController({
      chatId: '-1001',
      config: {
        primary: { kind: 'llm', key: 'primary', endpoint },
        systemFiles: [],
        sendTypingAction: true,
        blockedUserIds: new Set(),
        operatorUserIds: new Set(['u-admin']),
        debounce: { initialDelayMs: 5, typingExtendMs: 5, maxDelayMs: 20 },
        compaction: { maxContextTokens: 100_000, keepMinMessages: 5, keepMaxMessages: 10, keepMaxTokens: 4_000 },
        probe: { model: endpoint },
        maxAnimationFrames: 5,
        tools: { banSpammer: false },
      },
      services: {
        platform: {
          channelName: 'telegram',
          botUserId: 'bot-1',
          botUsername: 'mybot',
          start: async () => {},
          stop: async () => {},
          sendMessage: vi.fn(async (_cid, text) => {
            timeline.push(`send:${text}`);
            sentTexts.push(text);
            return { messageId: String(100 + sentTexts.length), date: 1 };
          }),
          sendSticker: vi.fn(async () => ({ messageId: '200', date: 1 })),
          setMessageReaction: vi.fn(async () => {}),
          sendTypingAction: vi.fn(async () => {
            timeline.push('typing');
          }),
          setTypingPolling: vi.fn(),
          downloadMessageMedia: vi.fn(async () => undefined),
          banSpammer: vi.fn(async () => ({ status: 'rejected' as const, reason: 'disabled_chat' as const })),
        },
        runtime: { shell: ['/bin/bash', '-c'], writeFile: ['tee'], readFile: ['cat'], writeFileSizeLimit: 1_000_000, readFileSizeLimit: 1_000_000 },
        memoryLimits: DEFAULT_MEMORY_LIMITS,
        stickerPacks: makeStubStickerPackService(),
        createDriver: (_ref, scope) => createLlmDriver({ endpoint, ...scope }),
        logger,
      },
      stores,
      logger,
    });
    cleanups.push(() => controller.dispose());
    await controller.rehydrateOnStart();

    const ev = makeEvent({
      type: 'message',
      messageId: 'm1',
      sender: alice,
      plainText: 'run bash in exec',
      content: [{ type: 'text', text: 'run bash in exec' }],
      attachments: [],
    });
    const { id } = stores.events.persistEvent(ev);
    controller.handleEvent(id, ev);

    await vi.waitFor(() => expect(sentTexts).toEqual(['done via exec']), { timeout: 3_000 });
    expect(timeline).toEqual(['step1', 'typing', 'step2', 'send:done via exec']);
    const beforeClearSnap = stores.codemodeStore('primary').openSnapshot();
    expect(beforeClearSnap.get('k')).toBe('v1');
    beforeClearSnap.close();

    // /clear removes primary codemode_store entries.
    const clearEv = makeEvent({
      type: 'message',
      messageId: 'm2',
      sender: admin,
      plainText: '/clear',
      content: [{ type: 'text', text: '/clear' }],
      attachments: [],
    });
    const { id: clearId } = stores.events.persistEvent(clearEv);
    controller.handleEvent(clearId, clearEv);
    await vi.waitFor(() => expect(sentTexts).toHaveLength(2), { timeout: 3_000 });
    const afterClearSnap = stores.codemodeStore('primary').openSnapshot();
    expect(afterClearSnap.get('k')).toBeUndefined();
    afterClearSnap.close();
  });
});
