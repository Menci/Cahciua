import { mergeLinkPreviews } from '@cahciua/contracts';
import type { ChatEvent, ChatLinkPreview, InboundEnrichmentPipeline, PlatformStore } from '@cahciua/contracts';
import { Format, initLogger, LogLevel, useLogger } from '@guiiai/logg';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { BotAttachment, BotClient, MediaSendOptions, SentMessage } from './bot';
import { createTelegramGateway } from './gateway';
import type { MessageEntity, TelegramMessage, TelegramMessageEdit, TelegramWebPage } from './message';
import type { UserbotClient } from './userbot';

initLogger(LogLevel.Error, Format.Pretty);
const logger = useLogger('telegram-gateway-test');

const msg = (chatId: string, messageId: number, text = `m${messageId}`, senderId = 'u1'): TelegramMessage => ({
  source: 'userbot',
  chatId,
  messageId,
  sender: { id: senderId, firstName: 'Alice', isBot: false },
  date: 1_700_000_000 + messageId,
  text,
  entities: [],
  attachments: [],
});

const createMemoryPlatformStore = (): {
  store: PlatformStore;
  events: Array<{ id: number; event: ChatEvent }>;
} => {
  let nextEventId = 1;
  const events: Array<{ id: number; event: ChatEvent }> = [];
  const messageKeys = new Set<string>();

  const key = (chatId: string, messageId: string) => `${chatId}:${messageId}`;

  const store: PlatformStore = {
    inTransaction: fn => fn(),
    messageExists: (chatId, messageId) => messageKeys.has(key(chatId, messageId)),
    persistMessage: m => {
      messageKeys.add(key(m.chatId, m.messageId));
    },
    persistMessageEdit: () => {},
    persistMessageDelete: () => {},
    persistEvent: event => {
      if (event.payload.type === 'message' && !event.payload.isSelfSent) {
        const targetId = event.payload.messageId;
        const existing = events.findLast(row =>
          row.event.chatId === event.chatId
          && row.event.payload.type === 'message'
          && row.event.payload.messageId === targetId
          && row.event.payload.isSelfSent);
        if (existing?.event.payload.type === 'message') {
          existing.event = {
            ...existing.event,
            timestampSec: event.timestampSec,
            payload: { ...event.payload, isSelfSent: true },
          };
          return { id: existing.id, deduplicatedEcho: true };
        }
      }
      const id = nextEventId++;
      events.push({ id, event });
      return { id, deduplicatedEcho: false };
    },
    loadKnownChatIds: () => [],
    loadArchivedTopMessageId: chatId => {
      let top: number | undefined;
      for (const k of messageKeys) {
        if (!k.startsWith(`${chatId}:`)) continue;
        const id = Number(k.slice(chatId.length + 1));
        if (top == null || id > top) top = id;
      }
      return top;
    },
    loadLatestEventContent: (chatId, messageId) => {
      const latest = events.findLast(row =>
        row.event.chatId === chatId
        && (row.event.payload.type === 'message' || row.event.payload.type === 'edit')
        && row.event.payload.messageId === messageId);
      if (!latest || (latest.event.payload.type !== 'message' && latest.event.payload.type !== 'edit'))
        return undefined;
      return { content: latest.event.payload.content, attachments: latest.event.payload.attachments };
    },
    loadMessageLinkPreviews: (chatId, messageId) => {
      const matching = events.filter(row =>
        row.event.chatId === chatId
        && (row.event.payload.type === 'message' || row.event.payload.type === 'edit' || row.event.payload.type === 'message_enrich')
        && row.event.payload.messageId === messageId);
      if (matching.length === 0) return undefined;
      let previews: ChatLinkPreview[] = [];
      for (const row of matching) {
        const p = row.event.payload;
        if (p.type === 'message' || p.type === 'edit') previews = p.linkPreviews ? [...p.linkPreviews] : [];
        else if (p.type === 'message_enrich') previews = mergeLinkPreviews(previews, p.linkPreviews).previews;
      }
      return previews;
    },
    findModerationAuthor: () => undefined,
    loadModerationMessageIds: () => [],
  };

  return { store, events };
};

const createFakeClients = (opts: {
  dialogTopIds?: Map<string, number>;
  fetchedByRange?: Map<string, TelegramMessage[]>;
  onSend?: (chatId: string, text: string) => SentMessage;
  onSendAttachment?: (chatId: string, attachment: BotAttachment, options?: MediaSendOptions) => SentMessage;
  userbotRaw?: Record<string, unknown>;
  onUserbotStop?: () => Promise<void> | void;
}) => {
  let onUserbotMessage: ((m: TelegramMessage) => void) | undefined;
  let onUserbotEdit: ((e: TelegramMessageEdit) => void) | undefined;
  let onUserbotWebPage: ((w: TelegramWebPage) => void) | undefined;
  let fetchGate: { promise: Promise<void>; release: () => void } | undefined;

  const bot = {
    start: async () => {},
    stop: async () => {},
    botUserId: () => 'bot1',
    botInfo: () => ({ id: 1, firstName: 'Cahciua', username: 'cahciua_bot' }),
    sendMessage: async (chatId: string, text: string): Promise<SentMessage> =>
      opts.onSend?.(chatId, text) ?? { messageId: 900, date: 1_700_001_000, text },
    sendAttachment: async (chatId: string, attachment: BotAttachment, options?: MediaSendOptions): Promise<SentMessage> =>
      opts.onSendAttachment?.(chatId, attachment, options)
      ?? { messageId: 901, date: 1_700_001_001, text: options?.caption ?? '' },
    sendTypingAction: async () => {},
    setMessageReaction: async () => {},
    raw: () => ({} as never),
  } as unknown as BotClient;

  const userbot = {
    start: async () => {},
    stop: async () => { await opts.onUserbotStop?.(); },
    onMessage: (fn: (m: TelegramMessage) => void) => { onUserbotMessage = fn; },
    onMessageEdit: (fn: (e: TelegramMessageEdit) => void) => { onUserbotEdit = fn; },
    onMessageDelete: () => {},
    onTyping: () => {},
    onWebPageUpdate: (fn: (w: TelegramWebPage) => void) => { onUserbotWebPage = fn; },
    dialogTopMessageIds: () => opts.dialogTopIds ?? new Map(),
    fetchMessageRange: async (chatId: string, afterId: number, throughId: number) => {
      if (fetchGate) await fetchGate.promise;
      return opts.fetchedByRange?.get(`${chatId}:${afterId}:${throughId}`) ?? [];
    },
    downloadMessageMedia: async () => undefined,
    downloadWebPagePhoto: async () => undefined,
    openChat: async () => {},
    raw: () => ((opts.userbotRaw ?? {}) as never),
  } as unknown as UserbotClient;

  return {
    clients: { bot, userbot },
    emitLiveMessage: (m: TelegramMessage) => onUserbotMessage?.(m),
    emitLiveEdit: (e: TelegramMessageEdit) => onUserbotEdit?.(e),
    emitWebPageUpdate: (w: TelegramWebPage) => onUserbotWebPage?.(w),
    holdFetch: () => {
      let release!: () => void;
      const promise = new Promise<void>(resolve => { release = resolve; });
      fetchGate = { promise, release };
      return () => release();
    },
  };
};

const readFile = async () => Buffer.alloc(0);

describe('createTelegramGateway', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('exposes telegram as channelName', () => {
    const mem = createMemoryPlatformStore();
    const fake = createFakeClients({});

    const gateway = createTelegramGateway({
      clients: fake.clients,
      store: mem.store,
      readFile,
      configuredChatIds: new Set(),
      moderationEnabledChatIds: new Set(),
      logger,
    });

    expect(gateway.channelName).toBe('telegram');
  });

  it('recovers missed offline messages ahead of held live updates and deduplicates via store', async () => {
    const chatId = '-1001';
    const mem = createMemoryPlatformStore();
    mem.store.persistMessage({ chatId, messageId: '10', date: 1_700_000_010, text: 'archived', raw: {} });

    const fake = createFakeClients({
      dialogTopIds: new Map([[chatId, 12]]),
      fetchedByRange: new Map([[`${chatId}:10:12`, [msg(chatId, 11), msg(chatId, 12)]]]),
    });
    const releaseFetch = fake.holdFetch();

    const gateway = createTelegramGateway({
      clients: fake.clients,
      store: mem.store,
      readFile,
      configuredChatIds: new Set([chatId]),
      moderationEnabledChatIds: new Set(),
      logger,
    });

    const delivered: string[] = [];
    const startPromise = gateway.start({
      onEvent: (_id, _eventId, event) => {
        if (event.payload.type === 'message') delivered.push(event.payload.messageId);
      },
      onTyping: () => {},
    });

    await new Promise(resolve => setTimeout(resolve, 10));
    fake.emitLiveMessage(msg(chatId, 12, 'live dup 12'));
    fake.emitLiveMessage(msg(chatId, 13, 'live 13'));

    releaseFetch();
    await startPromise;
    await new Promise(resolve => setTimeout(resolve, 25));

    expect(delivered).toEqual(['11', '12', '13']);
    await gateway.stop();
  });

  it('persists synthetic isSelfSent and suppresses re-notification on deduplicated userbot echo', async () => {
    const chatId = '-1002';
    const mem = createMemoryPlatformStore();
    const fake = createFakeClients({
      onSend: () => ({ messageId: 500, date: 1_700_005_000, text: 'hello' }),
    });

    const gateway = createTelegramGateway({
      clients: fake.clients,
      store: mem.store,
      readFile,
      configuredChatIds: new Set([chatId]),
      moderationEnabledChatIds: new Set(),
      logger,
    });

    const notified: ChatEvent[] = [];
    await gateway.start({
      onEvent: (_id, _eid, event) => notified.push(event),
      onTyping: () => {},
    });

    const sent = await gateway.sendMessage(chatId, '**hello**');
    expect(sent.messageId).toBe('500');
    expect(notified).toHaveLength(0);
    expect(mem.events).toHaveLength(1);
    expect(mem.events[0]!.event.payload).toMatchObject({
      type: 'message',
      content: [{ type: 'text', text: 'hello' }],
      plainText: 'hello',
      isSelfSent: true,
    });

    fake.emitLiveMessage(msg(chatId, 500, 'hello authoritative', 'bot1'));
    await new Promise(resolve => setTimeout(resolve, 25));

    expect(mem.events).toHaveLength(1);
    expect(mem.events[0]!.event.payload).toMatchObject({
      type: 'message',
      content: [{ type: 'text', text: 'hello authoritative' }],
      plainText: 'hello authoritative',
      isSelfSent: true,
    });
    expect(notified).toHaveLength(0);
    await gateway.stop();
  });

  it('enriches arriving messages in parallel while preserving strict per-chat commit order across retries', async () => {
    vi.useFakeTimers();
    const chatA = '-1003';
    const chatB = '-1004';
    const mem = createMemoryPlatformStore();
    const fake = createFakeClients({});
    let firstAttempts = 0;
    const started: string[] = [];

    const enricher: InboundEnrichmentPipeline = {
      enrichRequired: async target => {
        started.push(`${target.chatId}:${target.plainText}`);
        if (target.chatId === chatA && target.plainText === 'first') {
          firstAttempts++;
          if (firstAttempts === 1) throw new Error('transient media error');
        }
      },
      enrichBestEffort: async () => {},
      enrichLateWebPage: async () => null,
    };

    const gateway = createTelegramGateway({
      clients: fake.clients,
      store: mem.store,
      enricher,
      readFile,
      configuredChatIds: new Set([chatA, chatB]),
      moderationEnabledChatIds: new Set(),
      logger,
    });

    const delivered: string[] = [];
    await gateway.start({
      onEvent: (chatId, _eid, event) => {
        if (event.payload.type === 'message') delivered.push(`${chatId}:${event.payload.messageId}`);
      },
      onTyping: () => {},
    });

    fake.emitLiveMessage(msg(chatA, 1, 'first'));
    fake.emitLiveMessage(msg(chatA, 2, 'second'));
    fake.emitLiveMessage(msg(chatB, 1, 'other-chat'));

    await vi.advanceTimersByTimeAsync(0);
    expect(started).toContain(`${chatA}:first`);
    expect(started).toContain(`${chatA}:second`);
    expect(firstAttempts).toBe(1);
    expect(delivered).toEqual([`${chatB}:1`]);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(firstAttempts).toBe(2);
    expect(delivered).toEqual([`${chatB}:1`, `${chatA}:1`, `${chatA}:2`]);

    await gateway.stop();
  });

  it('aborts retry backoff and prevents further delivery on stop', async () => {
    vi.useFakeTimers();
    const chatId = '-1005';
    const mem = createMemoryPlatformStore();
    const fake = createFakeClients({});
    const attempts = new Map<string, number>();

    const enricher: InboundEnrichmentPipeline = {
      enrichRequired: async target => {
        attempts.set(target.plainText, (attempts.get(target.plainText) ?? 0) + 1);
        throw new Error('persistent outage');
      },
      enrichBestEffort: async () => {},
      enrichLateWebPage: async () => null,
    };

    const gateway = createTelegramGateway({
      clients: fake.clients,
      store: mem.store,
      enricher,
      readFile,
      configuredChatIds: new Set([chatId]),
      moderationEnabledChatIds: new Set(),
      logger,
    });

    const delivered: string[] = [];
    await gateway.start({
      onEvent: (_chatId, _eid, event) => {
        if (event.payload.type === 'message') delivered.push(event.payload.messageId);
      },
      onTyping: () => {},
    });

    fake.emitLiveMessage(msg(chatId, 1, 'm1'));
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts.get('m1')).toBe(1);

    await gateway.stop();
    fake.emitLiveMessage(msg(chatId, 3, 'm3'));
    await vi.advanceTimersByTimeAsync(60_000);

    expect(attempts.get('m1')).toBe(1);
    expect(attempts.get('m3')).toBeUndefined();
    expect(delivered).toEqual([]);
  });

  it('skips phantom edits with unchanged RichTextNode[] content and delivers real formatting edits', async () => {
    const chatId = '-1006';
    const mem = createMemoryPlatformStore();
    const fake = createFakeClients({});

    const gateway = createTelegramGateway({
      clients: fake.clients,
      store: mem.store,
      readFile,
      configuredChatIds: new Set([chatId]),
      moderationEnabledChatIds: new Set(),
      logger,
    });

    const delivered: ChatEvent[] = [];
    await gateway.start({
      onEvent: (_id, _eid, event) => delivered.push(event),
      onTyping: () => {},
    });

    const boldEntity: MessageEntity = { type: 'bold', offset: 0, length: 5 };
    const italicEntity: MessageEntity = { type: 'italic', offset: 0, length: 5 };
    fake.emitLiveMessage({ ...msg(chatId, 1, 'hello'), entities: [boldEntity] });
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.payload).toMatchObject({
      type: 'message',
      content: [{ type: 'bold', children: [{ type: 'text', text: 'hello' }] }],
    });

    fake.emitLiveEdit({
      chatId,
      messageId: 1,
      sender: { id: 'u1', firstName: 'Alice', isBot: false },
      date: 1_700_000_001,
      editDate: 1_700_000_010,
      text: 'hello',
      entities: [boldEntity],
      attachments: [],
    });
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(delivered).toHaveLength(1);
    expect(mem.events).toHaveLength(1);

    fake.emitLiveEdit({
      chatId,
      messageId: 1,
      sender: { id: 'u1', firstName: 'Alice', isBot: false },
      date: 1_700_000_001,
      editDate: 1_700_000_020,
      text: 'hello',
      entities: [italicEntity],
      attachments: [],
    });
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(delivered).toHaveLength(2);
    expect(delivered[1]!.payload).toMatchObject({
      type: 'edit',
      messageId: '1',
      content: [{ type: 'italic', children: [{ type: 'text', text: 'hello' }] }],
      plainText: 'hello',
    });

    await gateway.stop();
  });

  it('merges pure media enrichments without mutating inbound attachments and emits message_enrich on late WebPage updates', async () => {
    const chatId = '-1007';
    const mem = createMemoryPlatformStore();
    const sentAttachments: Array<{ chatId: string; attachment: BotAttachment; options?: MediaSendOptions }> = [];
    const fake = createFakeClients({
      onSendAttachment: (targetChat, attachment, options) => {
        sentAttachments.push({ chatId: targetChat, attachment, options });
        return { messageId: 777, date: 1_700_007_000, text: options?.caption ?? '' };
      },
    });
    const enricher: InboundEnrichmentPipeline = {
      enrichRequired: async target => {
        if (target.attachments.length > 0)
          target.attachmentEnrichments = [{ thumbnailWebp: 'thumb-b64', animationHash: 'anim-hash' }];
      },
      enrichBestEffort: async () => {},
      enrichLateWebPage: async ({ page }) => ({
        url: page.url,
        ...(page.siteName ? { siteName: page.siteName } : {}),
        ...(page.title ? { title: page.title } : {}),
        ...(page.description ? { description: page.description } : {}),
      }),
    };

    const gateway = createTelegramGateway({
      clients: fake.clients,
      store: mem.store,
      enricher,
      readFile: async () => Buffer.from('payload'),
      configuredChatIds: new Set([chatId]),
      moderationEnabledChatIds: new Set(),
      logger,
    });

    const delivered: ChatEvent[] = [];
    await gateway.start({
      onEvent: (_id, _eid, event) => delivered.push(event),
      onTyping: () => {},
    });

    const inboundAttachment = { type: 'animation' as const, mimeType: 'video/mp4' };
    fake.emitLiveMessage({
      ...msg(chatId, 1, 'watch https://example.com/clip'),
      entities: [{ type: 'url', offset: 6, length: 24 }],
      attachments: [inboundAttachment],
      webPage: { kind: 'pending', id: 'wp-99', url: 'https://example.com/clip' },
    });
    await new Promise(resolve => setTimeout(resolve, 25));

    expect(inboundAttachment).toEqual({ type: 'animation', mimeType: 'video/mp4' });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.payload).toMatchObject({
      type: 'message',
      attachments: [{ type: 'animation', mimeType: 'video/mp4', thumbnailWebp: 'thumb-b64', animationHash: 'anim-hash' }],
    });

    fake.emitWebPageUpdate({
      kind: 'ready',
      id: 'wp-99',
      url: 'https://example.com/clip',
      siteName: 'Example',
      title: 'Late Resolved Title',
      description: 'Late description',
      hasPhoto: false,
    });
    await new Promise(resolve => setTimeout(resolve, 25));

    expect(delivered).toHaveLength(2);
    expect(delivered[1]!.payload).toEqual({
      type: 'message_enrich',
      messageId: '1',
      linkPreviews: [{
        url: 'https://example.com/clip',
        siteName: 'Example',
        title: 'Late Resolved Title',
        description: 'Late description',
      }],
    });

    const sent = await gateway.sendMessage(chatId, 'caption', '1', [{ path: '/tmp/clip.mp4', type: 'animation' }]);
    expect(sent).toEqual({ messageId: '777', date: 1_700_007_000 });
    expect(sentAttachments).toEqual([{
      chatId,
      attachment: { type: 'animation', buffer: Buffer.from('payload') },
      options: { replyToMessageId: 1, fileName: 'clip.mp4', caption: 'caption' },
    }]);

    await gateway.stop();
  });

  it('links stopController.signal into pending webPage waiters and late webPage enrichment so stop() does not hang', async () => {
    const chatId = '-1008';
    const mem = createMemoryPlatformStore();
    const fake = createFakeClients({});

    let waitStarted!: () => void;
    const waitReady = new Promise<void>(resolve => { waitStarted = resolve; });
    let lateStarted!: () => void;
    const lateReady = new Promise<void>(resolve => { lateStarted = resolve; });
    let lateSignalAborted = false;

    const enricher: InboundEnrichmentPipeline = {
      enrichRequired: async () => {},
      enrichBestEffort: async target => {
        if (target.nativeWebPage?.kind === 'pending') {
          waitStarted();
          // Intentionally pass an unlinked signal; gateway must still unblock on stop().
          await target.nativeWebPage.waitForUpdate(new AbortController().signal);
        }
      },
      enrichLateWebPage: async ({ signal }) => {
        lateStarted();
        await new Promise<void>(resolve => {
          if (signal?.aborted) {
            lateSignalAborted = true;
            resolve();
            return;
          }
          signal?.addEventListener('abort', () => {
            lateSignalAborted = true;
            resolve();
          }, { once: true });
        });
        return null;
      },
    };

    const gateway = createTelegramGateway({
      clients: fake.clients,
      store: mem.store,
      enricher,
      readFile,
      configuredChatIds: new Set([chatId]),
      moderationEnabledChatIds: new Set(),
      logger,
    });

    await gateway.start({
      onEvent: () => {},
      onTyping: () => {},
    });

    // First message registers a late webPage tracker, then receives a ready update that waits on signal.
    fake.emitLiveMessage({
      ...msg(chatId, 1, 'https://example.com/late'),
      entities: [{ type: 'url', offset: 0, length: 24 }],
      webPage: { kind: 'pending', id: 'wp-late', url: 'https://example.com/late' },
    });
    await waitReady;

    // Stop unblocks the pending waiter even with an unlinked caller signal.
    await gateway.stop();

    // Verify enrichLateWebPage receives an AbortSignal linked to stop().
    const gateway2 = createTelegramGateway({
      clients: fake.clients,
      store: mem.store,
      enricher: {
        ...enricher,
        enrichBestEffort: async () => {},
      },
      readFile,
      configuredChatIds: new Set([chatId]),
      moderationEnabledChatIds: new Set(),
      logger,
    });
    await gateway2.start({ onEvent: () => {}, onTyping: () => {} });
    fake.emitLiveMessage({
      ...msg(chatId, 2, 'https://example.com/late2'),
      entities: [{ type: 'url', offset: 0, length: 25 }],
      webPage: { kind: 'pending', id: 'wp-late-2', url: 'https://example.com/late2' },
    });
    await new Promise(resolve => setTimeout(resolve, 25));

    fake.emitWebPageUpdate({
      kind: 'ready',
      id: 'wp-late-2',
      url: 'https://example.com/late2',
      title: 'Late Title',
      hasPhoto: false,
    });
    await lateReady;

    await gateway2.stop();
    expect(lateSignalAborted).toBe(true);
  });

  it('aborts in-flight MetadataResolver RPCs and required enrichment on stop() without hanging or error logs', async () => {
    const chatId = '-1009';
    const mem = createMemoryPlatformStore();

    let rejectStickerRpc!: (error: unknown) => void;
    let stickerRpcCalled!: () => void;
    const stickerRpcReady = new Promise<void>(resolve => { stickerRpcCalled = resolve; });
    const getStickerSet = vi.fn(() => {
      stickerRpcCalled();
      return new Promise((_resolve, reject) => {
        rejectStickerRpc = reject;
      });
    });

    const fakeNoEnricher = createFakeClients({
      userbotRaw: { getStickerSet },
      onUserbotStop: () => {
        rejectStickerRpc(new Error('client destroyed during stop'));
      },
    });

    const spyLogger = {
      withContext: vi.fn(),
      withFields: vi.fn(),
      withError: vi.fn(),
      error: vi.fn(),
      warn: vi.fn(),
      log: vi.fn(),
      debug: vi.fn(),
    };
    for (const method of [spyLogger.withContext, spyLogger.withFields, spyLogger.withError])
      method.mockReturnValue(spyLogger);

    const gateway1 = createTelegramGateway({
      clients: fakeNoEnricher.clients,
      store: mem.store,
      readFile,
      configuredChatIds: new Set([chatId]),
      moderationEnabledChatIds: new Set(),
      logger: spyLogger as never,
    });

    const delivered: ChatEvent[] = [];
    await gateway1.start({
      onEvent: (_id, _eid, event) => delivered.push(event),
      onTyping: () => {},
    });

    fakeNoEnricher.emitLiveMessage({
      ...msg(chatId, 1, ''),
      attachments: [{ type: 'sticker', stickerSetId: '42', stickerSetAccessHash: '1' }],
    });
    await stickerRpcReady;

    // stop() must unblock before userbot.stop() destroys the client, and silence the late disconnect error.
    await gateway1.stop();
    expect(getStickerSet).toHaveBeenCalledTimes(1);
    expect(delivered).toHaveLength(0);
    expect(spyLogger.error).not.toHaveBeenCalled();
    expect(spyLogger.warn).not.toHaveBeenCalled();

    // Verify enrichRequired receives a signal aborted by stop() and unblocks stop() cleanly.
    let enrichStarted!: () => void;
    const enrichReady = new Promise<void>(resolve => { enrichStarted = resolve; });
    let requiredSignal: AbortSignal | undefined;
    const fakeWithEnricher = createFakeClients({});

    const gateway2 = createTelegramGateway({
      clients: fakeWithEnricher.clients,
      store: mem.store,
      enricher: {
        enrichRequired: async (_target, signal) => {
          requiredSignal = signal;
          enrichStarted();
          await new Promise<void>((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        },
        enrichBestEffort: async () => {},
        enrichLateWebPage: async () => null,
      },
      readFile,
      configuredChatIds: new Set([chatId]),
      moderationEnabledChatIds: new Set(),
      logger: spyLogger as never,
    });

    await gateway2.start({
      onEvent: (_id, _eid, event) => delivered.push(event),
      onTyping: () => {},
    });
    fakeWithEnricher.emitLiveMessage(msg(chatId, 2, 'photo caption'));
    await enrichReady;
    expect(requiredSignal?.aborted).toBe(false);

    await gateway2.stop();
    expect(requiredSignal?.aborted).toBe(true);
    expect(delivered).toHaveLength(0);
    expect(spyLogger.error).not.toHaveBeenCalled();
    expect(spyLogger.warn).not.toHaveBeenCalled();
  });
});
