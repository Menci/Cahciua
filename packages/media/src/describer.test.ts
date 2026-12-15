import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';

import { imageCacheKey } from '@cahciua/contracts';
import type { InboundMediaAttachment, MediaDescription } from '@cahciua/contracts';
import { callLlm, LlmHttpError } from '@cahciua/llm';
import type { LlmCallResult, LlmEndpoint } from '@cahciua/llm';
import { Format, initLogger, LogLevel, useLogger } from '@guiiai/logg';
import sharp from 'sharp';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createMediaDescriber } from './describer';

vi.mock('@cahciua/llm', async importOriginal => ({
  ...await importOriginal<typeof import('@cahciua/llm')>(),
  callLlm: vi.fn(),
}));

initLogger(LogLevel.Error, Format.Pretty);
const logger = useLogger('media-describer-test');

const model: LlmEndpoint = {
  apiBaseUrl: 'https://example.invalid',
  apiKey: 'test-key',
  model: 'test-vision',
  apiFormat: 'openai-chat',
};

const makePng = async (r: number, g: number, b: number): Promise<Buffer> =>
  await sharp({
    create: { width: 2, height: 2, channels: 3, background: { r, g, b } },
  }).png().toBuffer();

const makeWebp = async (r: number, g: number, b: number): Promise<Buffer> =>
  await sharp({
    create: { width: 4, height: 4, channels: 3, background: { r, g, b } },
  }).webp().toBuffer();

const makeGif = async (r: number, g: number, b: number): Promise<Buffer> =>
  await sharp({
    create: { width: 2, height: 2, channels: 3, background: { r, g, b } },
  }).gif().toBuffer();

const makeTgs = (): Buffer =>
  gzipSync(Buffer.from(JSON.stringify({
    v: '5.5.2',
    fr: 30,
    ip: 0,
    op: 6,
    w: 64,
    h: 64,
    layers: [
      { ty: 1, ind: 1, nm: 'red', sr: 1, ks: {}, ao: 0, sw: 64, sh: 64, sc: '#ff0000', ip: 0, op: 3, st: 0 },
      { ty: 1, ind: 2, nm: 'blue', sr: 1, ks: {}, ao: 0, sw: 64, sh: 64, sc: '#0000ff', ip: 3, op: 6, st: 0 },
    ],
  })));

const createDeferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
};

const llmReply = (text: string): LlmCallResult => ({
  entries: [],
  text,
  toolCalls: [],
  usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  forceApplied: false,
});

describe('createMediaDescriber', () => {
  const mockedCallLlm = vi.mocked(callLlm);

  beforeEach(() => {
    mockedCallLlm.mockReset();
  });

  it('skips attachments with existing thumbnails and generates thumbnails for static stickers at ingress', async () => {
    const describer = createMediaDescriber({
      policies: new Map([['c1', {}]]),
      logger,
      lookupDescription: () => null,
      persistDescription: () => {},
      getCustomEmojiInfo: async () => [],
    });

    const png = await makePng(40, 180, 90);
    const existingThumbAtt = Object.freeze<InboundMediaAttachment>({
      type: 'photo',
      thumbnailWebp: 'existing-thumb',
    });
    const staticStickerAtt = Object.freeze<InboundMediaAttachment>({ type: 'sticker', stickerSetName: 'Cats' });

    const enrichments = await describer.enrichInboundMedia({
      chatId: 'c1',
      attachments: Object.freeze([existingThumbAtt, staticStickerAtt]),
      customEmojis: [],
      caption: 'hi',
      downloadMedia: async () => png,
    });

    expect(enrichments).toEqual([
      {},
      { thumbnailWebp: expect.any(String) },
    ]);
  });

  it('enforces per-chat maxConcurrency, cross-chat inflight dedup, caching, error recovery, and high-detail support in describeImage', async () => {
    const cache = new Map<string, MediaDescription>();
    const gates = [createDeferred(), createDeferred(), createDeferred()];
    let started = 0;
    let active = 0;
    let peak = 0;

    mockedCallLlm.mockImplementation(async () => {
      const idx = started++;
      active++;
      peak = Math.max(peak, active);
      await gates[idx]!.promise;
      active--;
      return llmReply(`image ${idx}`);
    });

    const describer = createMediaDescriber({
      policies: new Map([
        ['c1', { image: { model, maxConcurrency: 1 } }],
        ['c2', { image: { model, maxConcurrency: 2 } }],
        ['c-no-image', {}],
      ]),
      logger,
      lookupDescription: hash => cache.get(hash) ?? null,
      persistDescription: record => { cache.set(record.hash, record); },
      getCustomEmojiInfo: async () => [],
    });

    const thumbs = await Promise.all([
      makeWebp(255, 0, 0),
      makeWebp(0, 255, 0),
      makeWebp(0, 0, 255),
    ]);

    const pending = Promise.all([
      describer.describeImage({ chatId: 'c1', buffer: thumbs[0]! }),
      describer.describeImage({ chatId: 'c2', buffer: thumbs[0]! }),
      describer.describeImage({ chatId: 'c1', buffer: thumbs[1]! }),
      describer.describeImage({ chatId: 'c1', buffer: thumbs[2]! }),
    ]);

    await vi.waitFor(() => expect(started).toBe(1));
    expect(active).toBe(1);
    gates[0]!.resolve();

    await vi.waitFor(() => expect(started).toBe(2));
    expect(peak).toBe(1);
    gates[1]!.resolve();

    await vi.waitFor(() => expect(started).toBe(3));
    expect(peak).toBe(1);
    gates[2]!.resolve();

    const [d0a, d0b, d1, d2] = await pending;
    expect(d0a).toBe('image 0');
    expect(d0b).toBe('image 0');
    expect(d1).toBe('image 1');
    expect(d2).toBe('image 2');
    expect(peak).toBe(1);
    expect(mockedCallLlm).toHaveBeenCalledTimes(3);
    expect(cache.get(imageCacheKey(thumbs[0]!))).toEqual({
      hash: imageCacheKey(thumbs[0]!),
      altText: 'image 0',
    });

    expect(await describer.describeImage({ chatId: 'c2', buffer: thumbs[0]! })).toBe('image 0');
    expect(mockedCallLlm).toHaveBeenCalledTimes(3);

    mockedCallLlm.mockResolvedValueOnce(llmReply('detailed transcription'));
    expect(await describer.describeImage({ chatId: 'c1', buffer: thumbs[0]!, detail: 'high' }))
      .toBe('detailed transcription');
    expect(mockedCallLlm).toHaveBeenCalledTimes(4);
    expect(mockedCallLlm.mock.calls[3]![0].system).not.toBe(mockedCallLlm.mock.calls[0]![0].system);

    const failingThumb = await makeWebp(10, 20, 30);
    mockedCallLlm
      .mockRejectedValueOnce(new Error('llm failure'))
      .mockResolvedValueOnce(llmReply('recovered alt text'));
    await expect(describer.describeImage({ chatId: 'c1', buffer: failingThumb }))
      .rejects.toThrow('llm failure');
    expect(cache.has(imageCacheKey(failingThumb))).toBe(false);
    expect(await describer.describeImage({ chatId: 'c1', buffer: failingThumb }))
      .toBe('recovered alt text');

    await expect(describer.describeImage({ chatId: 'c-no-image', buffer: failingThumb }))
      .rejects.toThrow();
  });

  it('shares a single animationToText concurrency queue and merged prompt across animations, animated stickers, and custom emojis', async () => {
    const cache = new Map<string, MediaDescription>();
    const gates = [createDeferred(), createDeferred(), createDeferred(), createDeferred()];
    let started = 0;
    let active = 0;
    let peak = 0;
    const seenSystems: string[] = [];

    mockedCallLlm.mockImplementation(async params => {
      const idx = started++;
      seenSystems.push(params.system);
      active++;
      peak = Math.max(peak, active);
      await gates[idx]!.promise;
      active--;
      return llmReply(`desc ${idx}`);
    });

    const emojiPng = await makePng(100, 150, 200);
    const gif = await makeGif(200, 50, 50);
    const tgs = makeTgs();
    const describer = createMediaDescriber({
      policies: new Map([['c1', {
        animation: { model, maxConcurrency: 1, maxFrames: 3 },
      }]]),
      logger,
      lookupDescription: hash => cache.get(hash) ?? null,
      persistDescription: record => { cache.set(record.hash, record); },
      getCustomEmojiInfo: async () => [
        {
          customEmojiId: 'ce-1',
          format: 'static',
          download: async () => emojiPng,
        },
        {
          customEmojiId: 'ce-2',
          format: 'animated',
          download: async () => tgs,
        },
      ],
    });

    const gifHash = createHash('sha256').update(gif).digest('hex');
    const tgsHash = createHash('sha256').update(tgs).digest('hex');

    const p1 = describer.enrichInboundMedia({
      chatId: 'c1',
      attachments: Object.freeze([
        Object.freeze<InboundMediaAttachment>({ type: 'animation', mimeType: 'image/gif' }),
      ]),
      customEmojis: [
        { id: 'ce-1', fallback: '😎', pack: 'CoolPack' },
        { id: 'ce-2', fallback: '🔥', pack: 'FirePack' },
      ],
      caption: 'look',
      downloadMedia: async () => gif,
    });
    const p2 = describer.enrichInboundMedia({
      chatId: 'c1',
      attachments: Object.freeze([
        Object.freeze<InboundMediaAttachment>({
          type: 'sticker',
          isAnimatedSticker: true,
          emoji: '🎉',
          stickerSetName: 'PartyPack',
        }),
      ]),
      customEmojis: [],
      caption: '',
      downloadMedia: async () => tgs,
    });

    await vi.waitFor(() => expect(started).toBe(1));
    expect(active).toBe(1);
    gates[0]!.resolve();

    await vi.waitFor(() => expect(started).toBe(2));
    expect(peak).toBe(1);
    gates[1]!.resolve();

    await vi.waitFor(() => expect(started).toBe(3));
    expect(peak).toBe(1);
    gates[2]!.resolve();

    await vi.waitFor(() => expect(started).toBe(4));
    expect(peak).toBe(1);
    gates[3]!.resolve();

    const [res1, res2] = await Promise.all([p1, p2]);
    expect(peak).toBe(1);
    expect(res1).toEqual([{ animationHash: gifHash }]);
    expect(res2).toEqual([{ animationHash: tgsHash }]);
    expect(cache.get(gifHash)?.altText).toBeTruthy();
    expect(cache.get(tgsHash)).toMatchObject({ hash: tgsHash, stickerSetName: 'PartyPack' });
    expect(cache.get('emoji:ce-1')).toMatchObject({ hash: 'emoji:ce-1', stickerSetName: 'CoolPack' });
    expect(cache.get('emoji:ce-2')).toMatchObject({ hash: 'emoji:ce-2', stickerSetName: 'FirePack' });

    expect(new Set(seenSystems).size).toBe(4);
    expect(mockedCallLlm.mock.calls.every(([params]) => params.label === 'animation-to-text')).toBe(true);
    expect(seenSystems.some(s => s.includes('look'))).toBe(true);
    expect(seenSystems.some(s => s.includes('PartyPack') && s.includes('🎉'))).toBe(true);
    expect(seenSystems.some(s => s.includes('CoolPack') && s.includes('😎'))).toBe(true);
    expect(seenSystems.some(s => s.includes('FirePack') && s.includes('🔥') && s.includes('animated custom emoji'))).toBe(true);
  });

  it('returns empty enrichments for empty attachments or chats without a policy', async () => {
    const cache = new Map<string, MediaDescription>();
    const downloadMedia = vi.fn(async () => await makePng(1, 2, 3));

    const describer = createMediaDescriber({
      policies: new Map([
        ['c-configured', {}],
      ]),
      logger,
      lookupDescription: hash => cache.get(hash) ?? null,
      persistDescription: record => { cache.set(record.hash, record); },
      getCustomEmojiInfo: async () => [],
    });

    const emptyRes = await describer.enrichInboundMedia({
      chatId: 'c-configured',
      attachments: Object.freeze([]),
      customEmojis: [],
      caption: '',
      downloadMedia,
    });
    expect(emptyRes).toEqual([]);
    expect(downloadMedia).not.toHaveBeenCalled();

    const noPolicyRes = await describer.enrichInboundMedia({
      chatId: 'c-unconfigured',
      attachments: Object.freeze([
        Object.freeze<InboundMediaAttachment>({ type: 'photo' }),
        Object.freeze<InboundMediaAttachment>({ type: 'animation' }),
      ]),
      customEmojis: [],
      caption: '',
      downloadMedia,
    });
    expect(noPolicyRes).toEqual([{}, {}]);
    expect(downloadMedia).not.toHaveBeenCalled();

    const thumbOnlyPhoto = Object.freeze<InboundMediaAttachment>({ type: 'photo' });
    const thumbOnlyDoc = Object.freeze<InboundMediaAttachment>({ type: 'document' });
    const configuredNoLlmRes = await describer.enrichInboundMedia({
      chatId: 'c-configured',
      attachments: Object.freeze([thumbOnlyPhoto, thumbOnlyDoc]),
      customEmojis: [],
      caption: '',
      downloadMedia,
    });
    expect(configuredNoLlmRes).toEqual([{ thumbnailWebp: expect.any(String) }, {}]);
    expect(thumbOnlyPhoto.thumbnailWebp).toBeUndefined();
  });

  it('propagates downloadMedia rejections during photo thumbnail generation', async () => {
    const describer = createMediaDescriber({
      policies: new Map([['c1', {}]]),
      logger,
      lookupDescription: () => null,
      persistDescription: () => {},
      getCustomEmojiInfo: async () => [],
    });

    await expect(describer.enrichInboundMedia({
      chatId: 'c1',
      attachments: Object.freeze([Object.freeze<InboundMediaAttachment>({ type: 'photo' })]),
      customEmojis: [],
      caption: '',
      downloadMedia: async () => { throw new Error('download failed'); },
    })).rejects.toThrow('download failed');
  });

  it('propagates AbortSignal to downloads and LLM calls without poisoning cache or swallowing aborts', async () => {
    const cache = new Map<string, MediaDescription>();
    const png = await makePng(80, 90, 100);

    // Pre-aborted signal short-circuits before download or LLM.
    const preAborted = new AbortController();
    preAborted.abort(new Error('already stopped'));
    const downloadSpy = vi.fn(async () => png);

    const describer = createMediaDescriber({
      policies: new Map([
        ['c1', { image: { model, maxConcurrency: 1 } }],
        ['c-thumb-only', {}],
      ]),
      logger,
      lookupDescription: hash => cache.get(hash) ?? null,
      persistDescription: record => { cache.set(record.hash, record); },
      getCustomEmojiInfo: async () => [],
    });

    await expect(describer.enrichInboundMedia({
      chatId: 'c1',
      attachments: Object.freeze([{ type: 'photo' }]),
      customEmojis: [],
      caption: '',
      downloadMedia: downloadSpy,
      signal: preAborted.signal,
    })).rejects.toThrow('already stopped');
    await expect(describer.describeImage({
      chatId: 'c1',
      buffer: png,
      signal: preAborted.signal,
    })).rejects.toThrow('already stopped');
    expect(downloadSpy).not.toHaveBeenCalled();
    expect(mockedCallLlm).not.toHaveBeenCalled();

    // Hanging download in thumbnail-only mode must still abort (never swallowed as warning).
    const downloadAbort = new AbortController();
    const hangingDownload = vi.fn(() => new Promise<Buffer | undefined>(() => {}));
    const thumbOnlyPromise = describer.enrichInboundMedia({
      chatId: 'c-thumb-only',
      attachments: Object.freeze([{ type: 'photo' }]),
      customEmojis: [],
      caption: '',
      downloadMedia: hangingDownload,
      signal: downloadAbort.signal,
    });
    await vi.waitFor(() => expect(hangingDownload).toHaveBeenCalledTimes(1));
    downloadAbort.abort(new Error('stop during download'));
    await expect(thumbOnlyPromise).rejects.toThrow('stop during download');

    // In-flight LLM call receives task signal, aborts cleanly without caching, and subsequent call succeeds.
    let receivedSignal: AbortSignal | undefined;
    mockedCallLlm.mockImplementationOnce(async ({ signal }) => {
      receivedSignal = signal;
      return await new Promise<LlmCallResult>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }).mockResolvedValueOnce(llmReply('recovered description'));

    const llmAbort = new AbortController();
    const abortedCall = describer.describeImage({
      chatId: 'c1',
      buffer: png,
      signal: llmAbort.signal,
    });

    await vi.waitFor(() => expect(receivedSignal).toBeDefined());
    expect(receivedSignal!.aborted).toBe(false);
    llmAbort.abort(new Error('stop during llm'));
    await expect(abortedCall).rejects.toThrow('stop during llm');
    expect(receivedSignal!.aborted).toBe(true);
    expect(cache.size).toBe(0);

    const recovered = await describer.describeImage({
      chatId: 'c1',
      buffer: png,
    });
    expect(recovered).toBe('recovered description');
    expect(cache.size).toBe(1);
    expect([...cache.values()][0]?.altText).toBe('recovered description');
  });

  it('isolates aborts across deduplicated co-waiters and only aborts shared work when the last waiter leaves', async () => {
    const cache = new Map<string, MediaDescription>();
    const gate = createDeferred();
    const signals: Array<AbortSignal | undefined> = [];

    mockedCallLlm.mockImplementation(async ({ signal }) => {
      signals.push(signal);
      return await new Promise<LlmCallResult>((resolve, reject) => {
        const onAbort = (): void => { reject(signal!.reason); };
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });
        void gate.promise.then(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve(llmReply('shared result'));
        });
      });
    });

    const describer = createMediaDescriber({
      policies: new Map([
        ['c1', { image: { model, maxConcurrency: 2 } }],
        ['c2', { image: { model, maxConcurrency: 2 } }],
      ]),
      logger,
      lookupDescription: hash => cache.get(hash) ?? null,
      persistDescription: record => { cache.set(record.hash, record); },
      getCustomEmojiInfo: async () => [],
    });

    // Two waiters share work: aborting waiter 1 leaves waiter 2 and the shared LLM call alive.
    const png1 = await makePng(11, 22, 33);
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const p1 = describer.describeImage({
      chatId: 'c1',
      buffer: png1,
      signal: ac1.signal,
    });
    const p2 = describer.describeImage({
      chatId: 'c2',
      buffer: png1,
      signal: ac2.signal,
    });

    await vi.waitFor(() => expect(signals).toHaveLength(1));
    ac1.abort(new Error('caller 1 cancelled'));
    await expect(p1).rejects.toThrow('caller 1 cancelled');
    expect(signals[0]!.aborted).toBe(false);

    gate.resolve();
    expect(await p2).toBe('shared result');
    expect(cache.size).toBe(1);

    // Two waiters share work: aborting BOTH aborts the shared LLM call only when the second leaves.
    const gate2 = createDeferred();
    mockedCallLlm.mockImplementationOnce(async ({ signal }) => {
      signals.push(signal);
      return await new Promise<LlmCallResult>((resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        void gate2.promise.then(() => resolve(llmReply('should not cache')));
      });
    });

    const png2 = await makePng(44, 55, 66);
    const ac3 = new AbortController();
    const ac4 = new AbortController();
    const p3 = describer.describeImage({
      chatId: 'c1',
      buffer: png2,
      signal: ac3.signal,
    });
    const p4 = describer.describeImage({
      chatId: 'c2',
      buffer: png2,
      signal: ac4.signal,
    });

    await vi.waitFor(() => expect(signals).toHaveLength(2));
    ac3.abort(new Error('first gone'));
    await expect(p3).rejects.toThrow('first gone');
    expect(signals[1]!.aborted).toBe(false);

    ac4.abort(new Error('last gone'));
    await expect(p4).rejects.toThrow('last gone');
    expect(signals[1]!.aborted).toBe(true);
    expect(cache.size).toBe(1);
  });

  it('aborts queued work waiting on maxConcurrency without invoking the LLM', async () => {
    const cache = new Map<string, MediaDescription>();
    const firstGate = createDeferred();

    mockedCallLlm.mockImplementation(async () => {
      await firstGate.promise;
      return llmReply('first image');
    });

    const describer = createMediaDescriber({
      policies: new Map([['c1', { image: { model, maxConcurrency: 1 } }]]),
      logger,
      lookupDescription: hash => cache.get(hash) ?? null,
      persistDescription: record => { cache.set(record.hash, record); },
      getCustomEmojiInfo: async () => [],
    });

    const png1 = await makePng(1, 1, 1);
    const png2 = await makePng(2, 2, 2);

    const first = describer.describeImage({
      chatId: 'c1',
      buffer: png1,
    });
    await vi.waitFor(() => expect(mockedCallLlm).toHaveBeenCalledTimes(1));

    const acQueued = new AbortController();
    const queued = describer.describeImage({
      chatId: 'c1',
      buffer: png2,
      signal: acQueued.signal,
    });

    // Wait until queued task is waiting on the concurrency slot.
    await new Promise(resolve => setTimeout(resolve, 15));
    acQueued.abort(new Error('queued cancelled'));
    await expect(queued).rejects.toThrow('queued cancelled');

    firstGate.resolve();
    expect(await first).toBe('first image');
    expect(mockedCallLlm).toHaveBeenCalledTimes(1);
    expect(cache.size).toBe(1);
  });

  it('degrades gracefully on non-retriable attachment/emoji failures (corrupt image, >20MB/deleted animation, missing emoji, 400 refusal, empty alt text) while still propagating transient errors', async () => {
    const cache = new Map<string, MediaDescription>();
    const validPng = await makePng(20, 40, 60);
    const validGif = await makeGif(80, 120, 160);
    const emojiPng = await makePng(10, 20, 30);

    const describer = createMediaDescriber({
      policies: new Map([['c1', { animation: { model, maxConcurrency: 2, maxFrames: 3 } }]]),
      logger,
      lookupDescription: hash => cache.get(hash) ?? null,
      persistDescription: record => { cache.set(record.hash, record); },
      getCustomEmojiInfo: async () => [{
        customEmojiId: 'ce-valid',
        format: 'static',
        download: async () => emojiPng,
      }],
    });

    mockedCallLlm.mockResolvedValueOnce(llmReply('valid emoji'));
    const degraded1 = await describer.enrichInboundMedia({
      chatId: 'c1',
      attachments: [
        { type: 'photo' },
        { type: 'animation', mimeType: 'video/mp4' },
      ],
      customEmojis: [
        { id: 'ce-missing', fallback: '❓' },
        { id: 'ce-valid', fallback: '✅' },
      ],
      caption: 'mixed',
      downloadMedia: async () => Buffer.from('not-an-image'),
    });
    expect(degraded1).toEqual([{}, {}]);
    expect(cache.get('emoji:ce-valid')?.altText).toBe('valid emoji');
    expect(cache.has('emoji:ce-missing')).toBe(false);

    mockedCallLlm.mockRejectedValueOnce(new LlmHttpError('Messages API', 400, 'content safety refusal'));
    const degraded400 = await describer.enrichInboundMedia({
      chatId: 'c1',
      attachments: [{ type: 'animation', mimeType: 'image/gif' }],
      customEmojis: [],
      caption: '',
      downloadMedia: async () => validGif,
    });
    expect(degraded400).toEqual([{}]);

    mockedCallLlm
      .mockResolvedValueOnce(llmReply('   '))
      .mockResolvedValueOnce(llmReply(''));
    const degradedEmpty = await describer.enrichInboundMedia({
      chatId: 'c1',
      attachments: [{ type: 'animation', mimeType: 'image/gif' }],
      customEmojis: [],
      caption: '',
      downloadMedia: async () => validGif,
    });
    expect(degradedEmpty).toEqual([{}]);
    expect(mockedCallLlm).toHaveBeenCalledTimes(4); // 1 valid emoji + 1 400 + 2 empty attempts

    mockedCallLlm.mockRejectedValueOnce(new LlmHttpError('Messages API', 503, 'upstream unavailable'));
    await expect(describer.enrichInboundMedia({
      chatId: 'c1',
      attachments: [{ type: 'animation', mimeType: 'image/gif' }],
      customEmojis: [],
      caption: '',
      downloadMedia: async () => validGif,
    })).rejects.toThrow('Messages API 503');

    let callIdx = 0;
    const partial = await describer.enrichInboundMedia({
      chatId: 'c1',
      attachments: [{ type: 'photo' }, { type: 'animation', mimeType: 'video/mp4' }],
      customEmojis: [],
      caption: '',
      downloadMedia: async () => (++callIdx === 1 ? validPng : undefined),
    });
    expect(partial).toEqual([{ thumbnailWebp: expect.any(String) }, {}]);
  });

  it('degrades permanently rejected describeImage inputs in memory without poisoning SQLite while propagating auth/transient errors', async () => {
    const cache = new Map<string, MediaDescription>();
    const modelA: LlmEndpoint = { ...model, model: 'vision-strict' };
    const modelB: LlmEndpoint = { ...model, model: 'vision-permissive' };
    const describer = createMediaDescriber({
      policies: new Map([
        ['c1', { image: { model: modelA, maxConcurrency: 2 } }],
        ['c2', { image: { model: modelB, maxConcurrency: 2 } }],
      ]),
      logger,
      lookupDescription: hash => cache.get(hash) ?? null,
      persistDescription: record => { cache.set(record.hash, record); },
      getCustomEmojiInfo: async () => [],
    });

    const filteredImg = await makeWebp(12, 34, 56);
    mockedCallLlm.mockRejectedValueOnce(new LlmHttpError('Messages API', 400, '{"error":{"message":"high risk"}}'));
    const fallback1 = await describer.describeImage({ chatId: 'c1', buffer: filteredImg });
    expect(fallback1).toBe('(image description unavailable)');
    expect(cache.size).toBe(0);
    // Repeated calls on the same model hit the in-memory negative cache without calling the LLM again.
    expect(await describer.describeImage({ chatId: 'c1', buffer: filteredImg })).toBe('(image description unavailable)');
    expect(mockedCallLlm).toHaveBeenCalledTimes(1);

    // Another chat configured with a different vision model still attempts to describe the image.
    mockedCallLlm.mockResolvedValueOnce(llmReply('described by permissive model'));
    expect(await describer.describeImage({ chatId: 'c2', buffer: filteredImg })).toBe('described by permissive model');
    expect(mockedCallLlm).toHaveBeenCalledTimes(2);
    expect(cache.get(imageCacheKey(filteredImg))?.altText).toBe('described by permissive model');

    // Corrupt image bytes and repeated empty alt text also degrade cleanly without persisting.
    const corrupt = Buffer.from('not-a-valid-image');
    expect(await describer.describeImage({ chatId: 'c1', buffer: corrupt })).toBe('(image description unavailable)');
    expect(await describer.describeImage({ chatId: 'c1', buffer: corrupt })).toBe('(image description unavailable)');
    expect(cache.has(imageCacheKey(corrupt))).toBe(false);

    const emptyImg = await makeWebp(99, 88, 77);
    mockedCallLlm
      .mockResolvedValueOnce(llmReply('  '))
      .mockResolvedValueOnce(llmReply(''));
    expect(await describer.describeImage({ chatId: 'c1', buffer: emptyImg })).toBe('(image description unavailable)');
    expect(mockedCallLlm).toHaveBeenCalledTimes(4);
    expect(cache.has(imageCacheKey(emptyImg))).toBe(false);

    // Auth/config errors (401/404) and transient 5xx must still propagate loudly.
    const authImg = await makeWebp(1, 2, 3);
    mockedCallLlm.mockRejectedValueOnce(new LlmHttpError('Messages API', 401, 'invalid api key'));
    await expect(describer.describeImage({ chatId: 'c1', buffer: authImg })).rejects.toThrow('Messages API 401');
    mockedCallLlm.mockRejectedValueOnce(new LlmHttpError('Messages API', 404, 'model not found'));
    await expect(describer.describeImage({ chatId: 'c1', buffer: authImg })).rejects.toThrow('Messages API 404');
    mockedCallLlm.mockRejectedValueOnce(new LlmHttpError('Messages API', 503, 'overloaded'));
    await expect(describer.describeImage({ chatId: 'c1', buffer: authImg })).rejects.toThrow('Messages API 503');
  });
});
