import { createHash } from 'node:crypto';

import { imageCacheKey } from '@cahciua/contracts';
import type { InboundMediaAttachment, MediaDescription } from '@cahciua/contracts';
import type { LlmEndpoint } from '@cahciua/llm';
import { Format, initLogger, LogLevel, useLogger } from '@guiiai/logg';
import sharp from 'sharp';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createMediaDescriber } from './describer';
import { callDescriptionLlm } from './llm-description';

vi.mock('./llm-description', () => ({
  callDescriptionLlm: vi.fn(),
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

const makeGif = async (r: number, g: number, b: number): Promise<Buffer> =>
  await sharp({
    create: { width: 2, height: 2, channels: 3, background: { r, g, b } },
  }).gif().toBuffer();

const createDeferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
};

describe('createMediaDescriber', () => {
  const mockedCallLlm = vi.mocked(callDescriptionLlm);

  beforeEach(() => {
    mockedCallLlm.mockReset();
  });

  it('enforces per-chat maxConcurrency across concurrent image descriptions', async () => {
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
      return `image ${idx}`;
    });

    const describer = createMediaDescriber({
      policies: new Map([['c1', { image: { model, maxConcurrency: 1 } }]]),
      logger,
      lookupDescription: hash => cache.get(hash) ?? null,
      persistDescription: record => { cache.set(record.hash, record); },
      getCustomEmojiInfo: async () => [],
    });

    const pngs = await Promise.all([
      makePng(255, 0, 0),
      makePng(0, 255, 0),
      makePng(0, 0, 255),
    ]);
    const attachments = pngs.map(() => Object.freeze<InboundMediaAttachment>({ type: 'photo' }));

    const pending = Promise.all(pngs.map((buf, i) =>
      describer.enrichInboundMedia({
        chatId: 'c1',
        attachments: Object.freeze([attachments[i]!]),
        customEmojis: [],
        caption: '',
        downloadMedia: async () => buf,
      })));

    await vi.waitFor(() => expect(started).toBe(1));
    expect(active).toBe(1);
    gates[0]!.resolve();

    await vi.waitFor(() => expect(started).toBe(2));
    expect(peak).toBe(1);
    gates[1]!.resolve();

    await vi.waitFor(() => expect(started).toBe(3));
    expect(peak).toBe(1);
    gates[2]!.resolve();

    const results = await pending;
    expect(peak).toBe(1);
    expect(active).toBe(0);
    expect(cache.size).toBe(3);
    for (const enrichments of results) {
      expect(enrichments).toHaveLength(1);
      expect(enrichments[0]?.thumbnailWebp).toBeTruthy();
    }
    for (const att of attachments) expect(att.thumbnailWebp).toBeUndefined();
  });

  it('deduplicates concurrent cross-chat requests for the same media and reuses cache', async () => {
    const cache = new Map<string, MediaDescription>();
    const gate = createDeferred();

    mockedCallLlm.mockImplementation(async () => {
      await gate.promise;
      return 'shared image';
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

    const png = await makePng(120, 80, 200);
    const att1 = Object.freeze<InboundMediaAttachment>({ type: 'photo' });
    const att2 = Object.freeze<InboundMediaAttachment>({ type: 'photo' });

    const firstBatch = Promise.all([
      describer.enrichInboundMedia({
        chatId: 'c1',
        attachments: Object.freeze([att1]),
        customEmojis: [],
        caption: '',
        downloadMedia: async () => png,
      }),
      describer.enrichInboundMedia({
        chatId: 'c2',
        attachments: Object.freeze([att2]),
        customEmojis: [],
        caption: '',
        downloadMedia: async () => png,
      }),
    ]);

    await vi.waitFor(() => expect(mockedCallLlm).toHaveBeenCalledTimes(1));
    gate.resolve();
    const [res1, res2] = await firstBatch;

    expect(mockedCallLlm).toHaveBeenCalledTimes(1);
    expect(res1).toHaveLength(1);
    expect(res2).toHaveLength(1);
    expect(res1[0]?.thumbnailWebp).toBeTruthy();
    expect(res2[0]?.thumbnailWebp).toBe(res1[0]?.thumbnailWebp);
    expect(att1.thumbnailWebp).toBeUndefined();
    expect(att2.thumbnailWebp).toBeUndefined();
    expect(cache.size).toBe(1);
    expect([...cache.values()][0]).toEqual({ hash: expect.any(String), altText: 'shared image' });

    const att3 = Object.freeze<InboundMediaAttachment>({ type: 'photo' });
    const res3 = await describer.enrichInboundMedia({
      chatId: 'c2',
      attachments: Object.freeze([att3]),
      customEmojis: [],
      caption: '',
      downloadMedia: async () => png,
    });
    expect(mockedCallLlm).toHaveBeenCalledTimes(1);
    expect(res3).toEqual([{ thumbnailWebp: res1[0]!.thumbnailWebp }]);
    expect(att3.thumbnailWebp).toBeUndefined();
  });

  it('propagates errors and clears inflight state so subsequent calls retry', async () => {
    const cache = new Map<string, MediaDescription>();
    mockedCallLlm
      .mockRejectedValueOnce(new Error('llm failure'))
      .mockResolvedValueOnce('recovered alt text');

    const describer = createMediaDescriber({
      policies: new Map([['c1', { image: { model, maxConcurrency: 1 } }]]),
      logger,
      lookupDescription: hash => cache.get(hash) ?? null,
      persistDescription: record => { cache.set(record.hash, record); },
      getCustomEmojiInfo: async () => [],
    });

    const png = await makePng(10, 20, 30);
    const failedAtt = Object.freeze<InboundMediaAttachment>({ type: 'photo' });
    await expect(describer.enrichInboundMedia({
      chatId: 'c1',
      attachments: Object.freeze([failedAtt]),
      customEmojis: [],
      caption: '',
      downloadMedia: async () => png,
    })).rejects.toThrow('llm failure');
    expect(cache.size).toBe(0);
    expect(failedAtt.thumbnailWebp).toBeUndefined();

    const retryAtt = Object.freeze<InboundMediaAttachment>({ type: 'photo' });
    const retryRes = await describer.enrichInboundMedia({
      chatId: 'c1',
      attachments: Object.freeze([retryAtt]),
      customEmojis: [],
      caption: '',
      downloadMedia: async () => png,
    });
    expect(mockedCallLlm).toHaveBeenCalledTimes(2);
    expect(cache.size).toBe(1);
    expect(retryRes).toHaveLength(1);
    expect(retryRes[0]?.thumbnailWebp).toBeTruthy();
    expect(retryAtt.thumbnailWebp).toBeUndefined();
  });

  it('returns index-aligned enrichments for images and animations without mutating frozen inputs', async () => {
    const cache = new Map<string, MediaDescription>();
    mockedCallLlm.mockResolvedValue('described media');

    const describer = createMediaDescriber({
      policies: new Map([['c1', {
        image: { model, maxConcurrency: 2 },
        animation: { model, maxConcurrency: 2, maxFrames: 3 },
      }]]),
      logger,
      lookupDescription: hash => cache.get(hash) ?? null,
      persistDescription: record => { cache.set(record.hash, record); },
      getCustomEmojiInfo: async () => [],
    });

    const png = await makePng(40, 180, 90);
    const existingThumbAtt = Object.freeze<InboundMediaAttachment>({
      type: 'photo',
      thumbnailWebp: 'existing-thumb',
    });
    const docAtt = Object.freeze<InboundMediaAttachment>({ type: 'document' });
    const photoAtt = Object.freeze<InboundMediaAttachment>({ type: 'photo' });

    const photoResults = await describer.enrichInboundMedia({
      chatId: 'c1',
      attachments: Object.freeze([existingThumbAtt, docAtt, photoAtt]),
      customEmojis: [],
      caption: '',
      downloadMedia: async () => png,
    });

    expect(photoResults).toEqual([
      {},
      {},
      { thumbnailWebp: expect.any(String) },
    ]);
    expect(existingThumbAtt.thumbnailWebp).toBe('existing-thumb');
    expect(docAtt.thumbnailWebp).toBeUndefined();
    expect(photoAtt.thumbnailWebp).toBeUndefined();

    const gif = await makeGif(200, 50, 50);
    const expectedHash = createHash('sha256').update(gif).digest('hex');
    const animAtt = Object.freeze<InboundMediaAttachment>({
      type: 'animation',
      mimeType: 'image/gif',
    });

    const animResults = await describer.enrichInboundMedia({
      chatId: 'c1',
      attachments: Object.freeze([docAtt, animAtt]),
      customEmojis: [],
      caption: '',
      downloadMedia: async () => gif,
    });

    expect(animResults).toEqual([
      {},
      { animationHash: expectedHash },
    ]);
    expect(animAtt.animationHash).toBeUndefined();
    expect(cache.get(expectedHash)).toEqual({ hash: expectedHash, altText: 'described media' });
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
    expect(mockedCallLlm).not.toHaveBeenCalled();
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
      return await new Promise<string>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }).mockResolvedValueOnce('recovered description');

    const llmAbort = new AbortController();
    const abortedCall = describer.enrichInboundMedia({
      chatId: 'c1',
      attachments: Object.freeze([{ type: 'photo' }]),
      customEmojis: [],
      caption: '',
      downloadMedia: async () => png,
      signal: llmAbort.signal,
    });

    await vi.waitFor(() => expect(receivedSignal).toBeDefined());
    expect(receivedSignal!.aborted).toBe(false);
    llmAbort.abort(new Error('stop during llm'));
    await expect(abortedCall).rejects.toThrow('stop during llm');
    expect(receivedSignal!.aborted).toBe(true);
    expect(cache.size).toBe(0);

    const recovered = await describer.enrichInboundMedia({
      chatId: 'c1',
      attachments: Object.freeze([{ type: 'photo' }]),
      customEmojis: [],
      caption: '',
      downloadMedia: async () => png,
    });
    expect(recovered).toEqual([{ thumbnailWebp: expect.any(String) }]);
    expect(cache.size).toBe(1);
    expect([...cache.values()][0]?.altText).toBe('recovered description');
  });

  it('isolates aborts across deduplicated co-waiters and only aborts shared work when the last waiter leaves', async () => {
    const cache = new Map<string, MediaDescription>();
    const gate = createDeferred();
    const signals: Array<AbortSignal | undefined> = [];

    mockedCallLlm.mockImplementation(async ({ signal }) => {
      signals.push(signal);
      return await new Promise<string>((resolve, reject) => {
        const onAbort = (): void => { reject(signal!.reason); };
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });
        void gate.promise.then(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve('shared result');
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
    const p1 = describer.enrichInboundMedia({
      chatId: 'c1',
      attachments: Object.freeze([{ type: 'photo' }]),
      customEmojis: [],
      caption: '',
      downloadMedia: async () => png1,
      signal: ac1.signal,
    });
    const p2 = describer.enrichInboundMedia({
      chatId: 'c2',
      attachments: Object.freeze([{ type: 'photo' }]),
      customEmojis: [],
      caption: '',
      downloadMedia: async () => png1,
      signal: ac2.signal,
    });

    await vi.waitFor(() => expect(signals).toHaveLength(1));
    ac1.abort(new Error('caller 1 cancelled'));
    await expect(p1).rejects.toThrow('caller 1 cancelled');
    expect(signals[0]!.aborted).toBe(false);

    gate.resolve();
    const res2 = await p2;
    expect(res2).toEqual([{ thumbnailWebp: expect.any(String) }]);
    expect(cache.size).toBe(1);

    // Two waiters share work: aborting BOTH aborts the shared LLM call only when the second leaves.
    const gate2 = createDeferred();
    mockedCallLlm.mockImplementationOnce(async ({ signal }) => {
      signals.push(signal);
      return await new Promise<string>((resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        void gate2.promise.then(() => resolve('should not cache'));
      });
    });

    const png2 = await makePng(44, 55, 66);
    const ac3 = new AbortController();
    const ac4 = new AbortController();
    const p3 = describer.enrichInboundMedia({
      chatId: 'c1',
      attachments: Object.freeze([{ type: 'photo' }]),
      customEmojis: [],
      caption: '',
      downloadMedia: async () => png2,
      signal: ac3.signal,
    });
    const p4 = describer.enrichInboundMedia({
      chatId: 'c2',
      attachments: Object.freeze([{ type: 'photo' }]),
      customEmojis: [],
      caption: '',
      downloadMedia: async () => png2,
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
      return 'first image';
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

    const first = describer.enrichInboundMedia({
      chatId: 'c1',
      attachments: Object.freeze([{ type: 'photo' }]),
      customEmojis: [],
      caption: '',
      downloadMedia: async () => png1,
    });
    await vi.waitFor(() => expect(mockedCallLlm).toHaveBeenCalledTimes(1));

    const acQueued = new AbortController();
    const queued = describer.enrichImageBuffer({
      chatId: 'c1',
      buffer: png2,
      caption: '',
      signal: acQueued.signal,
    });

    // Wait until queued task is past thumbnail generation and waiting on the concurrency slot.
    await new Promise(resolve => setTimeout(resolve, 15));
    acQueued.abort(new Error('queued cancelled'));
    await expect(queued).rejects.toThrow('queued cancelled');

    firstGate.resolve();
    await first;
    expect(mockedCallLlm).toHaveBeenCalledTimes(1);
    expect(cache.size).toBe(1);
  });

  it('populates image-to-text cache for an existing thumbnail via ensureImageDescription when a chat enables imageToText', async () => {
    const cache = new Map<string, MediaDescription>();
    mockedCallLlm.mockResolvedValue('smiling avatar');

    const describer = createMediaDescriber({
      policies: new Map([
        ['c-vision', {}],
        ['c-text', { image: { model, maxConcurrency: 1 } }],
      ]),
      logger,
      lookupDescription: hash => cache.get(hash) ?? null,
      persistDescription: record => { cache.set(record.hash, record); },
      getCustomEmojiInfo: async () => [],
    });

    const png = await makePng(80, 120, 200);
    const enriched = await describer.enrichImageBuffer({ chatId: 'c-vision', buffer: png });
    expect(mockedCallLlm).not.toHaveBeenCalled();

    await describer.ensureImageDescription({ chatId: 'c-text', thumbnailWebp: enriched.thumbnailWebp, caption: 'User profile avatar' });
    expect(mockedCallLlm).toHaveBeenCalledTimes(1);
    expect(cache.get(imageCacheKey(enriched.thumbnailWebp))).toEqual({
      hash: imageCacheKey(enriched.thumbnailWebp),
      altText: 'smiling avatar',
    });
  });
});
