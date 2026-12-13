import bigInt from 'big-integer';
import { Api } from 'teleproto';
import { describe, expect, it, vi } from 'vitest';

import { createBotClient } from './bot';

const client = vi.hoisted(() => ({
  start: vi.fn(async () => {}),
  destroy: vi.fn(async () => {}),
  getMe: vi.fn(async () => ({ id: 123, firstName: 'Cahciua', username: 'cahciua_bot' })),
  addEventHandler: vi.fn(),
  invoke: vi.fn(async () => ({ chats: [new Api.Channel({ id: bigInt(1), accessHash: bigInt(123), title: 'chat', photo: new Api.ChatPhotoEmpty(), date: 0 })] })),
  sendMessage: vi.fn(),
  sendFile: vi.fn(),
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
    sendFile = client.sendFile;
    setTyping = client.setTyping;
    sendReaction = client.sendReaction;
  },
}));

const logger = {
  withContext: vi.fn(),
  withFields: vi.fn(),
  log: vi.fn(),
};
logger.withContext.mockReturnValue(logger);
logger.withFields.mockReturnValue(logger);

const bot = () => createBotClient({ apiId: 1, apiHash: 'hash', token: '123:token', sessionPath: '' }, logger as never);

describe('teleproto bot client', () => {
  it('sends plain text with HTML entities and no link preview', async () => {
    const sent = new Api.Message({ id: 5, date: 10, peerId: new Api.PeerChannel({ channelId: bigInt(1) }), message: 'hi' });
    client.sendMessage.mockResolvedValueOnce(sent);
    await expect(bot().sendMessage('-1001', '**hi**')).resolves.toEqual({ messageId: 5, date: 10, text: 'hi' });
    expect(client.sendMessage).toHaveBeenCalledWith(expect.objectContaining({ className: 'InputPeerChannel' }), {
      message: '<b>hi</b>', parseMode: 'html', replyTo: undefined, linkPreview: false,
    });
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
    await bot().sendAttachment('-1001', { type: 'animation', buffer: Buffer.from('gif') }, { caption: '**hi**' });
    expect(client.sendFile).toHaveBeenLastCalledWith(
      expect.objectContaining({ className: 'InputPeerChannel' }),
      expect.objectContaining({
        file: expect.objectContaining({ name: 'animation.mp4' }),
        caption: '<b>hi</b>',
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
});
