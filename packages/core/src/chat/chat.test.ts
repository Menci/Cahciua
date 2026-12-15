import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

import { createBackgroundTaskManager } from '@cahciua/agent';
import type { ChatEvent, ChatPlatform, ChatUser, StoredChatEvent } from '@cahciua/contracts';
import { createChatStores, createDatabase, runMigrations } from '@cahciua/db';
import { createLlmDriver } from '@cahciua/llm';
import type { OpenAiResponsesEndpoint } from '@cahciua/llm';
import { createLogg } from '@guiiai/logg';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { isAuthorizedOperator, parseChatSlashCommand } from './commands';
import { selectCompactionBreakpoint } from './compaction-breakpoint';
import { createChatController } from './controller';
import { classifyEventWakeup } from './wakeup';
import type { ChatEnv } from '../env';

const logger = createLogg('chat-test');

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
  handler: (body: Record<string, unknown>, reqIndex: number) => unknown,
): Promise<{ baseUrl: string; requests: Record<string, unknown>[]; close: () => Promise<void> }> => {
  const requests: Record<string, unknown>[] = [];
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      requests.push(parsed);
      const payload = handler(parsed, requests.length);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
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
    expect(classifyEventWakeup(makeEvent({ type: 'agent_message', fromAgentId: 'sa-1', messageType: 'result', content: 'done', final: true }), policy)).toBe('direct_primary');
    expect(classifyEventWakeup(makeEvent({ type: 'message', messageId: '1', sender: alice, plainText: 'hi', content: [], attachments: [] }), policy)).toBe('probe');
    expect(classifyEventWakeup(makeEvent({ type: 'chat_profile', origin: 'live', actor: alice, profile: { title: 'New' } }), policy)).toBe('probe');
    expect(classifyEventWakeup(makeEvent({ type: 'chat_profile', origin: 'sync', profile: { title: 'Init' } }), policy)).toBe('silent');
    expect(classifyEventWakeup(makeEvent({ type: 'reaction', messageId: '1', added: [], removed: [] }), policy)).toBe('silent');
    expect(classifyEventWakeup(makeEvent({ type: 'delete', messageIds: ['1'] }), policy)).toBe('silent');
    expect(classifyEventWakeup(makeEvent({ type: 'service', action: { action: 'member_left', member: alice } }), policy)).toBe('silent');
    expect(classifyEventWakeup(makeEvent({ type: 'message', messageId: '2', sender: botUser, plainText: 'self', content: [], attachments: [], isSelfSent: true }), policy)).toBe('silent');
    expect(classifyEventWakeup(makeEvent({ type: 'message', messageId: '3', sender: { ...alice, id: 'u-blocked' }, plainText: 'spam', content: [], attachments: [] }), policy)).toBe('silent');

    expect(parseChatSlashCommand('/clear', 'mybot')).toBe('clear');
    expect(parseChatSlashCommand('/compact@mybot', 'mybot')).toBe('compact');
    expect(parseChatSlashCommand('/compact@otherbot', 'mybot')).toBeNull();
    expect(parseChatSlashCommand('hello /clear', 'mybot')).toBeNull();
    expect(isAuthorizedOperator(alice)).toBe(false);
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
      keepMaxChars: 50_000,
    });
    expect(picked?.nextCursorEventId).toBe(3);
    expect(picked?.anchor?.messageId).toBe('m3');

    const tight = selectCompactionBreakpoint(events, {
      maxContextTokens: 100_000,
      keepMinMessages: 2,
      keepMaxMessages: 3,
      keepMaxChars: 50_000,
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
      keepMaxChars: 50_000,
    }, { blockedUserIds: new Set(['u-blocked']) });
    expect(noSplit?.nextCursorEventId).toBe(6);

    const tiny = [makeStoredMsg(1, 100, 'only')];
    expect(selectCompactionBreakpoint(tiny, { maxContextTokens: 100, keepMinMessages: 2, keepMaxMessages: 5, keepMaxChars: 1000 })).toBeNull();
    expect(selectCompactionBreakpoint(tiny, { maxContextTokens: 100, keepMinMessages: 2, keepMaxMessages: 5, keepMaxChars: 1000 }, { force: true }))
      .toEqual({ nextCursorEventId: 2 });
  });

  it('orchestrates debounce -> binary JSON Probe -> Primary reply -> /clear and /offline-/online commands', async () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const stores = createChatStores(db, '-1001');

    const mock = await startMockLlm((body, idx) => {
      // Request 1: stateless Probe returns binary JSON { act: true }
      if (idx === 1) {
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

    const tasks = createBackgroundTaskManager(
      { maxOutputBytes: 64_000, maxTasksPerScope: 5 },
      logger,
    );
    cleanups.push(() => tasks.disposeAll());

    const env: ChatEnv = {
      chatId: '-1001',
      config: {
        primary: { kind: 'llm', key: 'primary', endpoint },
        systemFiles: [],
        sendTypingAction: true,
        blockedUserIds: new Set(),
        debounce: { initialDelayMs: 25, typingExtendMs: 25, maxDelayMs: 80 },
        compaction: { maxContextTokens: 100_000, keepMinMessages: 10, keepMaxMessages: 30, keepMaxChars: 64_000 },
        probe: { model: endpoint },
        maxAnimationFrames: 5,
        tools: { banSpammer: false, bash: { defaultWaitMs: 5_000 } },
      },
      services: {
        platform,
        runtime: { shell: ['/bin/bash', '-c'], writeFile: ['tee'], readFile: ['cat'], writeFileSizeLimit: 1_000_000, readFileSizeLimit: 1_000_000 },
        tasks,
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

    // 3. /offline suppresses probe; /online resumes
    const offlineMsg = makeEvent({
      type: 'message',
      messageId: '12',
      sender: admin,
      plainText: '/offline',
      content: [{ type: 'text', text: '/offline' }],
      attachments: [],
    });
    const { id: ev3 } = stores.events.persistEvent(offlineMsg);
    controller.handleEvent(ev3, offlineMsg);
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
    const tasks = createBackgroundTaskManager(
      { maxOutputBytes: 64_000, maxTasksPerScope: 5 },
      logger,
    );
    cleanups.push(() => tasks.disposeAll());

    const controller = createChatController({
      chatId: '-1001',
      config: {
        primary: { kind: 'llm', key: 'primary', endpoint },
        systemFiles: [],
        sendTypingAction: false,
        blockedUserIds: new Set(),
        debounce: { initialDelayMs: 20, typingExtendMs: 20, maxDelayMs: 40 },
        compaction: { maxContextTokens: 100_000, keepMinMessages: 10, keepMaxMessages: 30, keepMaxChars: 64_000 },
        probe: { model: endpoint },
        maxAnimationFrames: 5,
        tools: { banSpammer: false, bash: { defaultWaitMs: 5_000 } },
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
        tasks,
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
});
