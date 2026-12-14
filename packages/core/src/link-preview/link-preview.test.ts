import { mergeLinkPreviews, normalizeUrlKey } from '@cahciua/contracts';
import type {
  InboundBestEffortEnrichTarget,
  InboundRequiredEnrichTarget,
  MediaDescriber,
  NativeWebPageData,
} from '@cahciua/contracts';
import { Format, initLogger, LogLevel, useLogger } from '@guiiai/logg';
import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';

import { isShellOrBlockPage, parseHtmlMetadata } from './html-meta';
import { createLinkPreviewer } from './index';
import { guardedFetch, isBlockedHostname, isBlockedIp } from './ssrf';
import type { DnsLookupFn } from './ssrf';
import { cleanResolvedUrl, extractMessageUrls, shouldEmitResolvedUrl } from './url';
import { DEFAULT_LINK_PREVIEW_CONFIG } from '../config/config';
import {
  createInboundEnrichmentPipeline,
  createLinkPreviewEnrichStage,
  createMediaEnrichStage,
} from '../inbound/enrichment-pipeline';

initLogger(LogLevel.Error, Format.Pretty);
const logger = useLogger('link-preview-test');

const publicLookup: DnsLookupFn = async () => [{ address: '93.184.216.34', family: 4 }];

const makePng = async (width: number, height: number): Promise<Buffer> =>
  await sharp({
    create: { width, height, channels: 4, background: { r: 20, g: 120, b: 220, alpha: 1 } },
  }).png().toBuffer();

const createStubMedia = (): {
  enrichImageBuffer: ReturnType<typeof vi.fn<MediaDescriber['enrichImageBuffer']>>;
} => ({
  enrichImageBuffer: vi.fn<MediaDescriber['enrichImageBuffer']>(async ({ buffer }) => {
    const meta = await sharp(buffer).metadata();
    return {
      thumbnailWebp: Buffer.from(`thumb:${meta.width}x${meta.height}`).toString('base64'),
      width: meta.width ?? 0,
      height: meta.height ?? 0,
    };
  }),
});

describe('SSRF protection', () => {
  it('blocks private, loopback, link-local, CGNAT, ULA, and IPv6 special/embedded addresses', () => {
    for (const ip of [
      '127.0.0.1',
      '10.0.0.1',
      '172.16.5.1',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '::',
      '::1',
      '::0:1',
      '0:0:0:0:0:0:0:1',
      '::127.0.0.1',
      '::ffff:127.0.0.1',
      '0:0:0:0:0:ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:0:127.0.0.1',
      '64:ff9b::127.0.0.1',
      '64:ff9b:1::1',
      '100::1',
      '2001:db8::1',
      '2002:7f00:1::1',
      'fc00::1',
      'fe80::1',
      'fe80::1%eth0',
      'ff02::1',
      'not-an-ip',
      '::1::2',
    ])
      expect(isBlockedIp(ip), ip).toBe(true);
    for (const ip of [
      '93.184.216.34',
      '2606:2800:220:1:248:1893:25c8:1946',
      '2001:4860:4860::8888',
      '::ffff:93.184.216.34',
      '64:ff9b::93.184.216.34',
    ])
      expect(isBlockedIp(ip), ip).toBe(false);
    expect(isBlockedHostname('localhost')).toBe(true);
    expect(isBlockedHostname('service.local')).toBe(true);
    expect(isBlockedHostname('fe80::1%eth0')).toBe(true);
    expect(isBlockedHostname('example.com')).toBe(false);
  });

  it('rejects DNS resolving to private IPs and redirects targeting internal hosts, and silences aborted cancel errors', async () => {
    const fetchFn = vi.fn<typeof fetch>(async url => {
      if (String(url).startsWith('https://public.example/go'))
        return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/secret' } });
      if (String(url).startsWith('https://public.example/redirect-cancel-error')) {
        const body = new ReadableStream<Uint8Array>({
          cancel() {
            return Promise.reject(new Error('stream already aborted'));
          },
        });
        return new Response(body, { status: 302, headers: { location: 'https://public.example/ok' } });
      }
      return new Response('ok', { status: 200 });
    });

    await expect(guardedFetch('https://internal.example/', {
      maxBytes: 1024,
      lookup: async () => [{ address: '10.1.2.3', family: 4 }],
      fetchFn,
    })).rejects.toThrow();

    await expect(guardedFetch('https://public.example/go', {
      maxBytes: 1024,
      lookup: publicLookup,
      fetchFn,
    })).rejects.toThrow();

    const okRes = await guardedFetch('https://public.example/redirect-cancel-error', {
      maxBytes: 1024,
      lookup: publicLookup,
      fetchFn,
    });
    expect(okRes.body.toString('utf8')).toBe('ok');
  });
});

describe('URL and HTML metadata parsing', () => {
  it('extracts deduplicated URLs skipping code/pre, preserves SPA hash routes, and cleans tracking params', () => {
    const urls = extractMessageUrls([
      { type: 'code', text: 'https://ignored.example/code' },
      { type: 'link', href: 'https://example.com/a', children: [{ type: 'text', text: 'a' }] },
      { type: 'text', text: ' and https://example.com/a/ and https://example.com/b and https://example.com/c and https://example.com/d' },
    ], 3);
    expect(urls).toEqual(['https://example.com/a', 'https://example.com/b', 'https://example.com/c']);

    expect(normalizeUrlKey('https://music.163.com/#/song?id=186016')).toBe('https://music.163.com/#/song?id=186016');
    expect(normalizeUrlKey('https://example.com/doc#section-2')).toBe('https://example.com/doc');

    const spaMerged = mergeLinkPreviews(
      [
        { url: 'https://music.163.com/#/song?id=1', title: 'Song One' },
        { url: 'https://example.com/doc#intro', title: 'Docs' },
      ],
      [
        { url: 'https://music.163.com/#/song?id=2', title: 'Song Two' },
        { url: 'https://music.163.com/#/song?id=1', description: 'Track 1 desc' },
        { url: 'https://example.com/doc#details', description: 'Doc desc' },
      ],
    );
    expect(spaMerged.changed).toBe(true);
    expect(spaMerged.previews).toEqual([
      { url: 'https://music.163.com/#/song?id=1', title: 'Song One', description: 'Track 1 desc' },
      { url: 'https://example.com/doc#intro', title: 'Docs', description: 'Doc desc' },
      { url: 'https://music.163.com/#/song?id=2', title: 'Song Two' },
    ]);

    const cleaned = cleanResolvedUrl('https://www.bilibili.com/video/BV1AbWQ6UE6C?buvid=abc&spm_id_from=1&p=2&utm_source=tg');
    expect(cleaned).toBe('https://www.bilibili.com/video/BV1AbWQ6UE6C?p=2');
    expect(shouldEmitResolvedUrl('https://b23.tv/u1g70d5', cleaned)).toBe(true);
    expect(shouldEmitResolvedUrl('https://www.bilibili.com/video/BV1AbWQ6UE6C/', cleaned)).toBe(false);
  });

  it('decodes HTML entities, converts <br>, re-decodes non-UTF-8 GBK pages, and detects block shells', () => {
    const html = [
      '<html><head>',
      '<meta property="og:title" content="&#x6797;&#x55ac;&#x5049; &amp; Friends">',
      '<meta property="og:site_name" content="Example">',
      '<meta property="og:description" content="Line 1<br><br>Line 2 &quot;quoted&quot;">',
      '<meta property="og:image" content="/cover.png">',
      '<link rel="canonical" href="/canonical/post">',
      '</head><body><h1>Fallback</h1></body></html>',
    ].join('');
    const meta = parseHtmlMetadata(Buffer.from(html, 'utf8'), 'https://example.com/raw', 'text/html; charset=utf-8');
    expect(meta).toEqual({
      title: '林喬偉 & Friends',
      siteName: 'Example',
      description: 'Line 1\n\nLine 2 "quoted"',
      imageUrl: 'https://example.com/cover.png',
      canonicalUrl: 'https://example.com/canonical/post',
    });
    expect(isShellOrBlockPage(meta, 'https://example.com/raw')).toBe(false);

    // GBK bytes for "中文标题"
    const gbkBuf = Buffer.concat([
      Buffer.from('<meta charset="gbk"><title>', 'ascii'),
      Buffer.from([0xD6, 0xD0, 0xCE, 0xC4, 0xB1, 0xEA, 0xCC, 0xE2]),
      Buffer.from('</title>', 'ascii'),
    ]);
    expect(parseHtmlMetadata(gbkBuf, 'https://old.example.cn/', 'text/html').title).toBe('中文标题');

    // UTF-8 bytes served with an incorrect non-UTF-8 HTTP Content-Type header must re-decode as UTF-8.
    const utf8WithMeta = Buffer.from('<meta charset="utf-8"><title>中文 UTF-8 标题</title>', 'utf8');
    expect(parseHtmlMetadata(utf8WithMeta, 'https://legacy.example/', 'text/html; charset=iso-8859-1').title)
      .toBe('中文 UTF-8 标题');
    const utf8WithHttpEquiv = Buffer.from(
      '<meta http-equiv="Content-Type" content="text/html; charset=utf-8"><title>测试页</title>',
      'utf8',
    );
    expect(parseHtmlMetadata(utf8WithHttpEquiv, 'https://legacy.example/', 'text/html; charset=iso-8859-1').title)
      .toBe('测试页');

    expect(isShellOrBlockPage({ title: '验证码_哔哩哔哩' }, 'https://www.bilibili.com/video/BV1')).toBe(true);
    expect(isShellOrBlockPage({ title: '小红书 - 你的生活兴趣社区' }, 'https://www.xiaohongshu.com/explore/1')).toBe(true);
  });
});

describe('createLinkPreviewer and InboundEnrichmentPipeline', () => {
  it('uses L0 ready preview with photo filtering and skips L1 fetch', async () => {
    const media = createStubMedia();
    const cover = await makePng(320, 240);
    const fetchFn = vi.fn<typeof fetch>();
    const previewer = createLinkPreviewer({
      configs: new Map([['chat-1', DEFAULT_LINK_PREVIEW_CONFIG]]),
      media,
      logger,
      lookup: publicLookup,
      fetchFn,
    });

    const target: InboundBestEffortEnrichTarget = {
      chatId: 'chat-1',
      messageId: '10',
      content: [{ type: 'link', href: 'https://example.com/post', children: [{ type: 'text', text: 'post' }] }],
      nativeWebPage: {
        kind: 'ready',
        page: {
          url: 'https://example.com/post',
          siteName: 'Example',
          title: 'Native Title',
          description: 'Native description',
          downloadPhoto: async () => cover,
        },
      },
      linkPreviews: [],
    };

    await previewer.enrichTarget(target, new AbortController().signal);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(target.linkPreviews).toEqual([{
      url: 'https://example.com/post',
      siteName: 'Example',
      title: 'Native Title',
      description: 'Native description',
      image: {
        width: 320,
        height: 240,
        thumbnailWebp: Buffer.from('thumb:320x240').toString('base64'),
        fromPlatformWebPage: true,
      },
    }]);
  });

  it('hedges L1 after nativeWaitMs when L0 stays pending, and short-circuits immediately on WebPageEmpty', async () => {
    const media = createStubMedia();
    const tinyIcon = await makePng(64, 64);
    const fetchFn = vi.fn<typeof fetch>(async url => {
      if (String(url).endsWith('/icon.png'))
        return new Response(tinyIcon, { status: 200, headers: { 'content-type': 'image/png' } });
      return new Response(
        '<meta property="og:title" content="From L1"><meta property="og:description" content="L1 desc"><meta property="og:image" content="https://example.com/icon.png">',
        { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
      );
    });

    const previewer = createLinkPreviewer({
      configs: new Map([['chat-1', { ...DEFAULT_LINK_PREVIEW_CONFIG, nativeWaitMs: 30, fetchTimeoutMs: 500, totalTimeoutMs: 1_000 }]]),
      media,
      logger,
      lookup: publicLookup,
      fetchFn,
    });

    const target: InboundBestEffortEnrichTarget = {
      chatId: 'chat-1',
      messageId: '11',
      content: [{ type: 'link', href: 'https://example.com/slow', children: [{ type: 'text', text: 'slow' }] }],
      nativeWebPage: {
        kind: 'pending',
        url: 'https://example.com/slow',
        waitForUpdate: signal => new Promise<NativeWebPageData | null>(resolve => {
          signal.addEventListener('abort', () => resolve(null), { once: true });
        }),
      },
      linkPreviews: [],
    };

    await previewer.enrichTarget(target, new AbortController().signal);
    expect(target.linkPreviews).toEqual([{
      url: 'https://example.com/slow',
      title: 'From L1',
      description: 'L1 desc',
    }]);
    expect(media.enrichImageBuffer).not.toHaveBeenCalled();

    const t0 = Date.now();
    const fastCfg = { ...DEFAULT_LINK_PREVIEW_CONFIG, nativeWaitMs: 5_000, fetchTimeoutMs: 500, totalTimeoutMs: 6_000 };
    const fastPreviewer = createLinkPreviewer({
      configs: new Map([['chat-1', fastCfg]]),
      media,
      logger,
      lookup: publicLookup,
      fetchFn,
    });
    const emptyTarget: InboundBestEffortEnrichTarget = {
      ...target,
      messageId: '12',
      linkPreviews: [],
      nativeWebPage: {
        kind: 'pending',
        url: 'https://example.com/slow',
        waitForUpdate: async () => null,
      },
    };
    await fastPreviewer.enrichTarget(emptyTarget, new AbortController().signal);
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(emptyTarget.linkPreviews[0]?.title).toBe('From L1');
  });

  it('retries with browser UA when bot UA hits 403 and enforces bounded concurrency with URL caching', async () => {
    const media = createStubMedia();
    let active = 0;
    let maxObserved = 0;
    const seenUas: string[] = [];

    const fetchFn = vi.fn<typeof fetch>(async (url, init) => {
      const ua = new Headers(init?.headers).get('user-agent') ?? '';
      seenUas.push(ua);
      active++;
      maxObserved = Math.max(maxObserved, active);
      await new Promise(resolve => setTimeout(resolve, 20));
      active--;
      if (String(url).includes('/ua-check') && ua.includes('TelegramBot'))
        return new Response('Forbidden', { status: 403 });
      return new Response(`<meta property="og:title" content="Title for ${String(url)}">`, {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    });

    const previewer = createLinkPreviewer({
      configs: new Map([['chat-1', { ...DEFAULT_LINK_PREVIEW_CONFIG, maxConcurrency: 2 }]]),
      media,
      logger,
      lookup: publicLookup,
      fetchFn,
    });

    const makeTarget = (id: string, url: string): InboundBestEffortEnrichTarget => ({
      chatId: 'chat-1',
      messageId: id,
      content: [{ type: 'link', href: url, children: [{ type: 'text', text: url }] }],
      linkPreviews: [],
    });

    const t1 = makeTarget('1', 'https://example.com/ua-check');
    const t2 = makeTarget('2', 'https://example.com/page-2');
    const t3 = makeTarget('3', 'https://example.com/page-3');
    const t4 = makeTarget('4', 'https://example.com/page-2');

    await Promise.all([t1, t2, t3, t4].map(t => previewer.enrichTarget(t, new AbortController().signal)));
    expect(maxObserved).toBeLessThanOrEqual(2);
    expect(t1.linkPreviews[0]?.title).toBe('Title for https://example.com/ua-check');
    expect(t2.linkPreviews[0]?.title).toBe('Title for https://example.com/page-2');
    expect(t4.linkPreviews[0]?.title).toBe('Title for https://example.com/page-2');
    expect(seenUas.some(ua => ua.includes('Chrome/'))).toBe(true);
  });

  it('propagates required stage failures while isolating best-effort stage errors in InboundEnrichmentPipeline', async () => {
    const failingMedia: MediaDescriber = {
      enrichInboundMedia: async () => { throw new Error('media down'); },
      enrichImageBuffer: async () => { throw new Error('media down'); },
      ensureImageDescription: async () => { throw new Error('media down'); },
    };
    const throwingPreviewer = {
      enrichTarget: async () => { throw new Error('preview boom'); },
      buildPreviewFromNativePage: async () => null,
      downloadPreviewImage: async () => Buffer.alloc(0),
    };

    const pipeline = createInboundEnrichmentPipeline({
      requiredStages: [createMediaEnrichStage(failingMedia)],
      bestEffortStages: [createLinkPreviewEnrichStage(throwingPreviewer)],
      logger,
      enrichAvatar: async () => true,
      enrichLateWebPage: async () => null,
    });

    const requiredTarget: InboundRequiredEnrichTarget = {
      chatId: 'chat-1',
      messageId: '20',
      plainText: '',
      attachments: [],
      customEmojis: [],
      downloadMedia: async () => undefined,
      attachmentEnrichments: [],
    };
    const bestEffortTarget: InboundBestEffortEnrichTarget = {
      chatId: 'chat-1',
      messageId: '20',
      content: [],
      linkPreviews: [],
    };

    await expect(pipeline.enrichRequired(requiredTarget)).rejects.toThrow('media down');
    await expect(pipeline.enrichBestEffort(bestEffortTarget)).resolves.toBeUndefined();

    // Forward caller AbortSignal into MediaDescriber.enrichInboundMedia via createMediaEnrichStage.
    let forwardedSignal: AbortSignal | undefined;
    const signalSpyMedia: MediaDescriber = {
      enrichInboundMedia: async ({ signal }) => {
        forwardedSignal = signal;
        signal?.throwIfAborted();
        return [];
      },
      enrichImageBuffer: async () => { throw new Error('unused'); },
      ensureImageDescription: async () => { throw new Error('unused'); },
    };
    const signalPipeline = createInboundEnrichmentPipeline({
      requiredStages: [createMediaEnrichStage(signalSpyMedia)],
      bestEffortStages: [],
      logger,
      enrichAvatar: async () => true,
      enrichLateWebPage: async () => null,
    });
    const liveAc = new AbortController();
    await signalPipeline.enrichRequired(requiredTarget, liveAc.signal);
    expect(forwardedSignal).toBe(liveAc.signal);
  });

  it('re-throws aborts without poisoning the negative cache across UA retries', async () => {
    const media = createStubMedia();
    let calls = 0;
    const controller = new AbortController();

    const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
      calls++;
      if (calls === 1) return new Response('Forbidden', { status: 403 });
      if (calls === 2) {
        controller.abort();
        throw new DOMException('Aborted', 'AbortError');
      }
      expect(init?.signal?.aborted).toBe(false);
      return new Response('<meta property="og:title" content="Recovered After Abort">', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    });

    const previewer = createLinkPreviewer({
      configs: new Map([['chat-1', DEFAULT_LINK_PREVIEW_CONFIG]]),
      media,
      logger,
      lookup: publicLookup,
      fetchFn,
    });

    const makeTarget = (id: string): InboundBestEffortEnrichTarget => ({
      chatId: 'chat-1',
      messageId: id,
      content: [{ type: 'link', href: 'https://example.com/transient', children: [{ type: 'text', text: 'link' }] }],
      linkPreviews: [],
    });

    await expect(previewer.enrichTarget(makeTarget('1'), controller.signal)).rejects.toThrow();

    const retryTarget = makeTarget('2');
    await previewer.enrichTarget(retryTarget, new AbortController().signal);
    expect(retryTarget.linkPreviews).toEqual([{
      url: 'https://example.com/transient',
      title: 'Recovered After Abort',
    }]);
  });

  it('matches redirected native previews only via canonical/displayUrl on multi-URL messages without overwriting slot 0', async () => {
    const media = createStubMedia();
    const fetchFn = vi.fn<typeof fetch>(async url => {
      if (String(url) === 'https://first.example/a')
        return new Response('<meta property="og:title" content="First Page">', { status: 200, headers: { 'content-type': 'text/html' } });
      if (String(url) === 'https://short.example/b')
        return new Response('<meta property="og:title" content="Second Page">', { status: 200, headers: { 'content-type': 'text/html' } });
      return new Response('not found', { status: 404 });
    });

    const previewer = createLinkPreviewer({
      configs: new Map([['chat-1', DEFAULT_LINK_PREVIEW_CONFIG]]),
      media,
      logger,
      lookup: publicLookup,
      fetchFn,
    });

    const twoUrlContent = [
      { type: 'link' as const, href: 'https://first.example/a', children: [{ type: 'text' as const, text: 'a' }] },
      { type: 'text' as const, text: ' ' },
      { type: 'link' as const, href: 'https://short.example/b', children: [{ type: 'text' as const, text: 'b' }] },
    ];

    const unmatchedTarget: InboundBestEffortEnrichTarget = {
      chatId: 'chat-1',
      messageId: '30',
      content: twoUrlContent,
      nativeWebPage: {
        kind: 'ready',
        page: {
          url: 'https://redirected.example/final',
          title: 'Redirected Native',
        },
      },
      linkPreviews: [],
    };
    await previewer.enrichTarget(unmatchedTarget, new AbortController().signal);
    expect(unmatchedTarget.linkPreviews).toEqual([
      { url: 'https://first.example/a', title: 'First Page' },
      { url: 'https://short.example/b', title: 'Second Page' },
    ]);

    const displayUrlTarget: InboundBestEffortEnrichTarget = {
      chatId: 'chat-1',
      messageId: '31',
      content: twoUrlContent,
      nativeWebPage: {
        kind: 'ready',
        page: {
          url: 'https://redirected.example/final',
          displayUrl: 'short.example/b',
          title: 'Matched Via DisplayUrl',
        },
      },
      linkPreviews: [],
    };
    await previewer.enrichTarget(displayUrlTarget, new AbortController().signal);
    expect(displayUrlTarget.linkPreviews).toEqual([
      { url: 'https://first.example/a', title: 'First Page' },
      {
        url: 'https://short.example/b',
        resolvedUrl: 'https://redirected.example/final',
        title: 'Matched Via DisplayUrl',
      },
    ]);

    const singleUrlTarget: InboundBestEffortEnrichTarget = {
      chatId: 'chat-1',
      messageId: '32',
      content: [{ type: 'link', href: 'https://short.example/only', children: [{ type: 'text', text: 'only' }] }],
      nativeWebPage: {
        kind: 'ready',
        page: {
          url: 'https://redirected.example/only-final',
          title: 'Single Redirected Native',
        },
      },
      linkPreviews: [],
    };
    await previewer.enrichTarget(singleUrlTarget, new AbortController().signal);
    expect(singleUrlTarget.linkPreviews).toEqual([{
      url: 'https://short.example/only',
      resolvedUrl: 'https://redirected.example/only-final',
      title: 'Single Redirected Native',
    }]);
  });

  it('propagates unexpected errors and aborts from pending native hedge instead of swallowing them', async () => {
    const media = createStubMedia();
    const fetchFn = vi.fn<typeof fetch>(async () => new Response('not found', { status: 404 }));

    const previewer = createLinkPreviewer({
      configs: new Map([['chat-1', { ...DEFAULT_LINK_PREVIEW_CONFIG, nativeWaitMs: 50, fetchTimeoutMs: 500, totalTimeoutMs: 1_000 }]]),
      media,
      logger,
      lookup: publicLookup,
      fetchFn,
    });

    const failingTarget: InboundBestEffortEnrichTarget = {
      chatId: 'chat-1',
      messageId: '40',
      content: [{ type: 'link', href: 'https://example.com/err', children: [{ type: 'text', text: 'err' }] }],
      nativeWebPage: {
        kind: 'pending',
        url: 'https://example.com/err',
        waitForUpdate: async () => { throw new Error('native waiter exploded'); },
      },
      linkPreviews: [],
    };
    await expect(previewer.enrichTarget(failingTarget, new AbortController().signal))
      .rejects.toThrow('native waiter exploded');

    const abortController = new AbortController();
    const abortTarget: InboundBestEffortEnrichTarget = {
      chatId: 'chat-1',
      messageId: '41',
      content: [{ type: 'link', href: 'https://example.com/abort-hedge', children: [{ type: 'text', text: 'abort' }] }],
      nativeWebPage: {
        kind: 'pending',
        url: 'https://example.com/abort-hedge',
        waitForUpdate: () => new Promise(() => {}),
      },
      linkPreviews: [],
    };
    const promise = previewer.enrichTarget(abortTarget, abortController.signal);
    abortController.abort();
    await expect(promise).rejects.toThrow();
  });
});
