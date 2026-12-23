import { mergeLinkPreviews, NonRetriableEnrichmentError } from '@cahciua/contracts';
import type {
  ChatCustomEmoji,
  ChatEvent,
  ChatLinkPreview,
  InboundEnrichmentPipeline,
  PlatformStore,
} from '@cahciua/contracts';
import { Format, initLogger, LogLevel, useLogger } from '@guiiai/logg';
import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { ChannelPrivateError, MessageIdInvalidError } from 'teleproto/errors';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { BotAttachment, BotClient, BotSticker, MediaSendOptions, SentMessage, StickerSendOptions } from './bot';
import { createTelegramGateway } from './gateway';
import type {
  MessageEntity,
  TelegramMessage,
  TelegramMessageEdit,
  TelegramReactionUpdate,
  TelegramWebPage,
} from './message';
import type {
  ChannelAdminEntry,
  DownloadChatProfilePhotoOptions,
  DownloadUserProfilePhotoOptions,
  ParticipantUpdateEvent,
  PinnedUpdateEvent,
  RichMessageContent,
  TelegramChatProfile,
  TypingEvent,
  UserbotClient,
} from './userbot';

initLogger(LogLevel.Error, Format.Pretty);
const logger = useLogger('telegram-gateway-test');

const msg = (chatId: string, messageId: number, text = `m${messageId}`, senderId = 'u1'): TelegramMessage => ({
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
  const store: PlatformStore = {
    messageExists: (chatId, messageId) => events.some(row =>
      row.event.chatId === chatId
      && (row.event.payload.type === 'message' || row.event.payload.type === 'edit')
      && row.event.payload.messageId === messageId),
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
    loadTopMessageId: chatId => {
      let top: number | undefined;
      for (const row of events) {
        if (row.event.chatId !== chatId) continue;
        const p = row.event.payload;
        if (p.type !== 'message' && p.type !== 'edit' && p.type !== 'message_enrich' && p.type !== 'reaction')
          continue;
        const id = Number(p.messageId);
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
    loadForwardSource: (chatId, messageId) => {
      const latest = events.findLast(row =>
        row.event.chatId === chatId
        && (row.event.payload.type === 'message' || row.event.payload.type === 'edit')
        && row.event.payload.messageId === messageId);
      if (!latest || (latest.event.payload.type !== 'message' && latest.event.payload.type !== 'edit'))
        return undefined;
      const orig = events.find(row =>
        row.event.chatId === chatId
        && row.event.payload.type === 'message'
        && row.event.payload.messageId === messageId);
      const origMsg = orig?.event.payload.type === 'message' ? orig.event.payload : undefined;
      return {
        content: latest.event.payload.content,
        plainText: latest.event.payload.plainText,
        attachments: latest.event.payload.attachments,
        ...(latest.event.payload.sender ?? origMsg?.sender ? { sender: latest.event.payload.sender ?? origMsg?.sender } : {}),
        ...(origMsg?.forwardInfo ? { forwardInfo: origMsg.forwardInfo } : {}),
      };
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
    loadLatestChatProfile: chatId => {
      const latest = events.findLast(row =>
        row.event.chatId === chatId && row.event.payload.type === 'chat_profile');
      return latest?.event.payload.type === 'chat_profile' ? latest.event.payload.profile : undefined;
    },
    loadPinnedMessage: (chatId, messageId) => {
      const latest = events.findLast(row =>
        row.event.chatId === chatId
        && (row.event.payload.type === 'message' || row.event.payload.type === 'edit')
        && row.event.payload.messageId === messageId);
      if (!latest || (latest.event.payload.type !== 'message' && latest.event.payload.type !== 'edit'))
        return undefined;
      return {
        messageId,
        ...(latest.event.payload.sender ? { sender: latest.event.payload.sender } : {}),
        plainText: latest.event.payload.plainText,
        timestampSec: latest.event.timestampSec,
      };
    },
    findModerationAuthor: () => undefined,
    loadModerationMessageIds: () => [],
  };

  return { store, events };
};

const createFakeClients = (opts: {
  dialogTopIds?: Map<string, number>;
  fetchedByRange?: Map<string, TelegramMessage[]>;
  latestPinnedByChat?: Map<string, TelegramMessage | undefined>;
  chatProfiles?: Map<string, TelegramChatProfile | null>;
  fetchChatProfile?: (chatId: string) => Promise<TelegramChatProfile | null>;
  fetchMessage?: (chatId: string, messageId: number) => Promise<TelegramMessage | undefined>;
  fetchLatestPinnedMessage?: (chatId: string) => Promise<TelegramMessage | undefined>;
  fetchRichMessageContent?: (chatId: string, messageId: number) => Promise<RichMessageContent | undefined>;
  channelAdmins?: Map<string, ChannelAdminEntry[] | null>;
  downloadUserProfilePhoto?: (userId: string, options: DownloadUserProfilePhotoOptions) => Promise<Buffer | undefined>;
  downloadChatProfilePhoto?: (chatId: string, options: DownloadChatProfilePhotoOptions) => Promise<Buffer | undefined>;
  onSend?: (chatId: string, text: string) => SentMessage | SentMessage[];
  onSendAttachment?: (chatId: string, attachment: BotAttachment, options?: MediaSendOptions) => SentMessage;
  onSendSticker?: (chatId: string, sticker: BotSticker, options?: StickerSendOptions) => Promise<SentMessage> | SentMessage;
  downloadMessageMedia?: (chatId: string, messageId: number) => Promise<Buffer | undefined>;
  onSetTypingPolling?: (chatId: string, active: boolean) => void;
  userbotRaw?: Record<string, unknown>;
  onUserbotStop?: () => Promise<void> | void;
}) => {
  let onUserbotMessage: ((m: TelegramMessage) => void) | undefined;
  let onUserbotEdit: ((e: TelegramMessageEdit) => void) | undefined;
  let onUserbotTyping: ((t: TypingEvent) => void) | undefined;
  let onUserbotReaction: ((r: TelegramReactionUpdate) => void) | undefined;
  let onUserbotWebPage: ((w: TelegramWebPage) => void) | undefined;
  let onUserbotParticipant: ((u: ParticipantUpdateEvent) => void) | undefined;
  let onUserbotPinned: ((u: PinnedUpdateEvent) => void) | undefined;
  let onUserbotChannelUpdate: ((chatId: string) => void) | undefined;
  let fetchGate: { promise: Promise<void>; release: () => void } | undefined;

  const bot = {
    start: async () => {},
    stop: async () => {},
    resolveChatPeer: async () => ({}) as never,
    botUserId: () => 'bot1',
    botInfo: () => ({ id: 1, firstName: 'Cahciua', username: 'cahciua_bot' }),
    sendMessage: async (chatId: string, text: string): Promise<SentMessage[]> => {
      const res = opts.onSend?.(chatId, text) ?? { messageId: 900, date: 1_700_001_000, text };
      return Array.isArray(res) ? res : [res];
    },
    sendAttachment: async (chatId: string, attachment: BotAttachment, options?: MediaSendOptions): Promise<SentMessage> =>
      opts.onSendAttachment?.(chatId, attachment, options)
      ?? { messageId: 901, date: 1_700_001_001, text: options?.caption ?? '' },
    sendSticker: async (chatId: string, sticker: BotSticker, options?: StickerSendOptions): Promise<SentMessage> =>
      (await opts.onSendSticker?.(chatId, sticker, options))
      ?? { messageId: 902, date: 1_700_001_002, text: options?.caption ?? '' },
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
    onTyping: (fn: (t: TypingEvent) => void) => { onUserbotTyping = fn; },
    onReactionUpdate: (fn: (r: TelegramReactionUpdate) => void) => { onUserbotReaction = fn; },
    onWebPageUpdate: (fn: (w: TelegramWebPage) => void) => { onUserbotWebPage = fn; },
    onParticipantUpdate: (fn: (u: ParticipantUpdateEvent) => void) => { onUserbotParticipant = fn; },
    onPinnedUpdate: (fn: (u: PinnedUpdateEvent) => void) => { onUserbotPinned = fn; },
    onChannelUpdate: (fn: (chatId: string) => void) => { onUserbotChannelUpdate = fn; },
    dialogTopMessageIds: () => opts.dialogTopIds ?? new Map(),
    fetchChannelAdmins: async (chatId: string) => opts.channelAdmins?.get(chatId) ?? null,
    fetchChatProfile: opts.fetchChatProfile ?? (async (chatId: string) => opts.chatProfiles?.get(chatId) ?? null),
    fetchMessage: opts.fetchMessage ?? (async () => undefined),
    fetchRichMessageContent: opts.fetchRichMessageContent ?? (async () => undefined),
    fetchLatestPinnedMessage: opts.fetchLatestPinnedMessage ?? (async (chatId: string) => opts.latestPinnedByChat?.get(chatId)),
    fetchMessageRange: async (chatId: string, afterId: number, throughId: number) => {
      if (fetchGate) await fetchGate.promise;
      return opts.fetchedByRange?.get(`${chatId}:${afterId}:${throughId}`) ?? [];
    },
    downloadMessageMedia: opts.downloadMessageMedia ?? (async () => undefined),
    downloadWebPagePhoto: async () => undefined,
    downloadUserProfilePhoto: opts.downloadUserProfilePhoto ?? (async () => undefined),
    downloadChatProfilePhoto: opts.downloadChatProfilePhoto ?? (async () => undefined),
    setTypingPolling: (chatId: string, active: boolean) => { opts.onSetTypingPolling?.(chatId, active); },
    raw: () => ((opts.userbotRaw ?? {}) as never),
  } as unknown as UserbotClient;

  return {
    clients: { bot, userbot },
    emitLiveMessage: (m: TelegramMessage) => onUserbotMessage?.(m),
    emitLiveEdit: (e: TelegramMessageEdit) => onUserbotEdit?.(e),
    emitTyping: (t: TypingEvent) => onUserbotTyping?.(t),
    emitReactionUpdate: (r: TelegramReactionUpdate) => onUserbotReaction?.(r),
    emitWebPageUpdate: (w: TelegramWebPage) => onUserbotWebPage?.(w),
    emitParticipantUpdate: (u: ParticipantUpdateEvent) => onUserbotParticipant?.(u),
    emitPinnedUpdate: (u: PinnedUpdateEvent) => onUserbotPinned?.(u),
    emitChannelUpdate: (chatId: string) => onUserbotChannelUpdate?.(chatId),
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
    mem.store.persistEvent({
      chatId,
      receivedAtMs: 1_700_000_010_000,
      timestampSec: 1_700_000_010,
      utcOffsetMin: 0,
      payload: { type: 'message', messageId: '10', content: [{ type: 'text', text: 'archived' }], plainText: 'archived', attachments: [] },
    });

    const fake = createFakeClients({
      dialogTopIds: new Map([[chatId, 13]]),
      fetchedByRange: new Map([[`${chatId}:10:13`, [
        msg(chatId, 11),
        { ...msg(chatId, 12, ''), newChatMembers: [{ id: 'u9', firstName: 'New', isBot: false }] },
        msg(chatId, 13),
      ]]]),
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
        if (event.payload.type === 'message') delivered.push(`msg:${event.payload.messageId}`);
        if (event.payload.type === 'service') delivered.push(`service:${event.payload.action.action}`);
      },
      onTyping: () => {},
    });

    await new Promise(resolve => setTimeout(resolve, 10));
    fake.emitLiveMessage({ ...msg(chatId, 12, ''), newChatMembers: [{ id: 'u9', firstName: 'New', isBot: false }] });
    fake.emitLiveMessage(msg(chatId, 13, 'live dup 13'));
    fake.emitLiveMessage(msg(chatId, 14, 'live 14'));

    releaseFetch();
    await startPromise;
    await new Promise(resolve => setTimeout(resolve, 25));

    expect(delivered).toEqual(['msg:11', 'service:members_joined', 'msg:13', 'msg:14']);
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

  it('persists authoritative RichTextNode[] on synthetic self-sent HTML messages before echo arrives', async () => {
    const chatId = '-10022';
    const mem = createMemoryPlatformStore();
    let seq = 700;
    const fake = createFakeClients({
      onSend: (_cid, html) => {
        const messageId = seq++;
        if (html.includes('<h1>')) {
          return {
            messageId,
            date: 1_700_005_100,
            text: 'Title\nE=mc^2',
            richContent: [
              { type: 'heading', level: 1, children: [{ type: 'text', text: 'Title' }] },
              { type: 'math', text: 'E=mc^2' },
            ],
          };
        }
        return {
          messageId,
          date: 1_700_005_100,
          text: 'bold and x < y',
          entities: [
            { type: 'bold', offset: 0, length: 4 },
            { type: 'code', offset: 9, length: 5 },
          ],
        };
      },
    });

    const gateway = createTelegramGateway({
      clients: fake.clients,
      store: mem.store,
      readFile,
      configuredChatIds: new Set([chatId]),
      moderationEnabledChatIds: new Set(),
      logger,
    });

    await gateway.sendMessage(chatId, '<b>bold</b> and <code>x &lt; y</code>');
    await gateway.sendMessage(chatId, '<h1>Title</h1><math>E=mc^2</math>');

    expect(mem.events).toHaveLength(2);
    expect(mem.events[0]!.event.payload).toMatchObject({
      type: 'message',
      isSelfSent: true,
      plainText: 'bold and x < y',
      content: [
        { type: 'bold', children: [{ type: 'text', text: 'bold' }] },
        { type: 'text', text: ' and ' },
        { type: 'code', text: 'x < y' },
      ],
    });
    expect(mem.events[1]!.event.payload).toMatchObject({
      type: 'message',
      isSelfSent: true,
      content: [
        { type: 'heading', level: 1, children: [{ type: 'text', text: 'Title' }] },
        { type: 'math', text: 'E=mc^2' },
      ],
    });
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
        started.push(`${target.chatId}:${target.messageId}`);
        if (target.chatId === chatA && target.messageId === '1') {
          firstAttempts++;
          if (firstAttempts === 1) throw new Error('transient media error');
        }
      },
      enrichBestEffort: async () => {},
      enrichAvatar: async () => true,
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
    expect(started).toContain(`${chatA}:1`);
    expect(started).toContain(`${chatA}:2`);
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
        attempts.set(target.messageId, (attempts.get(target.messageId) ?? 0) + 1);
        throw new Error('persistent outage');
      },
      enrichBestEffort: async () => {},
      enrichAvatar: async () => true,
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
    expect(attempts.get('1')).toBe(1);

    await gateway.stop();
    fake.emitLiveMessage(msg(chatId, 3, 'm3'));
    await vi.advanceTimersByTimeAsync(60_000);

    expect(attempts.get('1')).toBe(1);
    expect(attempts.get('3')).toBeUndefined();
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
          target.attachmentEnrichments = [{ thumbnailHash: 'thumb-hash', frameTimestamps: [0, 0.5, 1] }];
      },
      enrichBestEffort: async () => {},
      enrichAvatar: async () => true,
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
      attachments: [{ type: 'animation', mimeType: 'video/mp4', thumbnailHash: 'thumb-hash', frameTimestamps: [0, 0.5, 1] }],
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
      enrichAvatar: async () => true,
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
        enrichAvatar: async () => true,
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

  it('merges warmed admin roles and incremental participant updates into message senders, omits avatarPhotoId when best-effort avatar stage marks unavailable, and forwards downloadUserAvatar', async () => {
    const chatId = '-1008';
    const mem = createMemoryPlatformStore();
    const avatarDownloads: Array<{ userId: string; photoId?: string }> = [];
    const fake = createFakeClients({
      channelAdmins: new Map([[chatId, [{ userId: 'u1', role: 'creator', tag: '群主' }]]]),
      downloadUserProfilePhoto: async (userId, options) => {
        avatarDownloads.push({ userId, photoId: options.photoId });
        return Buffer.from('full-res-avatar');
      },
    });

    let failAvatar = false;
    const enricher: InboundEnrichmentPipeline = {
      enrichRequired: async () => {},
      enrichBestEffort: async target => {
        if (target.avatar) {
          target.avatarReady = !failAvatar;
        }
      },
      enrichAvatar: async () => !failAvatar,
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

    const delivered: ChatEvent[] = [];
    await gateway.start({
      onEvent: (_id, _eid, event) => delivered.push(event),
      onTyping: () => {},
    });

    fake.emitParticipantUpdate({
      kind: 'participant',
      chatId,
      userId: 'u2',
      role: 'admin',
      tag: '风纪委员',
      removed: false,
    });

    fake.emitLiveMessage({
      ...msg(chatId, 1, 'hello', 'u1'),
      sender: { id: 'u1', firstName: 'Alice', isBot: false, avatarPhotoId: 'p1' },
    });
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(delivered[0]?.payload).toMatchObject({
      type: 'message',
      sender: { id: 'u1', displayName: 'Alice', role: 'creator', tag: '群主', avatarPhotoId: 'p1' },
    });

    failAvatar = true;
    fake.emitLiveMessage({
      ...msg(chatId, 2, 'hi', 'u2'),
      sender: { id: 'u2', firstName: 'Bob', isBot: false, avatarPhotoId: 'p2' },
    });
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(delivered[1]?.payload).toMatchObject({
      type: 'message',
      sender: { id: 'u2', displayName: 'Bob', role: 'admin', tag: '风纪委员' },
    });
    expect(delivered[1]?.payload.type === 'message' ? delivered[1].payload.sender?.avatarPhotoId : 'bad').toBeUndefined();

    const avatarBuf = await gateway.downloadUserAvatar?.('u1', 'p1');
    expect(avatarBuf).toEqual(Buffer.from('full-res-avatar'));
    expect(avatarDownloads).toEqual([{ userId: 'u1', photoId: 'p1' }]);

    fake.emitLiveMessage({
      ...msg(chatId, 3, 'retry later', 'u1'),
      sender: { id: 'u1', firstName: 'Alice', isBot: false, avatarPhotoId: 'p-new-flaky' },
    });
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(delivered[2]?.payload).toMatchObject({
      type: 'message',
      sender: { id: 'u1', avatarPhotoId: 'p1' },
    });

    await gateway.stop();
  });

  it('syncs chat profile on startup only when missing or drifted, preserves prior avatar on enrichment failure, and handles live title/photo/pin/unpin updates with deduplication', async () => {
    const chatId = '-1009';
    const mem = createMemoryPlatformStore();
    const chatAvatarDownloads: Array<{ chatId: string; photoId: string }> = [];
    const latestPinnedByChat = new Map<string, TelegramMessage | undefined>();

    const fake = createFakeClients({
      chatProfiles: new Map([
        [chatId, {
          title: 'Initial Lounge',
          avatarPhotoId: 'cp1',
          pinnedMessageId: 50,
          pinnedMessage: msg(chatId, 50, 'Pre-join rules', 'u1'),
        }],
      ]),
      latestPinnedByChat,
      downloadChatProfilePhoto: async (targetChat, options) => {
        chatAvatarDownloads.push({ chatId: targetChat, photoId: options.photoId });
        return Buffer.from('chat-avatar-bytes');
      },
    });

    let failAvatar = false;
    const enrichBestEffort = vi.fn<InboundEnrichmentPipeline['enrichBestEffort']>(async () => {});
    const enrichAvatar = vi.fn<InboundEnrichmentPipeline['enrichAvatar']>(async () => !failAvatar);
    const enricher: InboundEnrichmentPipeline = {
      enrichRequired: async () => {},
      enrichBestEffort,
      enrichAvatar,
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

    const delivered: ChatEvent[] = [];
    await gateway.start({
      onEvent: (_id, _eid, event) => delivered.push(event),
      onTyping: () => {},
    });

    expect(delivered).toHaveLength(1);
    expect(enrichAvatar).toHaveBeenCalledTimes(1);
    expect(enrichBestEffort).not.toHaveBeenCalled();
    expect(delivered[0]!.payload).toEqual({
      type: 'chat_profile',
      origin: 'sync',
      profile: {
        title: 'Initial Lounge',
        avatarPhotoId: 'cp1',
        pinnedMessage: {
          messageId: '50',
          sender: { id: 'u1', displayName: 'Alice', isBot: false },
          plainText: 'Pre-join rules',
          timestampSec: 1_700_000_050,
        },
      },
    });

    fake.emitLiveMessage({
      chatId,
      messageId: 60,
      sender: { id: 'u1', firstName: 'Alice', isBot: false },
      date: 1_700_000_060,
      text: '',
      newChatTitle: 'Dev Lounge',
    });
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(delivered).toHaveLength(2);
    expect(delivered[1]!.payload).toMatchObject({
      type: 'chat_profile',
      origin: 'live',
      actor: { id: 'u1', displayName: 'Alice' },
      profile: { title: 'Dev Lounge', avatarPhotoId: 'cp1' },
    });

    failAvatar = true;
    fake.emitLiveMessage({
      chatId,
      messageId: 61,
      sender: { id: 'u1', firstName: 'Alice', isBot: false },
      date: 1_700_000_061,
      text: '',
      newChatPhoto: true,
      newChatPhotoId: 'cp-flaky',
    });
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(delivered).toHaveLength(2);

    failAvatar = false;
    fake.emitLiveMessage({
      chatId,
      messageId: 62,
      sender: { id: 'u1', firstName: 'Alice', isBot: false },
      date: 1_700_000_062,
      text: '',
      newChatPhoto: true,
      newChatPhotoId: 'cp2',
    });
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(delivered).toHaveLength(3);
    expect(delivered[2]!.payload).toMatchObject({
      type: 'chat_profile',
      origin: 'live',
      profile: { title: 'Dev Lounge', avatarPhotoId: 'cp2' },
    });

    fake.emitLiveMessage({
      chatId,
      messageId: 63,
      sender: { id: 'u1', firstName: 'Alice', isBot: false },
      date: 1_700_000_063,
      text: '',
      deleteChatPhoto: true,
    });
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(delivered).toHaveLength(4);
    expect(delivered[3]!.payload.type === 'chat_profile' ? delivered[3]!.payload.profile.avatarPhotoId : 'bad').toBeUndefined();

    fake.emitLiveMessage(msg(chatId, 64, 'New announcement', 'u2'));
    // Telegram emits both MessageActionPinMessage and UpdatePinnedChannelMessages for a single pin.
    fake.emitLiveMessage({
      chatId,
      messageId: 65,
      sender: { id: 'u1', firstName: 'Alice', isBot: false },
      date: 1_700_000_065,
      text: '',
      pinnedMessage: { messageId: 64 },
    });
    fake.emitPinnedUpdate({ chatId, pinned: true, messageIds: [64] });
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(delivered).toHaveLength(6);
    expect(delivered[5]!.payload).toEqual({
      type: 'chat_profile',
      origin: 'live',
      actor: { id: 'u1', displayName: 'Alice', isBot: false },
      profile: {
        title: 'Dev Lounge',
        pinnedMessage: {
          messageId: '64',
          sender: { id: 'u2', displayName: 'Alice', isBot: false },
          plainText: 'New announcement',
          timestampSec: 1_700_000_064,
        },
      },
    });

    fake.emitPinnedUpdate({ chatId, pinned: false, messageIds: [50] });
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(delivered).toHaveLength(6);

    latestPinnedByChat.set(chatId, msg(chatId, 50, 'Pre-join rules', 'u1'));
    fake.emitPinnedUpdate({ chatId, pinned: false, messageIds: [64] });
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(delivered).toHaveLength(7);
    expect(delivered[6]!.payload).toMatchObject({
      type: 'chat_profile',
      origin: 'live',
      profile: {
        title: 'Dev Lounge',
        pinnedMessage: { messageId: '50', plainText: 'Pre-join rules' },
      },
    });

    latestPinnedByChat.set(chatId, undefined);
    fake.emitPinnedUpdate({ chatId, pinned: false, messageIds: [50] });
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(delivered).toHaveLength(8);
    expect(delivered[7]!.payload).toEqual({
      type: 'chat_profile',
      origin: 'live',
      profile: { title: 'Dev Lounge' },
    });

    const chatBuf = await gateway.downloadChatAvatar?.(chatId, 'cp2');
    expect(chatBuf).toEqual(Buffer.from('chat-avatar-bytes'));
    expect(chatAvatarDownloads).toEqual([{ chatId, photoId: 'cp2' }]);

    await gateway.stop();

    const fakeRestart = createFakeClients({
      chatProfiles: new Map([[chatId, { title: 'Dev Lounge' }]]),
    });
    const restarted = createTelegramGateway({
      clients: fakeRestart.clients,
      store: mem.store,
      enricher,
      readFile,
      configuredChatIds: new Set([chatId]),
      moderationEnabledChatIds: new Set(),
      logger,
    });
    const deliveredAfterRestart: ChatEvent[] = [];
    await restarted.start({
      onEvent: (_id, _eid, event) => deliveredAfterRestart.push(event),
      onTyping: () => {},
    });
    expect(deliveredAfterRestart).toHaveLength(0);
    await restarted.stop();
  });

  it('scopes lastReadyUserAvatar per chat and updates it strictly in commit order for configured chats only', async () => {
    const chatA = '-1010';
    const chatB = '-1011';
    const unconfiguredChat = '-1012';
    const mem = createMemoryPlatformStore();
    const fake = createFakeClients({});

    let releaseFirstInChatB!: () => void;
    const firstInChatBGate = new Promise<void>(resolve => { releaseFirstInChatB = resolve; });

    const enricher: InboundEnrichmentPipeline = {
      enrichRequired: async () => {},
      enrichBestEffort: async target => {
        if (!target.avatar) return;
        if (target.chatId === chatA) {
          target.avatarReady = true;
          return;
        }
        if (target.chatId === chatB && target.messageId === '1') {
          target.avatarReady = false;
          return;
        }
        if (target.chatId === chatB && target.messageId === '2') {
          await firstInChatBGate;
          target.avatarReady = true;
          return;
        }
        if (target.chatId === chatB && target.messageId === '3') {
          target.avatarReady = false;
        }
      },
      enrichAvatar: async () => true,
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

    const delivered: ChatEvent[] = [];
    await gateway.start({
      onEvent: (_id, _eid, event) => delivered.push(event),
      onTyping: () => {},
    });

    // User u1 succeeds with p1 in chatA (e.g. without imageToText) and also sends in unconfiguredChat.
    fake.emitLiveMessage({
      ...msg(chatA, 1, 'hello from A', 'u1'),
      sender: { id: 'u1', firstName: 'Alice', isBot: false, avatarPhotoId: 'p1' },
    });
    fake.emitLiveMessage({
      ...msg(unconfiguredChat, 1, 'hello from unconfigured', 'u1'),
      sender: { id: 'u1', firstName: 'Alice', isBot: false },
    });
    await new Promise(resolve => setTimeout(resolve, 25));

    // In chatB, u1's avatar p1 fails enrichment -> must NOT inherit chatA's p1.
    fake.emitLiveMessage({
      ...msg(chatB, 1, 'first in B', 'u1'),
      sender: { id: 'u1', firstName: 'Alice', isBot: false, avatarPhotoId: 'p1' },
    });
    await new Promise(resolve => setTimeout(resolve, 25));

    // Concurrent prepare in chatB: msg 3 (p2, fails immediately) finishes prepare BEFORE msg 2 (p1, succeeds later).
    // Strict commit ordering must record p1 on msg 2 commit and preserve p1 on msg 3 commit.
    fake.emitLiveMessage({
      ...msg(chatB, 2, 'second in B', 'u1'),
      sender: { id: 'u1', firstName: 'Alice', isBot: false, avatarPhotoId: 'p1' },
    });
    fake.emitLiveMessage({
      ...msg(chatB, 3, 'third in B', 'u1'),
      sender: { id: 'u1', firstName: 'Alice', isBot: false, avatarPhotoId: 'p2' },
    });
    await new Promise(resolve => setTimeout(resolve, 15));
    releaseFirstInChatB();
    await new Promise(resolve => setTimeout(resolve, 25));

    const byKey = new Map(
      delivered
        .filter((e): e is ChatEvent<Extract<ChatEvent['payload'], { type: 'message' }>> => e.payload.type === 'message')
        .map(e => [`${e.chatId}:${e.payload.messageId}`, e.payload.sender?.avatarPhotoId]),
    );
    expect(byKey.get(`${chatA}:1`)).toBe('p1');
    expect(byKey.get(`${chatB}:1`)).toBeUndefined();
    expect(byKey.get(`${chatB}:2`)).toBe('p1');
    expect(byKey.get(`${chatB}:3`)).toBe('p1');

    await gateway.stop();
  });

  it('syncChatProfiles catches only fetchChatProfile RPC errors, propagates store/handler errors, and commits before caching', async () => {
    const chatRpcErr = '-1020';
    const chatOk = '-1021';
    const mem = createMemoryPlatformStore();
    const fakeRpcFail = createFakeClients({
      fetchChatProfile: async chatId => {
        if (chatId === chatRpcErr) throw new Error('NETWORK_TIMEOUT');
        return { title: 'Healthy Chat' };
      },
    });

    const gwRpc = createTelegramGateway({
      clients: fakeRpcFail.clients,
      store: mem.store,
      readFile,
      configuredChatIds: new Set([chatRpcErr, chatOk]),
      moderationEnabledChatIds: new Set(),
      logger,
    });
    const delivered: ChatEvent[] = [];
    await gwRpc.start({
      onEvent: (_id, _eid, event) => delivered.push(event),
      onTyping: () => {},
    });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.chatId).toBe(chatOk);
    await gwRpc.stop();

    // Local SQLite / persistEvent error must propagate AND must not poison chatProfileCache.
    const chatDbErr = '-1022';
    const memDbErr = createMemoryPlatformStore();
    let failPersist = true;
    let remoteProfile: TelegramChatProfile | null = { title: 'Remote Title' };
    const wrappedStore: PlatformStore = {
      ...memDbErr.store,
      persistEvent: event => {
        if (failPersist && event.payload.type === 'chat_profile')
          throw new Error('SQLITE_FULL');
        return memDbErr.store.persistEvent(event);
      },
    };
    const fakeDbErr = createFakeClients({
      fetchChatProfile: async () => remoteProfile,
    });
    const gwDbErr = createTelegramGateway({
      clients: fakeDbErr.clients,
      store: wrappedStore,
      readFile,
      configuredChatIds: new Set([chatDbErr]),
      moderationEnabledChatIds: new Set(),
      logger,
    });
    await expect(gwDbErr.start({ onEvent: () => {}, onTyping: () => {} })).rejects.toThrow('SQLITE_FULL');

    // Verify chatProfileCache on the SAME gateway instance was NOT poisoned before persistEvent threw:
    // skip startup sync (remoteProfile = null) and emit a live rename to 'Remote Title'; if cache had
    // been written prior to persistEvent failure, deduplication would falsely drop this live update.
    failPersist = false;
    remoteProfile = null;
    const liveDelivered: ChatEvent[] = [];
    await gwDbErr.start({
      onEvent: (_id, _eid, event) => liveDelivered.push(event),
      onTyping: () => {},
    });
    fakeDbErr.emitLiveMessage({
      chatId: chatDbErr,
      messageId: 1,
      sender: { id: 'u1', firstName: 'Alice', isBot: false },
      date: 1_700_000_001,
      text: '',
      newChatTitle: 'Remote Title',
    });
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(liveDelivered).toHaveLength(1);
    expect(liveDelivered[0]!.payload).toMatchObject({
      type: 'chat_profile',
      origin: 'live',
      profile: { title: 'Remote Title' },
    });
    await gwDbErr.stop();

    // Downstream onEvent handler errors during startup sync must also propagate (not be swallowed).
    const chatHandlerErr = '-1023';
    const fakeHandlerErr = createFakeClients({
      chatProfiles: new Map([[chatHandlerErr, { title: 'Sync Title' }]]),
    });
    const gwHandlerErr = createTelegramGateway({
      clients: fakeHandlerErr.clients,
      store: createMemoryPlatformStore().store,
      readFile,
      configuredChatIds: new Set([chatHandlerErr]),
      moderationEnabledChatIds: new Set(),
      logger,
    });
    await expect(gwHandlerErr.start({
      onEvent: () => { throw new Error('SESSION_DISPATCH_BUG'); },
      onTyping: () => {},
    })).rejects.toThrow('SESSION_DISPATCH_BUG');
    await gwHandlerErr.stop();
  });

  it('propagates transient fetchMessage errors in resolvePinnedMessage without persisting empty snapshots, while falling back on missing or inaccessible messages', async () => {
    const chatId = '-1030';
    const mem = createMemoryPlatformStore();
    let fetchMode: 'transient' | 'missing' | 'inaccessible' = 'transient';
    const fake = createFakeClients({
      fetchMessage: async () => {
        if (fetchMode === 'transient') throw new Error('FLOOD_WAIT_TEMP');
        if (fetchMode === 'inaccessible') {
          const req = new Api.channels.GetMessages({
            channel: new Api.InputChannel({ channelId: bigInt(1030), accessHash: bigInt(0) }),
            id: [new Api.InputMessageID({ id: 70 })],
          });
          throw new ChannelPrivateError({ request: req });
        }
        return undefined;
      },
    });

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

    // Transient RPC failure must NOT persist an empty pinned snapshot or poison cache.
    fake.emitPinnedUpdate({ chatId, pinned: true, messageIds: [70] });
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(delivered).toHaveLength(0);

    // Missing remote message (undefined) falls back cleanly to empty plainText snapshot.
    fetchMode = 'missing';
    fake.emitPinnedUpdate({ chatId, pinned: true, messageIds: [70] });
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.payload).toEqual({
      type: 'chat_profile',
      origin: 'live',
      profile: { pinnedMessage: { messageId: '70', plainText: '' } },
    });

    // Typed inaccessible-chat error also falls back to empty plainText snapshot.
    fetchMode = 'inaccessible';
    fake.emitPinnedUpdate({ chatId, pinned: true, messageIds: [71] });
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(delivered).toHaveLength(2);
    expect(delivered[1]!.payload).toEqual({
      type: 'chat_profile',
      origin: 'live',
      profile: { pinnedMessage: { messageId: '71', plainText: '' } },
    });

    await gateway.stop();
  });

  it('sends in-context stickers/animations via bot, wires lazy userbot download, forwards animation captions, and persists synthetic echoes with full metadata', async () => {
    const chatId = '-1031';
    const mem = createMemoryPlatformStore();
    const downloadMessageMedia = vi.fn(async () => Buffer.from('raw-animation-bytes'));
    const capturedCalls: Array<{ sticker: BotSticker; options: StickerSendOptions | undefined }> = [];

    const fake = createFakeClients({
      downloadMessageMedia,
      onSendSticker: async (_chatId, sticker, options) => {
        capturedCalls.push({ sticker, options });
        const bytes = await sticker.downloadMedia();
        expect(bytes).toEqual(Buffer.from('raw-animation-bytes'));
        return {
          messageId: 599 + capturedCalls.length,
          date: 1_700_005_999 + capturedCalls.length,
          text: options?.caption ? 'look!' : '',
          ...(options?.caption ? { entities: [{ type: 'bold' as const, offset: 0, length: 5 }] } : {}),
        };
      },
    });

    const gateway = createTelegramGateway({
      clients: fake.clients,
      store: mem.store,
      readFile,
      configuredChatIds: new Set([chatId]),
      moderationEnabledChatIds: new Set(),
      logger,
    });

    const stickerAttachment = {
      type: 'sticker' as const,
      mimeType: 'image/webp',
      fileName: 'cat.webp',
      width: 512,
      height: 512,
      thumbnailHash: 'sticker-thumb-hash',
      frameTimestamps: [0, 0.5],
      stickerSetName: 'Cute Cats',
      stickerSetShortName: 'CuteCatsPack',
      documentId: '777001',
      emoji: '🐱',
    };

    const sent = await gateway.sendSticker(chatId, {
      kind: 'message',
      sourceMessageId: '123',
      attachment: stickerAttachment,
    }, '55');

    expect(sent).toEqual({ messageId: '600', date: 1_700_006_000 });
    expect(capturedCalls[0]?.sticker.attachment).toEqual(stickerAttachment);
    expect(capturedCalls[0]?.options).toEqual({ replyToMessageId: 55 });
    expect(downloadMessageMedia).toHaveBeenCalledExactlyOnceWith(chatId, 123);
    expect(mem.events).toHaveLength(1);
    expect(mem.events[0]!.event.payload).toMatchObject({
      type: 'message',
      messageId: '600',
      replyToMessageId: '55',
      isSelfSent: true,
      plainText: '',
      attachments: [stickerAttachment],
    });

    const animationAttachment = {
      type: 'animation' as const,
      mimeType: 'video/mp4',
      fileName: 'dance.mp4',
      width: 320,
      height: 240,
      duration: 3,
      documentId: '888001',
    };
    const sentAnim = await gateway.sendSticker(chatId, {
      kind: 'message',
      sourceMessageId: '124',
      attachment: animationAttachment,
    }, '55', '<b>look!</b>');

    expect(sentAnim).toEqual({ messageId: '601', date: 1_700_006_001 });
    expect(capturedCalls[1]?.sticker.attachment).toEqual(animationAttachment);
    expect(capturedCalls[1]?.options).toEqual({ replyToMessageId: 55, caption: '<b>look!</b>' });
    expect(downloadMessageMedia).toHaveBeenLastCalledWith(chatId, 124);
    expect(mem.events).toHaveLength(2);
    expect(mem.events[1]!.event.payload).toMatchObject({
      type: 'message',
      messageId: '601',
      replyToMessageId: '55',
      isSelfSent: true,
      plainText: 'look!',
      content: [{ type: 'bold', children: [{ type: 'text', text: 'look!' }] }],
      attachments: [animationAttachment],
    });
  });

  it('forwards custom emojis embedded in richContent to inbound enrichment', async () => {
    const chatId = '-1001031';
    const mem = createMemoryPlatformStore();
    const fake = createFakeClients({});
    const seenCustomEmojis: ChatCustomEmoji[] = [];
    const enricher: InboundEnrichmentPipeline = {
      enrichRequired: async target => {
        seenCustomEmojis.push(...target.customEmojis);
      },
      enrichBestEffort: async () => {},
      enrichAvatar: async () => true,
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

    const delivered: ChatEvent[] = [];
    await gateway.start({
      onEvent: (_id, _eid, event) => delivered.push(event),
      onTyping: () => {},
    });

    fake.emitLiveMessage({
      ...msg(chatId, 80, '😎'),
      richContent: [
        { type: 'heading', level: 1, children: [{ type: 'custom_emoji', id: '9001', pack: 'CoolPack', fallback: '😎' }] },
      ],
    });
    await new Promise(resolve => setTimeout(resolve, 25));

    expect(seenCustomEmojis).toEqual([
      { id: '9001', fallback: '😎', pack: 'CoolPack' },
    ]);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.payload).toMatchObject({
      type: 'message',
      content: [
        { type: 'heading', level: 1, children: [{ type: 'custom_emoji', id: '9001', pack: 'CoolPack', fallback: '😎' }] },
      ],
    });

    await gateway.stop();
  });

  it('retries truncated live rich message fetches in strict per-chat FIFO order and aborts cleanly on stop()', async () => {
    vi.useFakeTimers();
    const chatId = '-1001032';
    const mem = createMemoryPlatformStore();
    let attempts = 0;
    const fake = createFakeClients({
      fetchRichMessageContent: async (_chatId, messageId) => {
        if (messageId === 1) {
          attempts++;
          if (attempts === 1) throw new Error('transient network error');
          return {
            text: 'Full body 😎',
            richContent: [
              { type: 'text', text: 'Full body ' },
              { type: 'custom_emoji', id: '9002', pack: 'FullPack', fallback: '😎' },
            ],
          };
        }
        return await new Promise<RichMessageContent | undefined>(() => {});
      },
    });
    const seenCustomEmojis: ChatCustomEmoji[] = [];
    const enricher: InboundEnrichmentPipeline = {
      enrichRequired: async target => {
        seenCustomEmojis.push(...target.customEmojis);
      },
      enrichBestEffort: async () => {},
      enrichAvatar: async () => true,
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

    const delivered: ChatEvent[] = [];
    await gateway.start({
      onEvent: (_id, _eid, event) => delivered.push(event),
      onTyping: () => {},
    });

    fake.emitLiveMessage({
      ...msg(chatId, 1, 'Partial'),
      richContent: [{ type: 'text', text: 'Partial' }],
      richContentTruncated: true,
    });
    fake.emitLiveMessage(msg(chatId, 2, 'After'));

    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toBe(1);
    expect(delivered).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(attempts).toBe(2);
    expect(delivered.map(e => (e.payload.type === 'message' ? [e.payload.messageId, e.payload.plainText] : []))).toEqual([
      ['1', 'Full body 😎'],
      ['2', 'After'],
    ]);
    expect(seenCustomEmojis).toEqual([
      { id: '9002', fallback: '😎', pack: 'FullPack' },
    ]);

    fake.emitLiveMessage({
      ...msg(chatId, 3, 'Hanging'),
      richContent: [{ type: 'text', text: 'Hanging' }],
      richContentTruncated: true,
    });
    await vi.advanceTimersByTimeAsync(0);
    await gateway.stop();
    expect(delivered).toHaveLength(2);
  });

  it('degrades gracefully on NonRetriableEnrichmentError and permanent Telegram RPC errors without freezing commitQueue', async () => {
    const chatId = '-1090';
    const mem = createMemoryPlatformStore();
    const fake = createFakeClients({});
    const attempts = new Map<string, number>();

    const enricher: InboundEnrichmentPipeline = {
      enrichRequired: async target => {
        attempts.set(target.messageId, (attempts.get(target.messageId) ?? 0) + 1);
        if (target.messageId === '1')
          throw new NonRetriableEnrichmentError('Animation file too large: 25MB');
        if (target.messageId === '2')
          throw new MessageIdInvalidError({ request: {} });
        if (target.messageId === '3')
          throw new Error('wrapped', { cause: new ChannelPrivateError({ request: {} }) });
      },
      enrichBestEffort: async () => {},
      enrichAvatar: async () => true,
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

    const delivered: Array<{ id: string; text: string }> = [];
    await gateway.start({
      onEvent: (_id, _eid, event) => {
        if (event.payload.type === 'message')
          delivered.push({ id: event.payload.messageId, text: event.payload.plainText });
      },
      onTyping: () => {},
    });

    fake.emitLiveMessage(msg(chatId, 1, 'huge gif'));
    fake.emitLiveMessage(msg(chatId, 2, 'deleted photo'));
    fake.emitLiveMessage(msg(chatId, 3, 'inaccessible channel'));
    fake.emitLiveMessage(msg(chatId, 4, 'normal follow-up'));

    await new Promise(resolve => setTimeout(resolve, 40));

    expect(attempts.get('1')).toBe(1);
    expect(attempts.get('2')).toBe(1);
    expect(attempts.get('3')).toBe(1);
    expect(attempts.get('4')).toBe(1);
    expect(delivered).toEqual([
      { id: '1', text: 'huge gif' },
      { id: '2', text: 'deleted photo' },
      { id: '3', text: 'inaccessible channel' },
      { id: '4', text: 'normal follow-up' },
    ]);

    await gateway.stop();
  });

  it('bounds transient retries during startup gap recovery so start() never deadlocks', async () => {
    vi.useFakeTimers();
    const chatId = '-1091';
    const mem = createMemoryPlatformStore();
    mem.store.persistEvent({
      chatId,
      receivedAtMs: 1_700_000_010_000,
      timestampSec: 1_700_000_010,
      utcOffsetMin: 0,
      payload: { type: 'message', messageId: '10', content: [{ type: 'text', text: 'old' }], plainText: 'old', attachments: [] },
    });

    const fake = createFakeClients({
      dialogTopIds: new Map([[chatId, 12]]),
      fetchedByRange: new Map([[`${chatId}:10:12`, [msg(chatId, 11, 'flaky'), msg(chatId, 12, 'ok')]]]),
    });

    let flakyAttempts = 0;
    const enricher: InboundEnrichmentPipeline = {
      enrichRequired: async target => {
        if (target.messageId === '11') {
          flakyAttempts++;
          throw new Error('Messages API 503: temporary outage');
        }
      },
      enrichBestEffort: async () => {},
      enrichAvatar: async () => true,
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
    const startPromise = gateway.start({
      onEvent: (_id, _eid, event) => {
        if (event.payload.type === 'message') delivered.push(event.payload.messageId);
      },
      onTyping: () => {},
    });
    await vi.runAllTimersAsync();
    await startPromise;

    expect(flakyAttempts).toBe(6);
    expect(delivered).toEqual(['11', '12']);
    await gateway.stop();
  });

  it('bounds resolvePinnedMessage and fetchLatestPinnedMessage RPC timeouts inside commitQueue', async () => {
    vi.useFakeTimers();
    const chatId = '-1092';
    const mem = createMemoryPlatformStore();
    const fake = createFakeClients({
      fetchMessage: () => new Promise(() => {}),
      fetchLatestPinnedMessage: () => new Promise(() => {}),
    });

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

    fake.emitPinnedUpdate({ chatId, messageIds: [500], pinned: true });
    fake.emitLiveMessage(msg(chatId, 501, 'after pin'));
    fake.emitPinnedUpdate({ chatId, messageIds: [500], pinned: false });
    fake.emitLiveMessage(msg(chatId, 502, 'after unpin'));

    await vi.advanceTimersByTimeAsync(15_000);

    expect(delivered.map(e => e.payload.type)).toEqual(['chat_profile', 'message', 'chat_profile', 'message']);
    expect(delivered[0]!.payload).toMatchObject({
      type: 'chat_profile',
      profile: { pinnedMessage: { messageId: '500', plainText: '' } },
    });
    expect(delivered[1]!.payload).toMatchObject({ type: 'message', messageId: '501' });
    expect(delivered[2]!.payload).toMatchObject({
      type: 'chat_profile',
      profile: {},
    });
    expect(delivered[3]!.payload).toMatchObject({ type: 'message', messageId: '502' });

    await gateway.stop();
  });

  it('resolves and enriches custom emoji reactions, forwards sender-aware typing + setTypingPolling, and records split sendMessage chunks', async () => {
    const chatId = '-1001033';
    const mem = createMemoryPlatformStore();
    const pollingCalls: Array<[string, boolean]> = [];
    const fake = createFakeClients({
      channelAdmins: new Map([[chatId, [{ userId: 'u2', role: 'admin', tag: 'Mod' }]]]),
      onSetTypingPolling: (cid, active) => { pollingCalls.push([cid, active]); },
      onSend: () => [
        { messageId: 910, date: 1_700_002_000, text: 'chunk 1' },
        { messageId: 911, date: 1_700_002_001, text: 'chunk 2' },
      ],
      userbotRaw: {
        getCustomEmojiDocuments: async () => [new Api.Document({
          id: bigInt('7777'),
          accessHash: bigInt(1),
          fileReference: Buffer.alloc(0),
          date: 0,
          mimeType: 'image/webp',
          size: bigInt(100),
          dcId: 1,
          attributes: [
            new Api.DocumentAttributeCustomEmoji({
              alt: '🐱',
              stickerset: new Api.InputStickerSetID({ id: bigInt(55), accessHash: bigInt(9) }),
            }),
          ],
        })],
        getStickerSet: async () => new Api.messages.StickerSet({
          set: new Api.StickerSet({
            id: bigInt(55),
            accessHash: bigInt(9),
            title: 'CatPack',
            shortName: 'catpack',
            count: 1,
            hash: 0,
          }),
          packs: [],
          keywords: [],
          documents: [],
        }),
      },
    });

    const seenCustomEmojis: ChatCustomEmoji[] = [];
    const enricher: InboundEnrichmentPipeline = {
      enrichRequired: async target => { seenCustomEmojis.push(...target.customEmojis); },
      enrichBestEffort: async () => {},
      enrichAvatar: async () => true,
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

    const delivered: ChatEvent[] = [];
    const typingSeen: Array<[string, string, boolean | undefined]> = [];
    await gateway.start({
      onEvent: (_id, _eid, event) => delivered.push(event),
      onTyping: (cid, uid, isBot) => typingSeen.push([cid, uid, isBot]),
    });

    expect(gateway.botUsername).toBe('cahciua_bot');

    fake.emitTyping({ chatId, userId: 'bot1' });
    fake.emitTyping({ chatId, userId: 'u2', isBot: false });
    expect(typingSeen).toEqual([
      [chatId, 'bot1', true],
      [chatId, 'u2', false],
    ]);

    gateway.setTypingPolling(chatId, true);
    gateway.setTypingPolling(chatId, false);
    expect(pollingCalls).toEqual([[chatId, true], [chatId, false]]);

    fake.emitReactionUpdate({
      chatId,
      messageId: 1,
      added: [{
        reaction: { kind: 'custom_emoji', customEmoji: { id: '7777' } },
        actor: { id: 'u2', firstName: 'Bob', username: 'bob', isBot: false },
      }],
      removed: [{
        reaction: { kind: 'emoji', emoji: '👍' },
        actor: { id: 'u1', firstName: 'Alice', isBot: false },
      }],
    });
    await new Promise(resolve => setTimeout(resolve, 25));

    expect(seenCustomEmojis).toEqual([
      { id: '7777', pack: 'CatPack', packId: 'catpack', fallback: '🐱' },
    ]);
    const reactionEvent = delivered.find(e => e.payload.type === 'reaction');
    expect(reactionEvent?.payload).toEqual({
      type: 'reaction',
      messageId: '1',
      added: [{
        reaction: { kind: 'custom_emoji', customEmoji: { id: '7777', pack: 'CatPack', packId: 'catpack', fallback: '🐱' } },
        actor: { id: 'u2', displayName: 'Bob', username: 'bob', isBot: false, role: 'admin', tag: 'Mod' },
      }],
      removed: [{
        reaction: { kind: 'emoji', emoji: '👍' },
        actor: { id: 'u1', displayName: 'Alice', isBot: false },
      }],
    });

    const sentRes = await gateway.sendMessage(chatId, 'very long text', '1');
    expect(sentRes).toEqual({ messageId: '910', date: 1_700_002_000 });
    const selfSent = mem.events.filter(row => row.event.payload.type === 'message' && row.event.payload.isSelfSent);
    expect(selfSent.map(row => row.event.payload.type === 'message' ? [row.event.payload.messageId, row.event.payload.replyToMessageId] : [])).toEqual([
      ['910', '1'],
      ['911', undefined],
    ]);

    await gateway.stop();
  });

  it('refreshes groupStickerPackId on UpdateChannel and emits chat_profile only when it changes', async () => {
    const chatId = '-100777';
    let currentPack: string | undefined = 'pack_v1';
    const mem = createMemoryPlatformStore();
    const fake = createFakeClients({
      fetchChatProfile: async () => ({
        title: 'Sticker Group',
        ...(currentPack ? { groupStickerPackId: currentPack } : {}),
      }),
    });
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
      onEvent: (_cid, _eid, event) => { delivered.push(event); },
      onTyping: () => {},
    });

    expect(delivered.filter(e => e.payload.type === 'chat_profile')).toHaveLength(1);

    fake.emitChannelUpdate(chatId);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(delivered.filter(e => e.payload.type === 'chat_profile')).toHaveLength(1);

    currentPack = 'pack_v2';
    fake.emitChannelUpdate(chatId);
    await new Promise(resolve => setTimeout(resolve, 20));
    const profileEvents = delivered.filter(e => e.payload.type === 'chat_profile');
    expect(profileEvents).toHaveLength(2);
    expect(profileEvents[1]?.payload).toMatchObject({
      type: 'chat_profile',
      origin: 'sync',
      profile: { title: 'Sticker Group', groupStickerPackId: 'pack_v2' },
    });

    await gateway.stop();
  });

  it('enriches the bot\'s own avatar on deduplicated echoes and stamps live memberCache tag/role onto synthetic self-sent messages', async () => {
    const chatId = '-100888';
    const mem = createMemoryPlatformStore();
    const enrichedAvatars: string[] = [];
    let nextId = 700;
    const fake = createFakeClients({
      channelAdmins: new Map([[chatId, [{ userId: 'bot1', role: 'admin', tag: 'Old Tag' }]]]),
      onSend: (_cid, text) => ({ messageId: nextId++, date: 1_700_005_000, text }),
    });
    const enricher: InboundEnrichmentPipeline = {
      enrichRequired: async () => {},
      enrichBestEffort: async target => {
        if (target.avatar) {
          enrichedAvatars.push(target.avatar.photoId);
          target.avatarReady = true;
        }
      },
      enrichAvatar: async () => true,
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
    await gateway.start({ onEvent: () => {}, onTyping: () => {} });

    await gateway.sendMessage(chatId, 'first');
    expect(mem.events[0]!.event.payload).toMatchObject({
      type: 'message',
      isSelfSent: true,
      sender: { id: 'bot1', role: 'admin', tag: 'Old Tag' },
    });

    // Authoritative userbot echo carries the bot's avatar; enriches and records observed self sender even though deduplicated.
    fake.emitLiveMessage({
      ...msg(chatId, 700, 'first', 'bot1'),
      sender: { id: 'bot1', firstName: 'Cahciua', username: 'cahciua_bot', isBot: true, avatarPhotoId: 'bot-av-1', tag: 'Old Tag' },
    });
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(enrichedAvatars).toEqual(['bot-av-1']);

    // Admin updates bot's tag via live participant update; next synthetic send immediately reflects the new tag + observed avatar.
    fake.emitParticipantUpdate({
      kind: 'participant',
      chatId,
      userId: 'bot1',
      role: 'admin',
      tag: 'New Tag',
      removed: false,
    });
    await gateway.sendMessage(chatId, 'second');
    const second = mem.events.find(e => e.event.payload.type === 'message' && e.event.payload.messageId === '701');
    expect(second?.event.payload).toMatchObject({
      type: 'message',
      isSelfSent: true,
      sender: { id: 'bot1', role: 'admin', tag: 'New Tag', avatarPhotoId: 'bot-av-1' },
    });

    await gateway.stop();
  });
});
