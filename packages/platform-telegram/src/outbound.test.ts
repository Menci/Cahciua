import type { ChatEvent, PlatformStore } from '@cahciua/contracts';
import { createLogg } from '@guiiai/logg';
import pLimit from 'p-limit';
import PQueue from 'p-queue';
import {
  MessageDeleteForbiddenError,
  MessageEditTimeExpiredError,
  MessageIdInvalidError,
  RPCError,
} from 'teleproto/errors';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createMessageAdapter } from './adaptation';
import type { BotClient } from './bot';
import { createInboundPipeline } from './inbound-pipeline';
import { captureIngressMetadata } from './ingress-meta';
import { createTelegramOutbound } from './outbound';
import type { UserbotClient } from './userbot';

describe('createTelegramOutbound editOwnMessage & deleteOwnMessage', () => {
  const botEditMessage = vi.fn();
  const botDeleteMessage = vi.fn();
  const botForwardMessages = vi.fn();
  const botSendAttachment = vi.fn();
  const botSendUploadedSticker = vi.fn();
  const userbotFetchMessage = vi.fn();
  const recordSelfDelete = vi.fn();
  const readFileMock = vi.fn(async () => Buffer.alloc(0));
  const persistedEvents: ChatEvent[] = [];

  const bot = {
    botInfo: () => ({ id: 999, firstName: 'Cahciua', username: 'cahciua_bot' }),
    editMessage: botEditMessage,
    deleteMessage: botDeleteMessage,
    forwardMessages: botForwardMessages,
    sendAttachment: botSendAttachment,
    sendUploadedSticker: botSendUploadedSticker,
  } as unknown as BotClient;

  const userbot = {
    fetchMessage: userbotFetchMessage,
  } as unknown as UserbotClient;

  const store: PlatformStore = {
    messageExists: vi.fn(() => true),
    persistEvent: vi.fn((event: ChatEvent) => {
      persistedEvents.push(event);
      return { id: persistedEvents.length, deduplicatedEcho: false };
    }),
    loadKnownChatIds: vi.fn(() => []),
    loadTopMessageId: vi.fn(() => undefined),
    loadLatestEventContent: vi.fn(() => undefined),
    loadForwardSource: vi.fn(() => undefined),
    loadMessageLinkPreviews: vi.fn(() => undefined),
    loadLatestChatProfile: vi.fn(() => undefined),
    loadPinnedMessage: vi.fn(() => undefined),
    findModerationAuthor: vi.fn(() => undefined),
    loadModerationMessageIds: vi.fn(() => []),
  };

  const makeOutbound = () => createTelegramOutbound({
    bot,
    userbot,
    botUserId: '999',
    store,
    adapter: createMessageAdapter(),
    readFile: readFileMock,
    recordSelfDelete,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    persistedEvents.length = 0;
  });

  it('refuses to delete messages authored by other users (local archive and remote fallback) without calling bot.deleteMessage', async () => {
    const outbound = makeOutbound();

    // Local archive shows another user authored message 10.
    (store.findModerationAuthor as ReturnType<typeof vi.fn>).mockReturnValueOnce({ userId: '42' });
    const res1 = await outbound.deleteOwnMessage('-1001', '10');
    expect(res1).toMatchObject({ status: 'rejected', reason: 'not_own_message' });
    expect(botDeleteMessage).not.toHaveBeenCalled();
    expect(userbotFetchMessage).not.toHaveBeenCalled();

    // Missing from local archive; remote fetch shows another user authored message 11.
    (store.findModerationAuthor as ReturnType<typeof vi.fn>).mockReturnValueOnce(undefined);
    userbotFetchMessage.mockResolvedValueOnce({
      chatId: '-1001',
      messageId: 11,
      sender: { id: '42', firstName: 'Alice', isBot: false },
      date: 100,
      text: 'hi',
    });
    const res2 = await outbound.deleteOwnMessage('-1001', '11');
    expect(res2).toMatchObject({ status: 'rejected', reason: 'not_own_message' });
    expect(botDeleteMessage).not.toHaveBeenCalled();

    // Missing from both local archive and Telegram.
    (store.findModerationAuthor as ReturnType<typeof vi.fn>).mockReturnValueOnce(undefined);
    userbotFetchMessage.mockResolvedValueOnce(undefined);
    const res3 = await outbound.deleteOwnMessage('-1001', '12');
    expect(res3).toMatchObject({ status: 'rejected', reason: 'unknown_message' });
    expect(botDeleteMessage).not.toHaveBeenCalled();
  });

  it('deletes verified bot-authored messages, records self-delete, and maps delete_forbidden cleanly', async () => {
    const outbound = makeOutbound();

    (store.findModerationAuthor as ReturnType<typeof vi.fn>).mockReturnValueOnce({ userId: '999' });
    botDeleteMessage.mockResolvedValueOnce(undefined);
    const ok = await outbound.deleteOwnMessage('-1001', '55');
    expect(ok).toEqual({ status: 'deleted', messageId: '55' });
    expect(botDeleteMessage).toHaveBeenCalledWith('-1001', 55);
    expect(recordSelfDelete).toHaveBeenCalledWith('-1001', 55);

    (store.findModerationAuthor as ReturnType<typeof vi.fn>).mockReturnValueOnce({ userId: '999' });
    botDeleteMessage.mockRejectedValueOnce(new MessageDeleteForbiddenError({} as never));
    const forbidden = await outbound.deleteOwnMessage('-1001', '56');
    expect(forbidden).toMatchObject({ status: 'rejected', reason: 'delete_forbidden' });
    expect(recordSelfDelete).toHaveBeenCalledTimes(1);
  });

  it('edits verified bot messages, preserves attachments on synthetic edit event, and handles unchanged/expired edits', async () => {
    const outbound = makeOutbound();

    // Rejects non-bot message before touching Telegram.
    (store.findModerationAuthor as ReturnType<typeof vi.fn>).mockReturnValueOnce({ userId: '42' });
    const rejected = await outbound.editOwnMessage('-1001', '20', 'new');
    expect(rejected).toMatchObject({ status: 'rejected', reason: 'not_own_message' });
    expect(botEditMessage).not.toHaveBeenCalled();

    // Successful edit preserves existing attachments and persists a synthetic edit event.
    (store.findModerationAuthor as ReturnType<typeof vi.fn>).mockReturnValueOnce({ userId: '999' });
    (store.loadLatestEventContent as ReturnType<typeof vi.fn>).mockReturnValueOnce({
      content: [{ type: 'text', text: 'old caption' }],
      attachments: [{ type: 'photo', width: 800, height: 600, thumbnailHash: 'abc' }],
    });
    botEditMessage.mockResolvedValueOnce({
      status: 'edited',
      message: { messageId: 21, date: 1000, text: 'updated caption' },
      editDate: 1050,
    });
    const edited = await outbound.editOwnMessage('-1001', '21', 'updated caption');
    expect(edited).toEqual({ status: 'edited', messageId: '21', editedAtSec: 1050 });
    expect(persistedEvents).toHaveLength(1);
    expect(persistedEvents[0]!.payload).toMatchObject({
      type: 'edit',
      messageId: '21',
      plainText: 'updated caption',
      sender: { id: '999' },
      attachments: [{ type: 'photo', width: 800, height: 600, thumbnailHash: 'abc' }],
    });

    // Unchanged text returns unchanged: true without writing a duplicate edit event.
    (store.findModerationAuthor as ReturnType<typeof vi.fn>).mockReturnValueOnce({ userId: '999' });
    botEditMessage.mockResolvedValueOnce({ status: 'unchanged' });
    const unchanged = await outbound.editOwnMessage('-1001', '21', 'updated caption');
    expect(unchanged).toMatchObject({ status: 'edited', messageId: '21', unchanged: true });
    expect(persistedEvents).toHaveLength(1);

    // Edit time expired maps to structured rejection.
    (store.findModerationAuthor as ReturnType<typeof vi.fn>).mockReturnValueOnce({ userId: '999' });
    botEditMessage.mockRejectedValueOnce(new MessageEditTimeExpiredError({} as never));
    const expired = await outbound.editOwnMessage('-1001', '21', 'too late');
    expect(expired).toMatchObject({ status: 'rejected', reason: 'edit_time_expired' });
  });

  it('deduplicates userbot delete echoes for message IDs already persisted by deleteOwnMessage', async () => {
    const queue = new PQueue({ concurrency: 1 });
    const onEvent = vi.fn();
    const pipeline = createInboundPipeline({
      userbot,
      botUserId: '999',
      store,
      adapter: createMessageAdapter(),
      metadataResolver: {} as never,
      memberCache: {} as never,
      webPageTracker: {} as never,
      profileSync: {} as never,
      prepareLimit: pLimit(1),
      getCommitQueue: () => queue,
      configuredChatIds: new Set(['-1001']),
      knownChats: new Set(['-1001']),
      stopSignal: new AbortController().signal,
      logger: createLogg('outbound-test'),
    });

    pipeline.markSelfDeleted('-1001', [55]);
    pipeline.enqueueChat('-1001', {
      kind: 'delete',
      chatId: '-1001',
      del: captureIngressMetadata({ chatId: '-1001', messageIds: [55, 56] }),
    }, { onEvent, onTyping: vi.fn() });
    await queue.onIdle();

    expect(persistedEvents).toHaveLength(1);
    expect(persistedEvents[0]!.payload).toEqual({ type: 'delete', messageIds: ['56'] });
    expect(onEvent).toHaveBeenCalledTimes(1);
  });

  it('sends in-memory buffer attachments without disk reads and uploads standalone WebP stickers', async () => {
    const outbound = makeOutbound();
    const imgBuf = Buffer.from([137, 80, 78, 71]);
    botSendAttachment.mockResolvedValueOnce({ messageId: 71, date: 500, text: 'hi' });

    const sentPhoto = await outbound.sendMessage('-1001', 'hi', '10', [
      { type: 'photo', buffer: imgBuf, fileName: 'generated-1.png' },
    ]);
    expect(sentPhoto).toEqual({ messageId: '71', date: 500 });
    expect(readFileMock).not.toHaveBeenCalled();
    expect(botSendAttachment).toHaveBeenCalledWith(
      '-1001',
      { type: 'photo', buffer: imgBuf },
      { replyToMessageId: 10, fileName: 'generated-1.png', caption: 'hi' },
    );

    const webpBuf = Buffer.from('RIFF....WEBP');
    botSendUploadedSticker.mockResolvedValueOnce({ messageId: 72, date: 501, text: '' });
    const sentSticker = await outbound.sendSticker(
      '-1001',
      { kind: 'upload', buffer: webpBuf, width: 512, height: 400 },
      '10',
    );
    expect(sentSticker).toEqual({ messageId: '72', date: 501 });
    expect(botSendUploadedSticker).toHaveBeenCalledWith(
      '-1001',
      { buffer: webpBuf, width: 512, height: 400 },
      { replyToMessageId: 10 },
    );
    expect(persistedEvents.at(-1)!.payload).toMatchObject({
      type: 'message',
      messageId: '72',
      isSelfSent: true,
      attachments: [{ type: 'sticker', mimeType: 'image/webp', width: 512, height: 400 }],
    });
  });

  it('forwards messages, enriches synthetic self-sent rows from source snapshot, strips forwardInfo on dropAuthor, and maps Telegram rejections', async () => {
    const outbound = makeOutbound();

    (store.loadForwardSource as ReturnType<typeof vi.fn>).mockReturnValueOnce({
      content: [{ type: 'text', text: 'Arc<aea>' }],
      plainText: 'Arc<aea>',
      attachments: [{ type: 'photo', width: 800, height: 600, thumbnailHash: 'hash-photo-1' }],
      sender: { id: '42', displayName: 'Alice', username: 'alice', isBot: false },
    });
    botForwardMessages.mockResolvedValueOnce([
      {
        messageId: 301,
        date: 700,
        text: 'Arc<aea>',
        attachments: [{ type: 'photo', width: 800, height: 600 }],
        forwardInfo: { fromUserId: '42' },
      },
    ]);

    const res = await outbound.forwardMessages('-1001', ['100']);
    expect(res).toEqual({ status: 'forwarded', messages: [{ messageId: '301', date: 700 }] });
    expect(persistedEvents.at(-1)!.payload).toMatchObject({
      type: 'message',
      messageId: '301',
      isSelfSent: true,
      plainText: 'Arc<aea>',
      attachments: [{ type: 'photo', width: 800, height: 600, thumbnailHash: 'hash-photo-1' }],
      forwardInfo: { fromUserId: '42', sender: { id: '42', displayName: 'Alice', username: 'alice' } },
    });

    // dropAuthor strips forwardInfo on the synthetic row.
    (store.loadForwardSource as ReturnType<typeof vi.fn>).mockReturnValueOnce({
      content: [{ type: 'text', text: 'Arc<aea>' }],
      plainText: 'Arc<aea>',
      attachments: [],
      sender: { id: '42', displayName: 'Alice', isBot: false },
    });
    botForwardMessages.mockResolvedValueOnce([{ messageId: 302, date: 701, text: 'Arc<aea>' }]);
    const copyRes = await outbound.forwardMessages('-1001', ['100'], { dropAuthor: true });
    expect(copyRes).toEqual({ status: 'forwarded', messages: [{ messageId: '302', date: 701 }] });
    const copyPayload = persistedEvents.at(-1)!.payload;
    expect(copyPayload.type === 'message' ? copyPayload.forwardInfo : 'wrong').toBeUndefined();

    // Telegram rejections map cleanly without throwing.
    botForwardMessages.mockRejectedValueOnce(new MessageIdInvalidError({} as never));
    expect(await outbound.forwardMessages('-1001', ['999'])).toMatchObject({
      status: 'rejected',
      reason: 'unknown_message',
    });

    botForwardMessages.mockRejectedValueOnce(new RPCError('CHAT_FORWARDS_RESTRICTED', {} as never, 400));
    expect(await outbound.forwardMessages('-1001', ['100'])).toMatchObject({
      status: 'rejected',
      reason: 'forwards_restricted',
    });

    botForwardMessages.mockResolvedValueOnce([]);
    expect(await outbound.forwardMessages('-1001', ['100'])).toMatchObject({
      status: 'rejected',
      reason: 'not_forwardable',
    });
  });
});
