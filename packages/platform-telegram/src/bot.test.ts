import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { FileReferenceExpiredError, MessageNotModifiedError, ReactionInvalidError, StickersetInvalidError, UserNotParticipantError } from 'teleproto/errors';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createBotClient, DisallowedReactionError } from './bot';

const client = vi.hoisted(() => ({
  start: vi.fn(async () => {}),
  destroy: vi.fn(async () => {}),
  getMe: vi.fn(async () => ({ id: 123, firstName: 'Cahciua', username: 'cahciua_bot' })),
  addEventHandler: vi.fn(),
  invoke: vi.fn<(req?: unknown) => Promise<unknown>>(async () => ({ chats: [new Api.Channel({ id: bigInt(1), accessHash: bigInt(123), title: 'chat', photo: new Api.ChatPhotoEmpty(), date: 0 })] })),
  sendMessage: vi.fn(),
  forwardMessages: vi.fn(),
  editMessage: vi.fn(),
  sendFile: vi.fn(),
  uploadFile: vi.fn(),
  getStickerSet: vi.fn(),
  setTyping: vi.fn(),
  sendReaction: vi.fn(),
}));
vi.mock('teleproto/sessions', () => ({ StringSession: class {} }));
vi.mock('teleproto', async importOriginal => ({
  ...(await importOriginal<typeof import('teleproto')>()),
  TelegramClient: class {
    start = client.start;
    destroy = client.destroy;
    getMe = client.getMe;
    addEventHandler = client.addEventHandler;
    invoke = client.invoke;
    sendMessage = client.sendMessage;
    forwardMessages = client.forwardMessages;
    editMessage = client.editMessage;
    sendFile = client.sendFile;
    uploadFile = client.uploadFile;
    getStickerSet = client.getStickerSet;
    setTyping = client.setTyping;
    sendReaction = client.sendReaction;
  },
}));

const logger = {
  withContext: vi.fn(),
  withFields: vi.fn(),
  withError: vi.fn(),
  log: vi.fn(),
  debug: vi.fn(),
};
logger.withContext.mockReturnValue(logger);
logger.withFields.mockReturnValue(logger);
logger.withError.mockReturnValue(logger);

const channelResponse = () => ({
  chats: [new Api.Channel({ id: bigInt(1), accessHash: bigInt(123), title: 'chat', photo: new Api.ChatPhotoEmpty(), date: 0 })],
});

const bot = () => createBotClient({ apiId: 1, apiHash: 'hash', token: '123:token', sessionPath: '' }, logger as never);

const makeDocument = (id: string, accessHash: string, fileRef: string, mimeType = 'image/webp') => new Api.Document({
  id: bigInt(id),
  accessHash: bigInt(accessHash),
  fileReference: Buffer.from(fileRef),
  date: 100,
  mimeType,
  size: bigInt(256),
  dcId: 2,
  attributes: [],
});

const makeStickerSet = (shortName: string, documents: Api.TypeDocument[]) => new Api.messages.StickerSet({
  set: new Api.StickerSet({
    id: bigInt(10),
    accessHash: bigInt(20),
    title: 'Cute Cats',
    shortName,
    count: documents.length,
    hash: 0,
  }),
  packs: [],
  keywords: [],
  documents,
});

const makeSentMediaMessage = (id: number, doc?: Api.Document, message = '') => new Api.Message({
  id,
  date: 100 + id,
  peerId: new Api.PeerChannel({ channelId: bigInt(1) }),
  message,
  ...(doc ? { media: new Api.MessageMediaDocument({ document: doc }) } : {}),
});

describe('teleproto bot client', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    logger.withContext.mockReturnValue(logger);
    logger.withFields.mockReturnValue(logger);
    logger.withError.mockReturnValue(logger);
    client.invoke.mockImplementation(async (req?: unknown) => {
      if (req instanceof Api.channels.GetParticipant) return { participant: {}, chats: [], users: [] };
      return channelResponse();
    });
  });

  it('sends plain HTML with entities and no link preview, and routes rich HTML via Rich.html', async () => {
    const sent = new Api.Message({
      id: 5,
      date: 10,
      peerId: new Api.PeerChannel({ channelId: bigInt(1) }),
      message: 'hi',
      entities: [new Api.MessageEntityBold({ offset: 0, length: 2 })],
    });
    client.sendMessage.mockResolvedValueOnce(sent);
    await expect(bot().sendMessage('-1001', '<b>hi</b>')).resolves.toEqual([{
      messageId: 5,
      date: 10,
      text: 'hi',
      entities: [{ type: 'bold', offset: 0, length: 2 }],
    }]);
    expect(client.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ className: 'InputPeerChannel' }), {
      message: '<b>hi</b>', parseMode: 'html', replyTo: undefined, linkPreview: false,
    });

    const richSent = new Api.Message({
      id: 6,
      date: 11,
      peerId: new Api.PeerChannel({ channelId: bigInt(1) }),
      message: '',
    });
    richSent.richMessage = new Api.RichMessage({
      blocks: [new Api.PageBlockMath({ source: 'x^2' })],
      photos: [],
      documents: [],
    });
    client.sendMessage.mockResolvedValueOnce(richSent);
    await expect(bot().sendMessage('-1001', 'Check <math>x^2</math>')).resolves.toEqual([{
      messageId: 6,
      date: 11,
      text: 'x^2',
      richContent: [{ type: 'math_block', text: 'x^2' }],
    }]);
    expect(client.sendMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ className: 'InputPeerChannel' }),
      expect.objectContaining({
        richMessage: expect.any(Api.InputRichMessageHTML),
        linkPreview: false,
      }),
    );

    client.sendMessage.mockResolvedValueOnce(richSent);
    await bot().sendMessage(
      '-1001',
      '<h1>Note</h1><a href="tg://user?id=77">Bob</a> see <a href="https://t.me/c/1/42">msg</a>',
    );
    expect(client.invoke).toHaveBeenCalledWith(expect.any(Api.channels.GetParticipant));
    expect(client.sendMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ className: 'InputPeerChannel' }),
      expect.objectContaining({
        richMessage: expect.any(Api.InputRichMessageHTML),
        linkPreview: true,
      }),
    );
  });

  it('warms bot entity cache via channels.GetParticipant once per (chatId, userId) and handles expected misses vs unexpected errors', async () => {
    const instance = bot();
    const sent = new Api.Message({ id: 9, date: 20, peerId: new Api.PeerChannel({ channelId: bigInt(1) }), message: 'Hi Alice' });
    client.sendMessage.mockResolvedValue(sent);

    await instance.sendMessage('-1001', 'Hi <a href="tg://user?id=42">Alice</a>');
    await instance.sendMessage('-1001', 'Again <a href="tg://user?id=42">Alice</a>');

    const getParticipantCalls = client.invoke.mock.calls.filter(([req]) => req instanceof Api.channels.GetParticipant);
    expect(getParticipantCalls).toHaveLength(1);

    client.invoke.mockImplementationOnce(async () => {
      throw new UserNotParticipantError({
        request: new Api.channels.GetParticipant({
          channel: new Api.InputPeerChannel({ channelId: bigInt(1), accessHash: bigInt(123) }),
          participant: new Api.InputPeerUser({ userId: bigInt(99), accessHash: bigInt(0) }),
        }),
      });
    });
    await expect(instance.sendMessage('-1001', 'Hi <a href="tg://user?id=99">Ghost</a>')).resolves.toEqual([{
      messageId: 9,
      date: 20,
      text: 'Hi Alice',
    }]);

    const networkError = new Error('network down');
    client.invoke.mockRejectedValueOnce(networkError);
    await expect(instance.sendMessage('-1001', 'Hi <a href="tg://user?id=100">Oops</a>')).rejects.toBe(networkError);
  });

  it.each([
    ['photo.bin', 'photo.jpg'],
    ['photo.webp', 'photo.jpg'],
    ['holiday.JPEG', 'holiday.JPEG'],
    ['holiday.png', 'holiday.png'],
  ])('names a photo %s as %s so teleproto sends it as a photo', async (requested, expected) => {
    const sent = new Api.Message({ id: 7, date: 12, peerId: new Api.PeerChannel({ channelId: bigInt(1) }), message: '' });
    client.sendFile.mockResolvedValueOnce(sent);
    await bot().sendAttachment('-1001', { type: 'photo', buffer: Buffer.from('img') }, { fileName: requested });
    const [, params] = client.sendFile.mock.calls.at(-1)! as [unknown, { file: { name: string }; forceDocument: boolean }];
    expect(params.file.name).toBe(expected);
    expect(params.forceDocument).toBe(false);
  });

  it('keeps a document name verbatim and forces document delivery', async () => {
    const sent = new Api.Message({ id: 8, date: 13, peerId: new Api.PeerChannel({ channelId: bigInt(1) }), message: '' });
    client.sendFile.mockResolvedValueOnce(sent);
    await bot().sendAttachment('-1001', { type: 'document', buffer: Buffer.from('doc') }, { fileName: 'report.bin' });
    const [, params] = client.sendFile.mock.calls.at(-1)! as [unknown, { file: { name: string }; forceDocument: boolean }];
    expect(params.file.name).toBe('report.bin');
    expect(params.forceDocument).toBe(true);
  });

  it('sends voice, animation, and caption-free video_note with their per-type options', async () => {
    const sent = new Api.Message({ id: 6, date: 11, peerId: new Api.PeerChannel({ channelId: bigInt(1) }), message: '' });

    client.sendFile.mockResolvedValueOnce(sent);
    await expect(bot().sendAttachment('-1001', { type: 'voice', buffer: Buffer.from('voice') })).resolves.toMatchObject({ messageId: 6, date: 11 });
    expect(client.sendFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ className: 'InputPeerChannel' }),
      expect.objectContaining({ voiceNote: true, file: expect.objectContaining({ name: 'voice.ogg' }) }),
    );

    client.sendFile.mockResolvedValueOnce(sent);
    await bot().sendAttachment('-1001', { type: 'animation', buffer: Buffer.from('gif') }, { caption: '<h1>hi</h1><math>x</math>' });
    expect(client.sendFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ className: 'InputPeerChannel' }),
      expect.objectContaining({
        file: expect.objectContaining({ name: 'animation.mp4' }),
        caption: '<b>hi</b>\n<code>x</code>',
        parseMode: 'html',
        attributes: [expect.any(Api.DocumentAttributeAnimated)],
      }),
    );

    client.sendFile.mockResolvedValueOnce(sent);
    await bot().sendAttachment('-1001', { type: 'video_note', buffer: Buffer.from('round') }, { caption: 'ignored' });
    const [, videoNoteParams] = client.sendFile.mock.calls.at(-1)! as [unknown, Record<string, unknown>];
    expect(videoNoteParams).toMatchObject({
      videoNote: true,
      file: expect.objectContaining({ name: 'video-note.mp4' }),
    });
    expect(videoNoteParams).not.toHaveProperty('caption');
    expect(videoNoteParams).not.toHaveProperty('parseMode');

    for (const kind of ['video', 'audio'] as const) {
      client.sendFile.mockResolvedValueOnce(sent);
      await bot().sendAttachment('-1001', { type: kind, buffer: Buffer.from(kind) });
      const [, params] = client.sendFile.mock.calls.at(-1)! as [unknown, { file: { name: string }; forceDocument: boolean }];
      expect(params.file.name).toBe(`${kind}.bin`);
      expect(params.forceDocument).toBe(false);
    }
  });

  it('sends pack stickers via GetStickerSet, caches the pack, and refreshes once on FILE_REFERENCE_EXPIRED', async () => {
    const b = bot();
    const downloadMedia = vi.fn(async () => Buffer.from('should-not-download'));
    const attachment = {
      type: 'sticker' as const,
      documentId: '701',
      stickerSetName: 'Cute Cats',
      stickerSetShortName: 'CuteCatsPack',
      mimeType: 'image/webp',
    };

    client.getStickerSet
      .mockResolvedValueOnce(makeStickerSet('CuteCatsPack', [makeDocument('701', '1001', 'ref-v1')]))
      .mockResolvedValueOnce(makeStickerSet('CuteCatsPack', [makeDocument('701', '1001', 'ref-v2')]));

    client.sendFile
      .mockResolvedValueOnce(makeSentMediaMessage(21))
      .mockResolvedValueOnce(makeSentMediaMessage(22))
      .mockRejectedValueOnce(new FileReferenceExpiredError({ request: new Api.messages.SendMedia({ peer: new Api.InputPeerEmpty(), media: new Api.InputMediaEmpty(), message: '' }) }))
      .mockResolvedValueOnce(makeSentMediaMessage(23));

    await expect(b.sendSticker('-1001', { attachment, downloadMedia }, { replyToMessageId: 9 }))
      .resolves.toEqual({ messageId: 21, date: 121, text: '' });
    expect(client.getStickerSet).toHaveBeenCalledTimes(1);
    expect(client.getStickerSet).toHaveBeenLastCalledWith(
      expect.objectContaining({ className: 'InputStickerSetShortName', shortName: 'CuteCatsPack' }),
    );
    const [, firstParams] = client.sendFile.mock.calls[0]! as [unknown, { file: Api.InputMediaDocument; replyTo?: number }];
    expect(firstParams.file).toBeInstanceOf(Api.InputMediaDocument);
    expect(firstParams.file.id).toBeInstanceOf(Api.InputDocument);
    const firstDoc = firstParams.file.id as Api.InputDocument;
    expect(String(firstDoc.id)).toBe('701');
    expect(firstDoc.fileReference).toEqual(Buffer.from('ref-v1'));
    expect(firstParams.replyTo).toBe(9);

    await expect(b.sendSticker('-1001', { attachment, downloadMedia }))
      .resolves.toEqual({ messageId: 22, date: 122, text: '' });
    expect(client.getStickerSet).toHaveBeenCalledTimes(1);

    await expect(b.sendSticker('-1001', { attachment, downloadMedia }))
      .resolves.toEqual({ messageId: 23, date: 123, text: '' });
    expect(client.getStickerSet).toHaveBeenCalledTimes(2);
    const [, retriedParams] = client.sendFile.mock.calls[3]! as [unknown, { file: Api.InputMediaDocument }];
    expect((retriedParams.file.id as Api.InputDocument).fileReference).toEqual(Buffer.from('ref-v2'));
    expect(downloadMedia).not.toHaveBeenCalled();
  });

  it('falls back to download + re-upload when pack lookup fails with StickersetInvalidError or misses documentId', async () => {
    const b = bot();
    const downloadMedia = vi.fn(async () => Buffer.from('webp-bytes'));
    const deletedPackAttachment = {
      type: 'sticker' as const,
      documentId: '702',
      stickerSetShortName: 'DeletedPack',
      mimeType: 'image/webp',
      width: 512,
      height: 512,
      emoji: '🐱',
    };

    client.getStickerSet.mockRejectedValueOnce(new StickersetInvalidError({
      request: new Api.messages.GetStickerSet({ stickerset: new Api.InputStickerSetShortName({ shortName: 'DeletedPack' }), hash: 0 }),
    }));
    client.sendFile.mockResolvedValueOnce(makeSentMediaMessage(30, makeDocument('9001', '5001', 'bot-ref-1')));

    await expect(b.sendSticker('-1001', { attachment: deletedPackAttachment, downloadMedia }))
      .resolves.toEqual({ messageId: 30, date: 130, text: '' });
    expect(downloadMedia).toHaveBeenCalledTimes(1);
    const [, uploadParams] = client.sendFile.mock.calls[0]! as [unknown, { file: Buffer & { name: string }; attributes: Api.TypeDocumentAttribute[] }];
    expect(uploadParams.file.name).toBe('sticker.webp');
    expect(uploadParams.attributes).toEqual([
      expect.objectContaining({ className: 'DocumentAttributeSticker', alt: '🐱' }),
      expect.objectContaining({ className: 'DocumentAttributeImageSize', w: 512, h: 512 }),
    ]);

    const missingDocAttachment = {
      type: 'sticker' as const,
      documentId: '703',
      stickerSetShortName: 'OtherPack',
      mimeType: 'video/webm',
      width: 512,
      height: 512,
      duration: 2,
      emoji: '🔥',
    };
    client.getStickerSet.mockResolvedValueOnce(makeStickerSet('OtherPack', [makeDocument('999', '1', 'ref')]));
    client.sendFile.mockResolvedValueOnce(makeSentMediaMessage(31, makeDocument('9002', '5002', 'bot-ref-2', 'video/webm')));

    await expect(b.sendSticker('-1001', { attachment: missingDocAttachment, downloadMedia }))
      .resolves.toEqual({ messageId: 31, date: 131, text: '' });
    expect(downloadMedia).toHaveBeenCalledTimes(2);
    const [, webmParams] = client.sendFile.mock.calls[1]! as [unknown, { file: Buffer & { name: string }; attributes: Api.TypeDocumentAttribute[] }];
    expect(webmParams.file.name).toBe('sticker.webm');
    expect(webmParams.attributes).toEqual([
      expect.objectContaining({ className: 'DocumentAttributeSticker', alt: '🔥' }),
      expect.objectContaining({ className: 'DocumentAttributeVideo', w: 512, h: 512, duration: 2 }),
    ]);
  });

  it('downloads animations and packless TGS stickers, caches bot InputDocument, reuses it, and evicts on FILE_REFERENCE_EXPIRED', async () => {
    const b = bot();
    const downloadAnim = vi.fn(async () => Buffer.from('mp4-bytes'));
    const animationAttachment = {
      type: 'animation' as const,
      documentId: '801',
      mimeType: 'video/mp4',
      fileName: 'dance.mp4',
      width: 320,
      height: 240,
      duration: 4,
    };

    client.sendFile
      .mockResolvedValueOnce(makeSentMediaMessage(40, makeDocument('9501', '6001', 'anim-ref-1', 'video/mp4')))
      .mockResolvedValueOnce(makeSentMediaMessage(41, makeDocument('9501', '6001', 'anim-ref-1', 'video/mp4')))
      .mockRejectedValueOnce(new FileReferenceExpiredError({ request: new Api.messages.SendMedia({ peer: new Api.InputPeerEmpty(), media: new Api.InputMediaEmpty(), message: '' }) }))
      .mockResolvedValueOnce(makeSentMediaMessage(42, makeDocument('9502', '6002', 'anim-ref-2', 'video/mp4')));

    await expect(b.sendSticker('-1001', { attachment: animationAttachment, downloadMedia: downloadAnim }, { replyToMessageId: 5 }))
      .resolves.toEqual({ messageId: 40, date: 140, text: '' });
    expect(downloadAnim).toHaveBeenCalledTimes(1);
    const [, firstAnimParams] = client.sendFile.mock.calls[0]! as [unknown, { file: Buffer & { name: string }; attributes: Api.TypeDocumentAttribute[]; replyTo?: number }];
    expect(firstAnimParams.file.name).toBe('dance.mp4');
    expect(firstAnimParams.replyTo).toBe(5);
    expect(firstAnimParams.attributes).toEqual([
      expect.any(Api.DocumentAttributeAnimated),
      expect.objectContaining({ className: 'DocumentAttributeVideo', w: 320, h: 240, duration: 4, supportsStreaming: true }),
    ]);

    await expect(b.sendSticker('-1001', { attachment: animationAttachment, downloadMedia: downloadAnim }))
      .resolves.toEqual({ messageId: 41, date: 141, text: '' });
    expect(downloadAnim).toHaveBeenCalledTimes(1);
    const [, cachedAnimParams] = client.sendFile.mock.calls[1]! as [unknown, { file: Api.InputMediaDocument }];
    expect(cachedAnimParams.file).toBeInstanceOf(Api.InputMediaDocument);
    expect(cachedAnimParams.file.id).toBeInstanceOf(Api.InputDocument);
    expect(String((cachedAnimParams.file.id as Api.InputDocument).id)).toBe('9501');

    await expect(b.sendSticker('-1001', { attachment: animationAttachment, downloadMedia: downloadAnim }))
      .resolves.toEqual({ messageId: 42, date: 142, text: '' });
    expect(downloadAnim).toHaveBeenCalledTimes(2);

    const uploadedHandle = new Api.InputFile({ id: bigInt(1), parts: 1, name: 'sticker.tgs', md5Checksum: '' });
    client.uploadFile.mockResolvedValueOnce(uploadedHandle);
    client.sendFile.mockResolvedValueOnce(makeSentMediaMessage(43, makeDocument('9601', '6101', 'tgs-ref-1', 'application/x-tgsticker')));
    const downloadTgs = vi.fn(async () => Buffer.from('tgs-bytes'));

    await expect(b.sendSticker('-1001', {
      attachment: {
        type: 'sticker',
        documentId: '802',
        mimeType: 'application/x-tgsticker',
        width: 512,
        height: 512,
        emoji: '🎉',
      },
      downloadMedia: downloadTgs,
    })).resolves.toEqual({ messageId: 43, date: 143, text: '' });
    expect(client.uploadFile).toHaveBeenCalledTimes(1);
    const [, tgsParams] = client.sendFile.mock.calls[4]! as [unknown, { file: Api.InputMediaUploadedDocument }];
    expect(tgsParams.file).toBeInstanceOf(Api.InputMediaUploadedDocument);
    expect(tgsParams.file.mimeType).toBe('application/x-tgsticker');
    expect(tgsParams.file.attributes).toEqual([
      expect.objectContaining({ className: 'DocumentAttributeFilename', fileName: 'sticker.tgs' }),
      expect.objectContaining({ className: 'DocumentAttributeSticker', alt: '🎉' }),
      expect.objectContaining({ className: 'DocumentAttributeImageSize', w: 512, h: 512 }),
    ]);

    await expect(b.sendSticker('-1001', {
      attachment: { type: 'animation', mimeType: 'image/gif' },
      downloadMedia: async () => undefined,
    })).rejects.toThrow();
  });

  it('refreshes a stale cached sticker pack once when documentId is missing and evicts LRU packs past capacity', async () => {
    const b = bot();
    const downloadMedia = vi.fn(async () => Buffer.from('should-not-download'));
    const packDoc = (documentId: string, shortName = 'CuteCatsPack') => ({
      type: 'sticker' as const,
      documentId,
      stickerSetShortName: shortName,
      mimeType: 'image/webp',
    });

    client.getStickerSet
      .mockResolvedValueOnce(makeStickerSet('CuteCatsPack', [makeDocument('701', '1001', 'ref-1')]))
      .mockResolvedValueOnce(makeStickerSet('CuteCatsPack', [
        makeDocument('701', '1001', 'ref-1'),
        makeDocument('702', '1002', 'ref-2'),
      ]));
    client.sendFile
      .mockResolvedValueOnce(makeSentMediaMessage(50))
      .mockResolvedValueOnce(makeSentMediaMessage(51))
      .mockResolvedValueOnce(makeSentMediaMessage(52));

    await b.sendSticker('-1001', { attachment: packDoc('701'), downloadMedia });
    await b.sendSticker('-1001', { attachment: packDoc('702'), downloadMedia });
    await b.sendSticker('-1001', { attachment: packDoc('702'), downloadMedia });

    expect(client.getStickerSet).toHaveBeenCalledTimes(2);
    expect(downloadMedia).not.toHaveBeenCalled();
    const [, refreshedParams] = client.sendFile.mock.calls[1]! as [unknown, { file: Api.InputMediaDocument }];
    expect(String((refreshedParams.file.id as Api.InputDocument).id)).toBe('702');

    // Fill 128 distinct packs on a fresh bot, touch pack-0 so pack-1 is LRU, then add pack-128.
    const boundedBot = bot();
    client.getStickerSet.mockReset();
    client.sendFile.mockReset();
    client.getStickerSet.mockImplementation(async (input: Api.InputStickerSetShortName) =>
      makeStickerSet(input.shortName, [makeDocument(input.shortName.replace('pack-', ''), '10', 'ref')]));
    client.sendFile.mockImplementation(async () => makeSentMediaMessage(60));

    for (let i = 0; i < 128; i++)
      await boundedBot.sendSticker('-1001', { attachment: packDoc(String(i), `pack-${i}`), downloadMedia });
    expect(client.getStickerSet).toHaveBeenCalledTimes(128);

    // Promote pack-0 to MRU, then insert pack-128 to evict pack-1.
    await boundedBot.sendSticker('-1001', { attachment: packDoc('0', 'pack-0'), downloadMedia });
    expect(client.getStickerSet).toHaveBeenCalledTimes(128);

    await boundedBot.sendSticker('-1001', { attachment: packDoc('128', 'pack-128'), downloadMedia });
    expect(client.getStickerSet).toHaveBeenCalledTimes(129);

    // pack-0 remains cached; pack-1 was evicted and requires a refetch.
    await boundedBot.sendSticker('-1001', { attachment: packDoc('0', 'pack-0'), downloadMedia });
    expect(client.getStickerSet).toHaveBeenCalledTimes(129);

    await boundedBot.sendSticker('-1001', { attachment: packDoc('1', 'pack-1'), downloadMedia });
    expect(client.getStickerSet).toHaveBeenCalledTimes(130);
  });

  it('resolves animation filename from mimeType and forwards HTML captions only for animations', async () => {
    const b = bot();
    const downloadMedia = vi.fn(async () => Buffer.from('media-bytes'));

    client.sendFile
      .mockResolvedValueOnce(makeSentMediaMessage(70, makeDocument('9701', '7001', 'anim-ref', 'video/mp4'), 'cool'))
      .mockResolvedValueOnce(makeSentMediaMessage(71, makeDocument('9701', '7001', 'anim-ref', 'video/mp4'), 'again'))
      .mockResolvedValueOnce(makeSentMediaMessage(72))
      .mockResolvedValueOnce(makeSentMediaMessage(73))
      .mockResolvedValueOnce(makeSentMediaMessage(74));

    const mismatchedMp4 = {
      type: 'animation' as const,
      documentId: '810',
      mimeType: 'video/mp4',
      fileName: 'clip.gif',
    };
    await expect(b.sendSticker('-1001', { attachment: mismatchedMp4, downloadMedia }, {
      replyToMessageId: 5,
      caption: '<h1>cool</h1><a href="tg://user?id=55">Eve</a>',
    })).resolves.toEqual({ messageId: 70, date: 170, text: 'cool' });
    const [, mp4Params] = client.sendFile.mock.calls[0]! as [unknown, {
      file: Buffer & { name: string };
      caption?: string;
      parseMode?: string;
      replyTo?: number;
    }];
    expect(mp4Params.file.name).toBe('animation.mp4');
    expect(mp4Params.caption).toBe('<b>cool</b>\n<a href="tg://user?id=55">Eve</a>');
    expect(mp4Params.parseMode).toBe('html');
    expect(mp4Params.replyTo).toBe(5);
    expect(client.invoke).toHaveBeenCalledWith(expect.any(Api.channels.GetParticipant));

    // Reusing the cached bot document must also forward the rendered caption.
    await expect(b.sendSticker('-1001', { attachment: mismatchedMp4, downloadMedia }, {
      caption: '<i>again</i>',
    })).resolves.toEqual({ messageId: 71, date: 171, text: 'again' });
    expect(downloadMedia).toHaveBeenCalledTimes(1);
    const [, cachedParams] = client.sendFile.mock.calls[1]! as [unknown, {
      file: Api.InputMediaDocument;
      caption?: string;
      parseMode?: string;
    }];
    expect(cachedParams.file).toBeInstanceOf(Api.InputMediaDocument);
    expect(cachedParams.caption).toBe('<i>again</i>');
    expect(cachedParams.parseMode).toBe('html');

    await b.sendSticker('-1001', {
      attachment: { type: 'animation', mimeType: 'image/gif', fileName: 'clip.mp4' },
      downloadMedia,
    });
    expect((client.sendFile.mock.calls[2]![1] as { file: { name: string } }).file.name).toBe('animation.gif');

    await b.sendSticker('-1001', {
      attachment: { type: 'animation', mimeType: 'image/gif', fileName: 'loop.gif' },
      downloadMedia,
    });
    expect((client.sendFile.mock.calls[3]![1] as { file: { name: string } }).file.name).toBe('loop.gif');

    await b.sendSticker('-1001', {
      attachment: { type: 'sticker', mimeType: 'image/webp' },
      downloadMedia,
    }, { caption: '<a href="tg://user?id=56">ignored</a>' });
    const [, stickerParams] = client.sendFile.mock.calls[4]! as [unknown, Record<string, unknown>];
    expect(stickerParams).not.toHaveProperty('caption');
    expect(stickerParams).not.toHaveProperty('parseMode');
    expect(client.invoke.mock.calls.filter(([req]) => req instanceof Api.channels.GetParticipant)).toHaveLength(1);
  });

  it('splits long plain HTML messages across sequential sends with replyTo on the first chunk only', async () => {
    const b = bot();
    const firstPart = 'a'.repeat(3000);
    const secondPart = 'b'.repeat(2500);
    client.sendMessage
      .mockResolvedValueOnce(new Api.Message({ id: 201, date: 100, peerId: new Api.PeerChannel({ channelId: bigInt(1) }), message: firstPart }))
      .mockResolvedValueOnce(new Api.Message({ id: 202, date: 101, peerId: new Api.PeerChannel({ channelId: bigInt(1) }), message: secondPart }));

    const res = await b.sendMessage('-1001', `<b>${firstPart}\n\n${secondPart}</b>`, { replyToMessageId: 42 });
    expect(res).toEqual([
      { messageId: 201, date: 100, text: firstPart },
      { messageId: 202, date: 101, text: secondPart },
    ]);
    expect(client.sendMessage).toHaveBeenCalledTimes(2);
    expect(client.sendMessage).toHaveBeenNthCalledWith(1, expect.anything(), {
      message: `<b>${firstPart}</b>`,
      parseMode: 'html',
      replyTo: 42,
      linkPreview: false,
    });
    expect(client.sendMessage).toHaveBeenNthCalledWith(2, expect.anything(), {
      message: `<b>${secondPart}</b>`,
      parseMode: 'html',
      replyTo: undefined,
      linkPreview: false,
    });
  });

  it('validates and caches availableReactions (some/none/all), normalizes variation selectors, and handles ReactionInvalidError', async () => {
    const b = bot();
    const makeChannelFull = (availableReactions: Api.TypeChatReactions) => ({
      fullChat: new Api.ChannelFull({
        id: bigInt(1),
        about: '',
        readInboxMaxId: 0,
        readOutboxMaxId: 0,
        unreadCount: 0,
        chatPhoto: new Api.PhotoEmpty({ id: bigInt(0) }),
        notifySettings: new Api.PeerNotifySettings({}),
        botInfo: [],
        pts: 1,
        availableReactions,
      }),
      chats: [],
      users: [],
    });

    client.invoke.mockImplementation(async (req?: unknown) => {
      if (req instanceof Api.channels.GetFullChannel) {
        return makeChannelFull(new Api.ChatReactionsSome({
          reactions: [
            new Api.ReactionEmoji({ emoticon: '👍' }),
            new Api.ReactionEmoji({ emoticon: '❤' }),
          ],
        }));
      }
      return channelResponse();
    });

    // Passing ❤️ (with FE0F) matches ❤ and sends Telegram's canonical emoticon.
    await b.setMessageReaction('-1001', 10, '❤️');
    expect(client.sendReaction).toHaveBeenLastCalledWith(
      expect.anything(),
      10,
      [expect.objectContaining({ emoticon: '❤' })],
    );

    await expect(b.setMessageReaction('-1001', 10, '🔥')).rejects.toSatisfy((err: unknown) =>
      err instanceof DisallowedReactionError
      && err.message.includes('👍')
      && err.message.includes('❤')
      && err.allowedEmojis?.length === 2);
    expect(client.sendReaction).toHaveBeenCalledTimes(1);
    expect(client.invoke.mock.calls.filter(([r]) => r instanceof Api.channels.GetFullChannel)).toHaveLength(1);

    await b.setMessageReaction('-1001', 10, undefined);
    expect(client.sendReaction).toHaveBeenLastCalledWith(expect.anything(), 10, []);

    const bNone = bot();
    client.invoke.mockImplementation(async (req?: unknown) => {
      if (req instanceof Api.channels.GetFullChannel)
        return makeChannelFull(new Api.ChatReactionsNone());
      return channelResponse();
    });
    await expect(bNone.setMessageReaction('-1001', 10, '👍')).rejects.toSatisfy((err: unknown) =>
      err instanceof DisallowedReactionError && err.allowedEmojis?.length === 0);

    const bAll = bot();
    client.invoke.mockImplementation(async (req?: unknown) => {
      if (req instanceof Api.channels.GetFullChannel)
        return makeChannelFull(new Api.ChatReactionsAll({}));
      return channelResponse();
    });
    const invalidErr = new ReactionInvalidError({
      request: new Api.messages.SendReaction({
        peer: new Api.InputPeerChannel({ channelId: bigInt(1), accessHash: bigInt(123) }),
        msgId: 10,
      }),
    });
    client.sendReaction.mockRejectedValueOnce(invalidErr);
    await expect(bAll.setMessageReaction('-1001', 10, '🥞')).rejects.toSatisfy((err: unknown) =>
      err instanceof DisallowedReactionError && err.cause === invalidErr);
  });

  it('registers operator-only bot commands for chat admins and per-chat privileged UIDs while clearing public scopes', async () => {
    const opUser = new Api.User({
      id: bigInt('751414718'),
      accessHash: bigInt('999'),
      firstName: 'Menci',
    });
    const notMemberErr = new UserNotParticipantError({
      request: new Api.channels.GetParticipant({
        channel: new Api.InputPeerChannel({ channelId: bigInt(1), accessHash: bigInt(123) }),
        participant: new Api.InputPeerUser({ userId: bigInt('404'), accessHash: bigInt(0) }),
      }),
    });

    client.invoke.mockImplementation(async (req?: unknown) => {
      if (req instanceof Api.channels.GetChannels) return channelResponse();
      if (req instanceof Api.channels.GetParticipant) {
        const pid = (req.participant as Api.InputPeerUser).userId;
        if (pid.eq(bigInt('404'))) throw notMemberErr;
        return { participant: {}, chats: [], users: [opUser] };
      }
      if (req instanceof Api.messages.GetFullChat) {
        return { fullChat: {}, chats: [], users: [opUser] };
      }
      return true;
    });

    await bot().registerCommands({
      operatorCommands: [
        { command: 'status', description: 'Show status' },
        { command: 'offline', description: 'Go offline' },
      ],
      operatorUserIdsByChat: new Map([
        ['-1001', new Set(['751414718', '404'])],
        ['-2002', new Set(['751414718'])],
      ]),
    });

    const resetScopes = client.invoke.mock.calls
      .map(([req]) => req)
      .filter((req): req is Api.bots.ResetBotCommands => req instanceof Api.bots.ResetBotCommands)
      .map(req => req.scope?.className);
    expect(resetScopes).toEqual([
      'BotCommandScopeDefault',
      'BotCommandScopeChats',
      'BotCommandScopeUsers',
    ]);

    const setCalls = client.invoke.mock.calls
      .map(([req]) => req)
      .filter((req): req is Api.bots.SetBotCommands => req instanceof Api.bots.SetBotCommands);
    expect(setCalls).toHaveLength(3);
    expect(setCalls[0]!.scope).toBeInstanceOf(Api.BotCommandScopeChatAdmins);
    expect(setCalls[0]!.commands).toEqual([
      expect.objectContaining({ command: 'status', description: 'Show status' }),
      expect.objectContaining({ command: 'offline', description: 'Go offline' }),
    ]);

    const channelPeerUser = setCalls[1]!.scope as Api.BotCommandScopePeerUser;
    expect(channelPeerUser).toBeInstanceOf(Api.BotCommandScopePeerUser);
    expect(channelPeerUser.peer).toBeInstanceOf(Api.InputPeerChannel);
    expect((channelPeerUser.userId as Api.InputUser).userId.toString()).toBe('751414718');
    expect((channelPeerUser.userId as Api.InputUser).accessHash.toString()).toBe('999');

    const groupPeerUser = setCalls[2]!.scope as Api.BotCommandScopePeerUser;
    expect(groupPeerUser).toBeInstanceOf(Api.BotCommandScopePeerUser);
    expect(groupPeerUser.peer).toBeInstanceOf(Api.InputPeerChat);
    expect((groupPeerUser.userId as Api.InputUser).userId.toString()).toBe('751414718');
  });

  it('edits messages via plain/rich HTML, treats MessageNotModified as unchanged, and deletes supergroup/basic-group messages', async () => {
    const b = bot();
    const edited = new Api.Message({
      id: 42,
      date: 100,
      editDate: 150,
      peerId: new Api.PeerChannel({ channelId: bigInt(1) }),
      message: 'updated',
    });
    client.editMessage.mockResolvedValueOnce(edited);
    await expect(b.editMessage('-1001', 42, '<b>updated</b>')).resolves.toEqual({
      status: 'edited',
      message: { messageId: 42, date: 100, text: 'updated' },
      editDate: 150,
    });
    expect(client.editMessage).toHaveBeenCalledWith(expect.objectContaining({ className: 'InputPeerChannel' }), {
      message: 42,
      text: '<b>updated</b>',
      parseMode: 'html',
      linkPreview: false,
    });

    client.editMessage.mockRejectedValueOnce(new MessageNotModifiedError({} as never));
    await expect(b.editMessage('-1001', 42, '<b>updated</b>')).resolves.toEqual({ status: 'unchanged' });

    await expect(b.editMessage('-1001', 42, 'x'.repeat(5000))).rejects.toThrow(/too long/i);

    await b.deleteMessage('-1001', 42);
    expect(client.invoke).toHaveBeenCalledWith(expect.any(Api.channels.DeleteMessages));

    await b.deleteMessage('-2002', 43);
    expect(client.invoke).toHaveBeenCalledWith(expect.any(Api.messages.DeleteMessages));
  });

  it('uploads standalone static WebP stickers with InputStickerSetEmpty and image size attributes', async () => {
    const b = bot();
    const webp = Buffer.from('RIFF....WEBP');
    client.sendFile.mockResolvedValueOnce(new Api.Message({
      id: 88,
      date: 200,
      peerId: new Api.PeerChannel({ channelId: bigInt(1) }),
      message: '',
    }));

    const sent = await b.sendUploadedSticker('-1001', { buffer: webp, width: 512, height: 320 }, { replyToMessageId: 12 });
    expect(sent).toEqual({ messageId: 88, date: 200, text: '' });
    const [, params] = client.sendFile.mock.calls[0] as [unknown, { file: Buffer & { name?: string }; attributes: Api.TypeDocumentAttribute[]; replyTo?: number }];
    expect(params.file.name).toBe('sticker.webp');
    expect(params.replyTo).toBe(12);
    expect(params.attributes[0]).toBeInstanceOf(Api.DocumentAttributeSticker);
    const stickerAttr = params.attributes[0] as Api.DocumentAttributeSticker;
    expect(stickerAttr.alt).toBe('');
    expect(stickerAttr.stickerset).toBeInstanceOf(Api.InputStickerSetEmpty);
    expect(params.attributes[1]).toBeInstanceOf(Api.DocumentAttributeImageSize);
    expect((params.attributes[1] as Api.DocumentAttributeImageSize)).toMatchObject({ w: 512, h: 320 });
  });

  it('forwards single or multiple messages within the same chat with optional dropAuthor', async () => {
    const b = bot();
    client.forwardMessages.mockResolvedValueOnce([
      new Api.Message({
        id: 201,
        date: 500,
        peerId: new Api.PeerChannel({ channelId: bigInt(1) }),
        message: 'Arc<aea>',
        fwdFrom: new Api.MessageFwdHeader({
          date: 400,
          fromName: 'Chiyuki',
        }),
      }),
    ]);

    const forwarded = await b.forwardMessages('-1001', [100]);
    expect(client.forwardMessages).toHaveBeenCalledWith(
      expect.objectContaining({ className: 'InputPeerChannel' }),
      {
        messages: [100],
        fromPeer: expect.objectContaining({ className: 'InputPeerChannel' }),
      },
    );
    expect(forwarded).toEqual([
      expect.objectContaining({
        messageId: 201,
        date: 500,
        text: 'Arc<aea>',
        forwardInfo: { senderName: 'Chiyuki' },
      }),
    ]);

    client.forwardMessages.mockResolvedValueOnce([
      new Api.Message({
        id: 202,
        date: 501,
        peerId: new Api.PeerChannel({ channelId: bigInt(1) }),
        message: 'copy me',
      }),
    ]);
    await b.forwardMessages('-1001', [100, 101], { dropAuthor: true });
    expect(client.forwardMessages).toHaveBeenLastCalledWith(
      expect.objectContaining({ className: 'InputPeerChannel' }),
      {
        messages: [100, 101],
        fromPeer: expect.objectContaining({ className: 'InputPeerChannel' }),
        dropAuthor: true,
      },
    );
  });
});
