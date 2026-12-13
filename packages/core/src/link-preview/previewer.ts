import type {
  ChatLinkPreview,
  InboundEnrichTarget,
  MediaDescriber,
  NativeWebPageData,
} from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';
import pLimit from 'p-limit';
import sharp from 'sharp';

import { isShellOrBlockPage, normalizeMetaText, parseHtmlMetadata } from './html-meta';
import type { ParsedHtmlMeta } from './html-meta';
import { guardedFetch } from './ssrf';
import type { DnsLookupFn } from './ssrf';
import {
  cleanResolvedUrl,
  extractBilibiliBvid,
  extractMessageUrls,
  isLikelyJunkImageUrl,
  isTelegramHost,
  normalizeUrlKey,
  shouldEmitResolvedUrl,
} from './url-utils';

export interface LinkPreviewConfig {
  maxUrlsPerMessage: number;
  maxConcurrency: number;
  nativeWaitMs: number;
  fetchTimeoutMs: number;
  totalTimeoutMs: number;
  rewriteRules: ReadonlyArray<readonly [string, string]>;
}

export const DEFAULT_LINK_PREVIEW_CONFIG: LinkPreviewConfig = {
  maxUrlsPerMessage: 3,
  maxConcurrency: 4,
  nativeWaitMs: 1_500,
  fetchTimeoutMs: 3_500,
  totalTimeoutMs: 5_000,
  rewriteRules: [],
};

const BOT_USER_AGENT = 'TelegramBot (like TwitterBot)';
const BROWSER_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const ACCEPT_LANGUAGE = 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7';
const BROWSER_FIRST_HOSTS = new Set(['mp.weixin.qq.com']);

const HTML_MAX_BYTES = 512 * 1024;
const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const IMAGE_TIMEOUT_MS = 2_500;
const TELEGRAM_NATIVE_WAIT_MS = 2_500;
const MIN_PREVIEW_IMAGE_SHORT_EDGE = 120;
const MIN_PREVIEW_IMAGE_LONG_EDGE = 200;

const CACHE_MAX_ENTRIES = 1024;
const CACHE_HIT_TTL_MS = 60 * 60 * 1000;
const CACHE_MISS_TTL_MS = 5 * 60 * 1000;

interface CachedMeta {
  resolvedUrl?: string;
  siteName?: string;
  title?: string;
  description?: string;
  author?: string;
  imageUrl?: string;
}

interface CacheEntry {
  value: CachedMeta | null;
  expiresAt: number;
}

export interface LinkPreviewerDeps {
  configs: ReadonlyMap<string, LinkPreviewConfig>;
  media: Pick<MediaDescriber, 'enrichImageBuffer'>;
  logger: Logger;
  lookup?: DnsLookupFn;
  fetchFn?: typeof fetch;
}

export interface LinkPreviewer {
  enrichTarget: (target: InboundEnrichTarget, signal: AbortSignal) => Promise<void>;
  buildPreviewFromNativePage: (params: {
    chatId: string;
    page: NativeWebPageData;
    originalUrl?: string;
    signal?: AbortSignal;
  }) => Promise<ChatLinkPreview | null>;
  downloadPreviewImage: (imageUrl: string, referer?: string, signal?: AbortSignal) => Promise<Buffer>;
}

const createTimeoutSignal = (ms: number, parent?: AbortSignal): AbortSignal => {
  const timeout = AbortSignal.timeout(ms);
  return parent ? AbortSignal.any([parent, timeout]) : timeout;
};

const delayWithSignal = (ms: number, signal: AbortSignal): Promise<boolean> =>
  new Promise(resolve => {
    if (signal.aborted) {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });

const isImageAcceptable = (width: number, height: number): boolean =>
  Math.min(width, height) >= MIN_PREVIEW_IMAGE_SHORT_EDGE
  && Math.max(width, height) >= MIN_PREVIEW_IMAGE_LONG_EDGE;

export const downloadGuardedImage = async (
  imageUrl: string,
  options: {
    referer?: string;
    signal?: AbortSignal;
    lookup?: DnsLookupFn;
    fetchFn?: typeof fetch;
  } = {},
): Promise<Buffer> => {
  const signal = createTimeoutSignal(IMAGE_TIMEOUT_MS, options.signal);
  const res = await guardedFetch(imageUrl, {
    headers: {
      'User-Agent': BROWSER_USER_AGENT,
      Accept: 'image/avif,image/webp,image/png,image/jpeg,*/*;q=0.8',
      ...(options.referer ? { Referer: options.referer } : {}),
    },
    signal,
    maxBytes: IMAGE_MAX_BYTES,
    truncateOnLimit: false,
    lookup: options.lookup,
    fetchFn: options.fetchFn,
  });
  if (res.status < 200 || res.status >= 300)
    throw new Error(`Preview image HTTP ${res.status}`);
  const contentType = res.headers.get('content-type')?.toLowerCase() ?? '';
  if (contentType && !contentType.startsWith('image/') && !contentType.includes('octet-stream'))
    throw new Error(`Preview image unexpected content-type: ${contentType}`);
  if (contentType.includes('svg') || contentType.includes('icon'))
    throw new Error(`Skipped vector/icon preview image: ${contentType}`);
  return res.body;
};

const fetchBilibiliApiMeta = async (
  bvid: string,
  originalUrl: string,
  signal: AbortSignal,
  lookup?: DnsLookupFn,
  fetchFn?: typeof fetch,
): Promise<CachedMeta | null> => {
  const apiUrl = `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`;
  const res = await guardedFetch(apiUrl, {
    headers: { 'User-Agent': BROWSER_USER_AGENT, Accept: 'application/json' },
    signal,
    maxBytes: 128 * 1024,
    truncateOnLimit: false,
    lookup,
    fetchFn,
  });
  if (res.status !== 200) return null;
  const parsed = JSON.parse(res.body.toString('utf8')) as {
    code?: number;
    data?: { title?: string; desc?: string; pic?: string; owner?: { name?: string } };
  };
  if (parsed.code !== 0 || !parsed.data?.title) return null;
  const cleaned = cleanResolvedUrl(`https://www.bilibili.com/video/${bvid}`);
  const desc = parsed.data.desc ? normalizeMetaText(parsed.data.desc) : undefined;
  const pic = parsed.data.pic?.replace(/^http:\/\//i, 'https://');
  return {
    ...(shouldEmitResolvedUrl(originalUrl, cleaned) ? { resolvedUrl: cleaned } : {}),
    siteName: 'bilibili',
    title: normalizeMetaText(parsed.data.title),
    ...(desc && desc !== '-' ? { description: desc } : {}),
    ...(parsed.data.owner?.name ? { author: parsed.data.owner.name } : {}),
    ...(pic ? { imageUrl: pic } : {}),
  };
};

export const createLinkPreviewer = (deps: LinkPreviewerDeps): LinkPreviewer => {
  const log = deps.logger.withContext('link-preview');
  const maxConcurrency = Math.max(
    1,
    ...[...deps.configs.values()].map(c => c.maxConcurrency),
  );
  const fetchLimit = pLimit(maxConcurrency);
  const cache = new Map<string, CacheEntry>();
  const inflight = new Map<string, Promise<CachedMeta | null>>();

  const compiledRewrites = new Map<string, Array<{ re: RegExp; replacement: string }>>();
  for (const [chatId, cfg] of deps.configs) {
    compiledRewrites.set(
      chatId,
      cfg.rewriteRules.map(([pattern, replacement]) => ({ re: new RegExp(pattern), replacement })),
    );
  }

  const getCached = (key: string): CachedMeta | null | undefined => {
    const entry = cache.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      cache.delete(key);
      return undefined;
    }
    // Refresh LRU order.
    cache.delete(key);
    cache.set(key, entry);
    return entry.value;
  };

  const setCached = (key: string, value: CachedMeta | null): void => {
    if (cache.size >= CACHE_MAX_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, {
      value,
      expiresAt: Date.now() + (value ? CACHE_HIT_TTL_MS : CACHE_MISS_TTL_MS),
    });
  };

  const applyRewrite = (chatId: string, url: string): string => {
    const rules = compiledRewrites.get(chatId);
    if (!rules || rules.length === 0) return url;
    let current = url;
    for (const { re, replacement } of rules)
      current = current.replace(re, replacement);
    return current;
  };

  const fetchHtmlOnce = async (
    targetUrl: string,
    userAgent: string,
    signal: AbortSignal,
  ): Promise<{ finalUrl: string; status: number; meta: ParsedHtmlMeta | null }> => {
    const res = await guardedFetch(targetUrl, {
      headers: {
        'User-Agent': userAgent,
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1',
        'Accept-Language': ACCEPT_LANGUAGE,
      },
      signal,
      maxBytes: HTML_MAX_BYTES,
      truncateOnLimit: true,
      lookup: deps.lookup,
      fetchFn: deps.fetchFn,
    });
    if (res.status < 200 || res.status >= 300)
      return { finalUrl: res.url, status: res.status, meta: null };

    const contentType = res.headers.get('content-type')?.toLowerCase() ?? '';
    if (contentType && !contentType.includes('html') && !contentType.includes('xml') && !contentType.includes('text/plain'))
      return { finalUrl: res.url, status: res.status, meta: null };

    const meta = parseHtmlMetadata(res.body, res.url, res.headers.get('content-type'));
    return { finalUrl: res.url, status: res.status, meta };
  };

  const fetchL1MetaUncached = async (
    originalUrl: string,
    fetchUrl: string,
    timeoutMs: number,
    parentSignal: AbortSignal,
  ): Promise<CachedMeta | null> => {
    const signal = createTimeoutSignal(timeoutMs, parentSignal);
    const host = (() => {
      try { return new URL(fetchUrl).hostname.toLowerCase(); } catch { return ''; }
    })();
    const firstUa = BROWSER_FIRST_HOSTS.has(host) ? BROWSER_USER_AGENT : BOT_USER_AGENT;
    const secondUa = firstUa === BOT_USER_AGENT ? BROWSER_USER_AGENT : BOT_USER_AGENT;

    let attempt = await fetchHtmlOnce(fetchUrl, firstUa, signal);
    let usable = attempt.meta !== null && !isShellOrBlockPage(attempt.meta, attempt.finalUrl);

    if (!usable && attempt.status !== 404 && attempt.status !== 410 && !signal.aborted) {
      try {
        const retry = await fetchHtmlOnce(fetchUrl, secondUa, signal);
        if (retry.meta !== null && !isShellOrBlockPage(retry.meta, retry.finalUrl)) {
          attempt = retry;
          usable = true;
        }
      } catch {
        // Keep outcome of first attempt.
      }
    }

    if (!usable) {
      const bvid = extractBilibiliBvid(attempt.finalUrl) ?? extractBilibiliBvid(originalUrl);
      if (bvid && !signal.aborted) {
        try {
          const apiMeta = await fetchBilibiliApiMeta(bvid, originalUrl, signal, deps.lookup, deps.fetchFn);
          if (apiMeta) return apiMeta;
        } catch {
          // Ignore Bilibili API fallback failure.
        }
      }
      return null;
    }

    const meta = attempt.meta!;
    const cleanedFinal = cleanResolvedUrl(
      fetchUrl === originalUrl ? (meta.canonicalUrl ?? attempt.finalUrl) : originalUrl,
    );
    return {
      ...(shouldEmitResolvedUrl(originalUrl, cleanedFinal) ? { resolvedUrl: cleanedFinal } : {}),
      ...(meta.siteName ? { siteName: meta.siteName } : {}),
      ...(meta.title ? { title: meta.title } : {}),
      ...(meta.description ? { description: meta.description } : {}),
      ...(meta.author ? { author: meta.author } : {}),
      ...(meta.imageUrl && !isLikelyJunkImageUrl(meta.imageUrl) ? { imageUrl: meta.imageUrl } : {}),
    };
  };

  const fetchL1Meta = async (
    chatId: string,
    originalUrl: string,
    timeoutMs: number,
    parentSignal: AbortSignal,
  ): Promise<CachedMeta | null> => {
    const fetchUrl = applyRewrite(chatId, originalUrl);
    const cacheKey = normalizeUrlKey(fetchUrl);
    const hit = getCached(cacheKey);
    if (hit !== undefined) return hit;

    let running = inflight.get(cacheKey);
    if (!running) {
      running = fetchLimit(async () => {
        try {
          const result = await fetchL1MetaUncached(originalUrl, fetchUrl, timeoutMs, parentSignal);
          setCached(cacheKey, result);
          return result;
        } catch (error) {
          if (!parentSignal.aborted)
            log.withError(error).withFields({ url: originalUrl }).debug('L1 link preview fetch failed');
          return null;
        }
      });
      inflight.set(cacheKey, running);
      void running.finally(() => { inflight.delete(cacheKey); });
    }
    return await running;
  };

  const enrichPreviewImageBuffer = async (
    chatId: string,
    buffer: Buffer,
    caption: string,
    meta: { imageUrl?: string; fromPlatformWebPage?: boolean },
  ): Promise<ChatLinkPreview['image'] | undefined> => {
    try {
      const dims = await sharp(buffer).metadata();
      if (dims.width == null || dims.height == null || !isImageAcceptable(dims.width, dims.height))
        return undefined;
      const enriched = await deps.media.enrichImageBuffer({ chatId, buffer, caption });
      return {
        width: enriched.width,
        height: enriched.height,
        thumbnailWebp: enriched.thumbnailWebp,
        ...(meta.imageUrl ? { imageUrl: meta.imageUrl } : {}),
        ...(meta.fromPlatformWebPage ? { fromPlatformWebPage: true } : {}),
      };
    } catch (error) {
      log.withError(error).withFields({ chatId }).debug('Preview image enrichment skipped');
      return undefined;
    }
  };

  const materializeL1Preview = async (
    chatId: string,
    originalUrl: string,
    meta: CachedMeta,
    signal: AbortSignal,
  ): Promise<ChatLinkPreview | null> => {
    if (!meta.title && !meta.description) return null;
    let image: ChatLinkPreview['image'] | undefined;
    if (meta.imageUrl && !signal.aborted) {
      try {
        const buffer = await downloadGuardedImage(meta.imageUrl, {
          referer: meta.resolvedUrl ?? originalUrl,
          signal,
          lookup: deps.lookup,
          fetchFn: deps.fetchFn,
        });
        const caption = [meta.title, meta.description].filter(Boolean).join(' — ');
        image = await enrichPreviewImageBuffer(chatId, buffer, caption, { imageUrl: meta.imageUrl });
      } catch (error) {
        log.withError(error).withFields({ url: originalUrl }).debug('Preview image download skipped');
      }
    }

    return {
      url: originalUrl,
      ...(meta.resolvedUrl ? { resolvedUrl: meta.resolvedUrl } : {}),
      ...(meta.siteName ? { siteName: meta.siteName } : {}),
      ...(meta.title ? { title: meta.title } : {}),
      ...(meta.description ? { description: meta.description } : {}),
      ...(meta.author ? { author: meta.author } : {}),
      ...(image ? { image } : {}),
    };
  };

  const buildPreviewFromNativePage: LinkPreviewer['buildPreviewFromNativePage'] = async ({
    chatId,
    page,
    originalUrl,
    signal,
  }) => {
    const title = page.title ? normalizeMetaText(page.title) : undefined;
    const description = page.description ? normalizeMetaText(page.description) : undefined;
    const siteName = page.siteName ? normalizeMetaText(page.siteName) : undefined;
    const author = page.author ? normalizeMetaText(page.author) : undefined;
    if (!title && !description) return null;

    const baseUrl = originalUrl ?? page.url;
    const cleanedResolved = cleanResolvedUrl(page.url);
    let image: ChatLinkPreview['image'] | undefined;
    if (page.downloadPhoto && !signal?.aborted) {
      try {
        const buffer = await page.downloadPhoto();
        if (buffer) {
          const caption = [title, description].filter(Boolean).join(' — ');
          image = await enrichPreviewImageBuffer(chatId, buffer, caption, { fromPlatformWebPage: true });
        }
      } catch (error) {
        log.withError(error).withFields({ chatId, url: baseUrl }).debug('Native web page photo download skipped');
      }
    }

    return {
      url: baseUrl,
      ...(shouldEmitResolvedUrl(baseUrl, cleanedResolved) ? { resolvedUrl: cleanedResolved } : {}),
      ...(siteName ? { siteName } : {}),
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      ...(author ? { author } : {}),
      ...(image ? { image } : {}),
    };
  };

  const resolvePendingNativeWithHedge = async (
    chatId: string,
    originalUrl: string,
    waitForUpdate: (signal: AbortSignal) => Promise<NativeWebPageData | null>,
    cfg: LinkPreviewConfig,
    stageSignal: AbortSignal,
  ): Promise<ChatLinkPreview | null> => {
    if (isTelegramHost(originalUrl)) {
      const tgSignal = createTimeoutSignal(TELEGRAM_NATIVE_WAIT_MS, stageSignal);
      const page = await waitForUpdate(tgSignal);
      if (!page) return null;
      return await buildPreviewFromNativePage({ chatId, page, originalUrl, signal: stageSignal });
    }

    // Start L0 waiter scoped to the full stage budget so it remains alive if L1 hedge launches.
    const l0Promise = waitForUpdate(stageSignal).then(async page => {
      if (!page) return null;
      return await buildPreviewFromNativePage({ chatId, page, originalUrl, signal: stageSignal });
    }).catch(() => null);

    // Phase 1: wait up to `nativeWaitMs` for Telegram L0 (short-circuit immediately on `WebPageEmpty`).
    const first = await Promise.race<ChatLinkPreview | null | 'phase-timeout'>([
      l0Promise,
      delayWithSignal(cfg.nativeWaitMs, stageSignal).then(() => 'phase-timeout' as const),
    ]);
    if (first !== 'phase-timeout' && first !== null) return first;
    if (stageSignal.aborted) return null;

    // Phase 2: launch L1 fetch in parallel while keeping pending L0 alive (unless L0 already returned null).
    const l1Promise = fetchL1Meta(chatId, originalUrl, cfg.fetchTimeoutMs, stageSignal)
      .then(async meta => (meta ? await materializeL1Preview(chatId, originalUrl, meta, stageSignal) : null))
      .catch(() => null);

    if (first === null) return await l1Promise;

    // Race remaining L0 and L1; accept the first non-null preview.
    return await new Promise<ChatLinkPreview | null>(resolve => {
      let settled = false;
      let pending = 2;
      const finish = (value: ChatLinkPreview | null): void => {
        if (settled) return;
        if (value) {
          settled = true;
          resolve(value);
          return;
        }
        pending--;
        if (pending === 0) {
          settled = true;
          resolve(null);
        }
      };
      void l0Promise.then(finish);
      void l1Promise.then(finish);
    });
  };

  const enrichTarget: LinkPreviewer['enrichTarget'] = async (target, signal) => {
    const cfg = deps.configs.get(target.chatId);
    if (!cfg) return;
    const budgetSignal = createTimeoutSignal(cfg.totalTimeoutMs, signal);

    const urls = extractMessageUrls(target.content, cfg.maxUrlsPerMessage);
    const native = target.nativeWebPage;

    // Include native ready/pending URL if message entities missed it (e.g. link-only updates).
    const nativeUrl = native?.kind === 'ready' ? native.page.url : native?.url;
    if (urls.length === 0 && nativeUrl && native?.kind !== 'empty')
      urls.push(nativeUrl);
    if (urls.length === 0) return;

    const nativeKey = nativeUrl ? normalizeUrlKey(nativeUrl) : undefined;
    const nativeIdx = nativeKey
      ? (() => {
          const exact = urls.findIndex(u => normalizeUrlKey(u) === nativeKey);
          return exact !== -1 ? exact : (native?.kind === 'ready' || native?.kind === 'pending' ? 0 : -1);
        })()
      : (native?.kind === 'ready' || native?.kind === 'pending' ? 0 : -1);

    const results = await Promise.all(urls.map(async (url, idx): Promise<ChatLinkPreview | null> => {
      if (idx === nativeIdx && native?.kind === 'ready') {
        const fromNative = await buildPreviewFromNativePage({
          chatId: target.chatId,
          page: native.page,
          originalUrl: url,
          signal: budgetSignal,
        });
        if (fromNative) return fromNative;
      }

      if (idx === nativeIdx && native?.kind === 'pending')
        return await resolvePendingNativeWithHedge(target.chatId, url, native.waitForUpdate, cfg, budgetSignal);

      if (isTelegramHost(url)) return null;
      const meta = await fetchL1Meta(target.chatId, url, cfg.fetchTimeoutMs, budgetSignal);
      if (!meta) return null;
      return await materializeL1Preview(target.chatId, url, meta, budgetSignal);
    }));

    const previews = results.filter((p): p is ChatLinkPreview => p !== null);
    if (previews.length > 0) target.linkPreviews = previews;
  };

  return {
    enrichTarget,
    buildPreviewFromNativePage,
    downloadPreviewImage: (imageUrl, referer, signal) =>
      downloadGuardedImage(imageUrl, {
        referer,
        signal,
        lookup: deps.lookup,
        fetchFn: deps.fetchFn,
      }),
  };
};
