import type { InboundBestEffortEnrichTarget, ProfileAvatar } from '@cahciua/contracts';
import { Format, initLogger, LogLevel, useLogger } from '@guiiai/logg';
import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';

import { createAvatarEnricher } from './avatar-stage';
import { createInboundEnrichmentPipeline } from './enrichment-pipeline';

initLogger(LogLevel.Error, Format.Pretty);
const logger = useLogger('inbound-enrich-test');

const makePng = async (width = 32, height = 32): Promise<Buffer> =>
  await sharp({
    create: { width, height, channels: 3, background: { r: 80, g: 120, b: 200 } },
  }).png().toBuffer();

const makeTarget = (opts: {
  chatId?: string;
  messageId?: string;
  avatarPhotoId?: string;
  avatarKind?: 'user' | 'chat';
  downloadAvatar?: (signal: AbortSignal) => Promise<Buffer | undefined>;
}): InboundBestEffortEnrichTarget => ({
  chatId: opts.chatId ?? '-1001',
  messageId: opts.messageId ?? '1',
  content: [],
  ...(opts.avatarPhotoId
    ? {
        avatar: {
          photoId: opts.avatarPhotoId,
          kind: opts.avatarKind ?? 'user',
          download: opts.downloadAvatar ?? (async () => undefined),
        },
      }
    : {}),
  linkPreviews: [],
});

const createDeferred = <T = void>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

describe('createAvatarEnricher', () => {
  it('skips when target has no avatar, skips download on DB cache hit, and generates WebP thumbnails on cache miss', async () => {
    const dbAvatars = new Map<string, ProfileAvatar>([
      ['p-cached', { photoId: 'p-cached', thumbnailWebp: 'Y2FjaGVk', width: 320, height: 320 }],
    ]);
    const png = await makePng(64, 48);
    const download = vi.fn(async () => png);

    const avatarEnricher = createAvatarEnricher({
      loadAvatar: id => dbAvatars.get(id) ?? null,
      persistAvatar: rec => { dbAvatars.set(rec.photoId, rec); },
      logger,
    });
    const pipeline = createInboundEnrichmentPipeline({
      requiredStages: [],
      bestEffortStages: [avatarEnricher.stage],
      logger,
      enrichAvatar: avatarEnricher.enrichAvatar,
      enrichLateWebPage: async () => null,
    });

    const noAvatarTarget = makeTarget({});
    await pipeline.enrichBestEffort(noAvatarTarget);
    expect(noAvatarTarget.avatarReady).toBeUndefined();

    const cachedTarget = makeTarget({ chatId: '-1002', avatarPhotoId: 'p-cached', downloadAvatar: download });
    await pipeline.enrichBestEffort(cachedTarget);
    expect(download).not.toHaveBeenCalled();
    expect(cachedTarget.avatarReady).toBe(true);

    const chatTarget = makeTarget({
      chatId: '-1002',
      avatarPhotoId: 'p-chat-1',
      avatarKind: 'chat',
      downloadAvatar: download,
    });
    await pipeline.enrichBestEffort(chatTarget);
    expect(download).toHaveBeenCalledTimes(1);
    expect(chatTarget.avatarReady).toBe(true);
    expect(dbAvatars.get('p-chat-1')).toEqual({
      photoId: 'p-chat-1',
      thumbnailWebp: expect.any(String),
      width: 64,
      height: 48,
    });
  });

  it('deduplicates concurrent downloads for the same photoId and bounds concurrency via pLimit(3)', async () => {
    const dbAvatars = new Map<string, ProfileAvatar>();
    const png = await makePng(40, 40);
    const gate = createDeferred<Buffer>();
    const downloadSame = vi.fn(async () => await gate.promise);
    const persistAvatar = vi.fn((rec: ProfileAvatar) => { dbAvatars.set(rec.photoId, rec); });

    const avatarEnricher = createAvatarEnricher({
      loadAvatar: id => dbAvatars.get(id) ?? null,
      persistAvatar,
      logger,
    });
    const pipeline = createInboundEnrichmentPipeline({
      requiredStages: [],
      bestEffortStages: [avatarEnricher.stage],
      logger,
      enrichAvatar: avatarEnricher.enrichAvatar,
      enrichLateWebPage: async () => null,
    });

    const t1 = makeTarget({ chatId: '-1001', messageId: '1', avatarPhotoId: 'p-shared', downloadAvatar: downloadSame });
    const t2 = makeTarget({ chatId: '-1002', messageId: '2', avatarPhotoId: 'p-shared', downloadAvatar: downloadSame });
    const pending = Promise.all([pipeline.enrichBestEffort(t1), pipeline.enrichBestEffort(t2)]);

    await vi.waitFor(() => expect(downloadSame).toHaveBeenCalledTimes(1));
    gate.resolve(png);
    await pending;

    expect(downloadSame).toHaveBeenCalledTimes(1);
    expect(persistAvatar).toHaveBeenCalledTimes(1);
    expect(dbAvatars.get('p-shared')).toEqual({
      photoId: 'p-shared',
      thumbnailWebp: expect.any(String),
      width: 40,
      height: 40,
    });
    expect(t1.avatarReady).toBe(true);
    expect(t2.avatarReady).toBe(true);

    let active = 0;
    let peak = 0;
    const gates = Array.from({ length: 6 }, () => createDeferred<Buffer>());
    const targets = gates.map((g, i) => makeTarget({
      messageId: String(10 + i),
      avatarPhotoId: `p-conc-${i}`,
      downloadAvatar: async () => {
        active++;
        peak = Math.max(peak, active);
        const buf = await g.promise;
        active--;
        return buf;
      },
    }));
    const concPending = Promise.all(targets.map(t => pipeline.enrichBestEffort(t)));
    await vi.waitFor(() => expect(active).toBe(3));
    expect(peak).toBe(3);
    for (const g of gates) g.resolve(png);
    await concPending;
    expect(peak).toBe(3);
    expect(targets.every(t => t.avatarReady === true)).toBe(true);
  });

  it('isolates timeouts and errors without stalling sibling best-effort stages and allows retry on subsequent messages', async () => {
    const dbAvatars = new Map<string, ProfileAvatar>();
    const png = await makePng(24, 24);
    let siblingCompleted = false;

    const avatarEnricher = createAvatarEnricher({
      loadAvatar: id => dbAvatars.get(id) ?? null,
      persistAvatar: rec => { dbAvatars.set(rec.photoId, rec); },
      logger,
      timeoutMs: 40,
    });
    const pipeline = createInboundEnrichmentPipeline({
      requiredStages: [],
      bestEffortStages: [
        avatarEnricher.stage,
        {
          name: 'sibling-stage',
          enrich: async () => {
            siblingCompleted = true;
          },
        },
      ],
      logger,
      enrichAvatar: avatarEnricher.enrichAvatar,
      enrichLateWebPage: async () => null,
    });

    const slowTarget = makeTarget({
      avatarPhotoId: 'p-slow',
      downloadAvatar: async () => await new Promise<Buffer | undefined>(() => {}),
    });
    await pipeline.enrichBestEffort(slowTarget);
    expect(siblingCompleted).toBe(true);
    expect(slowTarget.avatarReady).toBe(false);
    expect(dbAvatars.has('p-slow')).toBe(false);

    const failingTarget = makeTarget({
      avatarPhotoId: 'p-flaky',
      downloadAvatar: async () => { throw new Error('network reset'); },
    });
    await pipeline.enrichBestEffort(failingTarget);
    expect(failingTarget.avatarReady).toBe(false);

    const retryTarget = makeTarget({
      avatarPhotoId: 'p-flaky',
      downloadAvatar: async () => png,
    });
    await pipeline.enrichBestEffort(retryTarget);
    expect(retryTarget.avatarReady).toBe(true);
    expect(dbAvatars.get('p-flaky')).toEqual({
      photoId: 'p-flaky',
      thumbnailWebp: expect.any(String),
      width: 24,
      height: 24,
    });

    const emptyTarget = makeTarget({
      avatarPhotoId: 'p-empty',
      downloadAvatar: async () => undefined,
    });
    await pipeline.enrichBestEffort(emptyTarget);
    expect(emptyTarget.avatarReady).toBe(false);
    expect(dbAvatars.has('p-empty')).toBe(false);
  });

  it('enriches standalone avatars via pipeline.enrichAvatar without invoking sibling stages and shares inflight deduplication', async () => {
    const dbAvatars = new Map<string, ProfileAvatar>();
    const png = await makePng(32, 32);
    const gate = createDeferred<Buffer>();
    const download = vi.fn(async () => await gate.promise);
    const siblingEnrich = vi.fn(async () => {});

    const avatarEnricher = createAvatarEnricher({
      loadAvatar: id => dbAvatars.get(id) ?? null,
      persistAvatar: rec => { dbAvatars.set(rec.photoId, rec); },
      logger,
    });
    const pipeline = createInboundEnrichmentPipeline({
      requiredStages: [],
      bestEffortStages: [
        avatarEnricher.stage,
        { name: 'link-preview', enrich: siblingEnrich },
      ],
      logger,
      enrichAvatar: avatarEnricher.enrichAvatar,
      enrichLateWebPage: async () => null,
    });

    const target = makeTarget({
      chatId: '-1002',
      avatarPhotoId: 'p-chat-shared',
      avatarKind: 'chat',
      downloadAvatar: download,
    });
    const standalonePromise = pipeline.enrichAvatar({
      chatId: '-1001',
      avatar: { photoId: 'p-chat-shared', kind: 'chat', download },
    });
    const stagePromise = pipeline.enrichBestEffort(target);

    await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(1));
    gate.resolve(png);
    const [ready] = await Promise.all([standalonePromise, stagePromise]);

    expect(ready).toBe(true);
    expect(target.avatarReady).toBe(true);
    expect(download).toHaveBeenCalledTimes(1);
    expect(siblingEnrich).toHaveBeenCalledTimes(1);

    siblingEnrich.mockClear();
    const failed = await pipeline.enrichAvatar({
      chatId: '-1001',
      avatar: {
        photoId: 'p-chat-fail',
        kind: 'chat',
        download: async () => { throw new Error('boom'); },
      },
    });
    expect(failed).toBe(false);
    expect(siblingEnrich).not.toHaveBeenCalled();

    const timeoutEnricher = createAvatarEnricher({
      loadAvatar: id => dbAvatars.get(id) ?? null,
      persistAvatar: rec => { dbAvatars.set(rec.photoId, rec); },
      logger,
      timeoutMs: 40,
    });
    const timeoutPipeline = createInboundEnrichmentPipeline({
      requiredStages: [],
      bestEffortStages: [timeoutEnricher.stage],
      logger,
      enrichAvatar: timeoutEnricher.enrichAvatar,
      enrichLateWebPage: async () => null,
    });
    const timedOut = await timeoutPipeline.enrichAvatar({
      chatId: '-1001',
      avatar: {
        photoId: 'p-chat-timeout',
        kind: 'chat',
        download: async () => await new Promise<Buffer | undefined>(() => {}),
      },
    });
    expect(timedOut).toBe(false);
  });
});
