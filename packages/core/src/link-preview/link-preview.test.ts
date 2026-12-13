import type { InboundEnrichTarget, MediaDescriber, NativeWebPageData } from '@cahciua/contracts';
import { Format, initLogger, LogLevel, useLogger } from '@guiiai/logg';
import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';

import {
  cleanResolvedUrl,
  createLinkPreviewer,
  DEFAULT_LINK_PREVIEW_CONFIG,
  extractMessageUrls,
  guardedFetch,
  isBlockedHostname,
  isBlockedIp,
  isShellOrBlockPage,
  normalizeUrlKey,
  parseHtmlMetadata,
  shouldEmitResolvedUrl,
} from './index';
import type { DnsLookupFn } from './index';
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
  media: MediaDescriber;
  enrichImageBuffer: ReturnType<typeof vi.fn<MediaDescriber['enrichImageBuffer']>>;
} => {
  const enrichImageBuffer = vi.fn<MediaDescriber['enrichImageBuffer']>(async ({ buffer }) => {
    const meta = await sharp(buffer).metadata();
    return {
      thumbnailWebp: Buffer.from(`thumb:${meta.width}x${meta.height}`).toString('base64'),
      width: meta.width ?? 0,
      height: meta.height ?? 0,
    };
  });
  return {
    media: {
      enrichInboundMedia: vi.fn(async () => []),
      enrichImageBuffer,
    },
    enrichImageBuffer,
  };
};

describe('SSRF protection', () => {
  it('blocks private, loopback, link-local, CGNAT, ULA, and IPv4-mapped IPv6 addresses', () => {
    for (const ip of ['127.0.0.1', '10.0.0.1', '172.16.5.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '::1', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:7f00:1'])
      expect(isBlockedIp(ip)).toBe(true);
    for (const ip of ['93.184.216.34', '8.8.8.8', '2606:2800:220:1:248:1893:25c8:1946'])
      expect(isBlockedIp(ip)).toBe(false);
    expect(isBlockedHostname('localhost')).toBe(true);
    expect(isBlockedHostname('service.local')).toBe(true);
    expect(isBlockedHostname('example.com')).toBe(false);
  });

  it('rejects DNS resolving to private IPs and redirects targeting internal hosts', async () => {
    const fetchFn = vi.fn<typeof fetch>(async url => {
      if (String(url).startsWith('https://public.example/go'))
        return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/secret' } });
      return new Response('ok', { status: 200 });
    });

    await expect(guardedFetch('https://internal.example/', {
      maxBytes: 1024,
      lookup: async () => [{ address: '10.1.2.3', family: 4 }],
      fetchFn,
    })).rejects.toThrow(/Blocked resolved IP/);

    await expect(guardedFetch('https://public.example/go', {
      maxBytes: 1024,
      lookup: publicLookup,
      fetchFn,
    })).rejects.toThrow(/Blocked host/);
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

    // GBK bytes for "中文标题": D6 D0 CE C4 B1 EA CC E2
    const gbkBuf = Buffer.concat([
      Buffer.from('<meta charset="gbk"><title>', 'ascii'),
      Buffer.from([0xD6, 0xD0, 0xCE, 0xC4, 0xB1, 0xEA, 0xCC, 0xE2]),
      Buffer.from('</title>', 'ascii'),
    ]);
    expect(parseHtmlMetadata(gbkBuf, 'https://old.example.cn/', 'text/html').title).toBe('中文标题');

    expect(isShellOrBlockPage({ title: '验证码_哔哩哔哩' }, 'https://www.bilibili.com/video/BV1')).toBe(true);
    expect(isShellOrBlockPage({ title: '小红书 - 你的生活兴趣社区' }, 'https://www.xiaohongshu.com/explore/1')).toBe(true);
  });
});

describe('createLinkPreviewer and InboundEnrichmentPipeline', () => {
  it('uses L0 ready preview with photo filtering and skips L1 fetch', async () => {
    const { media, enrichImageBuffer } = createStubMedia();
    const cover = await makePng(320, 240);
    const fetchFn = vi.fn<typeof fetch>();
    const previewer = createLinkPreviewer({
      configs: new Map([['chat-1', DEFAULT_LINK_PREVIEW_CONFIG]]),
      media,
      logger,
      lookup: publicLookup,
      fetchFn,
    });

    const target: InboundEnrichTarget = {
      chatId: 'chat-1',
      messageId: '10',
      content: [{ type: 'link', href: 'https://example.com/post', children: [{ type: 'text', text: 'post' }] }],
      plainText: 'post',
      attachments: [],
      customEmojis: [],
      downloadMedia: async () => undefined,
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
      attachmentEnrichments: [],
      linkPreviews: [],
    };

    await previewer.enrichTarget(target, new AbortController().signal);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(enrichImageBuffer).toHaveBeenCalledOnce();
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
    const { media } = createStubMedia();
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

    const target: InboundEnrichTarget = {
      chatId: 'chat-1',
      messageId: '11',
      content: [{ type: 'link', href: 'https://example.com/slow', children: [{ type: 'text', text: 'slow' }] }],
      plainText: 'slow',
      attachments: [],
      customEmojis: [],
      downloadMedia: async () => undefined,
      nativeWebPage: {
        kind: 'pending',
        webPageId: 'wp-1',
        url: 'https://example.com/slow',
        // Never resolves during the test window -> triggers L1 hedge after 30ms.
        waitForUpdate: signal => new Promise<NativeWebPageData | null>(resolve => {
          signal.addEventListener('abort', () => resolve(null), { once: true });
        }),
      },
      attachmentEnrichments: [],
      linkPreviews: [],
    };

    await previewer.enrichTarget(target, new AbortController().signal);
    expect(target.linkPreviews).toEqual([{
      url: 'https://example.com/slow',
      title: 'From L1',
      description: 'L1 desc',
      // 64x64 icon was filtered out before imageToText / thumbnail emission.
    }]);
    expect(media.enrichImageBuffer).not.toHaveBeenCalled();

    // WebPageEmpty resolves waitForUpdate to null immediately -> falls back to L1 without waiting nativeWaitMs.
    const t0 = Date.now();
    const fastCfg = { ...DEFAULT_LINK_PREVIEW_CONFIG, nativeWaitMs: 5_000, fetchTimeoutMs: 500, totalTimeoutMs: 6_000 };
    const fastPreviewer = createLinkPreviewer({
      configs: new Map([['chat-1', fastCfg]]),
      media,
      logger,
      lookup: publicLookup,
      fetchFn,
    });
    const emptyTarget: InboundEnrichTarget = {
      ...target,
      messageId: '12',
      linkPreviews: [],
      nativeWebPage: {
        kind: 'pending',
        webPageId: 'wp-2',
        url: 'https://example.com/slow',
        waitForUpdate: async () => null,
      },
    };
    await fastPreviewer.enrichTarget(emptyTarget, new AbortController().signal);
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(emptyTarget.linkPreviews[0]?.title).toBe('From L1');
  });

  it('retries with browser UA when bot UA hits 403 and enforces bounded concurrency with URL caching', async () => {
    const { media } = createStubMedia();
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

    const makeTarget = (id: string, url: string): InboundEnrichTarget => ({
      chatId: 'chat-1',
      messageId: id,
      content: [{ type: 'link', href: url, children: [{ type: 'text', text: url }] }],
      plainText: url,
      attachments: [],
      customEmojis: [],
      downloadMedia: async () => undefined,
      attachmentEnrichments: [],
      linkPreviews: [],
    });

    const t1 = makeTarget('1', 'https://example.com/ua-check');
    const t2 = makeTarget('2', 'https://example.com/page-2');
    const t3 = makeTarget('3', 'https://example.com/page-3');
    const t4 = makeTarget('4', 'https://example.com/page-2'); // duplicate -> inflight/cache dedup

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
    };
    const throwingPreviewer = {
      enrichTarget: async () => { throw new Error('preview boom'); },
      buildPreviewFromNativePage: async () => null,
      downloadPreviewImage: async () => Buffer.alloc(0),
    };

    const pipeline = createInboundEnrichmentPipeline({
      stages: [
        createMediaEnrichStage(failingMedia),
        createLinkPreviewEnrichStage(throwingPreviewer, 500),
      ],
      logger,
    });

    const target: InboundEnrichTarget = {
      chatId: 'chat-1',
      messageId: '20',
      content: [],
      plainText: '',
      attachments: [],
      customEmojis: [],
      downloadMedia: async () => undefined,
      attachmentEnrichments: [],
      linkPreviews: [],
    };

    await expect(pipeline.enrichRequired(target)).rejects.toThrow('media down');
    await expect(pipeline.enrichBestEffort(target)).resolves.toBeUndefined();
  });
});
