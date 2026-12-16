import {
  isAbortError as isContractAbortError,
  isProgrammerError,
  normalizeUrlKey,
  raceWithAbort,
  retryTransient,
} from '@cahciua/contracts';
import type {
  ChatLinkPreview,
  ChatLinkPreviewImage,
  InboundBestEffortEnrichTarget,
  MediaBlobPersister,
  NativeWebPageData,
  NativeWebPageHint,
} from '@cahciua/contracts';
import { generateThumbnailIfAtLeast } from '@cahciua/media';
import type { Logger } from '@guiiai/logg';
import pLimit from 'p-limit';

import { isShellOrBlockPage, normalizeMetaText, parseHtmlMetadata } from './html-meta';
import type { ParsedHtmlMeta } from './html-meta';
import { guardedFetch } from './ssrf';
import type { DnsLookupFn } from './ssrf';
import { cleanResolvedUrl, extractMessageUrls, shouldEmitResolvedUrl } from './url';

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
const TELEGRAM_DEEP_LINK_HOSTS = new Set(['t.me', 'telegram.me', 'telegram.dog']);
const JUNK_IMAGE_HOSTS = new Set(['opengraph.githubassets.com']);
const JUNK_IMAGE_EXTENSIONS = /\.(?:svg|ico)(?:$|\?)/i;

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
  candidateResolvedUrl?: string;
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

interface InflightEntry {
  promise: Promise<CachedMeta | null>;
  controller: AbortController;
  waiters: number;
}

export interface LinkPreviewerDeps {
  configs: ReadonlyMap<string, LinkPreviewConfig>;
  persistMediaBlob: MediaBlobPersister;
  logger: Logger;
  lookup?: DnsLookupFn;
  fetchFn?: typeof fetch;
}

export interface LinkPreviewer {
  enrichTarget: (target: InboundBestEffortEnrichTarget, signal: AbortSignal) => Promise<void>;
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

const createAbortError = (signal?: AbortSignal): unknown =>
  signal?.reason ?? new DOMException('Aborted', 'AbortError');

const isCanceledError = (error: unknown, ...signals: Array<AbortSignal | undefined>): boolean =>
  signals.some(s => s?.aborted) || isContractAbortError(error);

type HedgeOutcome =
  | { ok: true; value: ChatLinkPreview | null }
  | { ok: false; error: unknown };

const settleHedgeBranch = (promise: Promise<ChatLinkPreview | null>): Promise<HedgeOutcome> =>
  promise.then(
    value => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );

const candidateNativeKeys = (native: NativeWebPageHint): ReadonlySet<string> => {
  const keys = new Set<string>();
  const addUrl = (raw: string | undefined): void => {
    if (!raw) return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    if (/^https?:\/\//i.test(trimmed)) {
      keys.add(normalizeUrlKey(trimmed));
    } else {
      keys.add(normalizeUrlKey(`https://${trimmed}`));
      keys.add(normalizeUrlKey(`http://${trimmed}`));
    }
  };
  if (native.kind === 'ready') {
    addUrl(native.page.url);
    addUrl(native.page.displayUrl);
  } else {
    addUrl(native.url);
  }
  return keys;
};

const delayWithSignal = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise(resolve => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });

const isTelegramHost = (rawUrl: string): boolean => {
  try {
    return TELEGRAM_DEEP_LINK_HOSTS.has(new URL(rawUrl).hostname.toLowerCase());
  } catch {
    return false;
  }
};

const isLikelyJunkImageUrl = (rawUrl: string): boolean => {
  const parsed = new URL(rawUrl);
  return JUNK_IMAGE_HOSTS.has(parsed.hostname.toLowerCase()) || JUNK_IMAGE_EXTENSIONS.test(parsed.pathname);
};

const extractBilibiliBvid = (rawUrl: string): string | undefined => {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (host !== 'bilibili.com' && !host.endsWith('.bilibili.com')) return undefined;
    return /\/video\/(BV[A-Za-z0-9]+)/.exec(parsed.pathname)?.[1];
  } catch {
    return undefined;
  }
};

export const createLinkPreviewer = (deps: LinkPreviewerDeps): LinkPreviewer => {
  const log = deps.logger.withContext('link-preview');
  const maxConcurrency = Math.max(
    1,
    ...[...deps.configs.values()].map(c => c.maxConcurrency),
  );
  const fetchLimit = pLimit(maxConcurrency);
  const cache = new Map<string, CacheEntry>();
  const inflight = new Map<string, InflightEntry>();

  const compiledRewrites = new Map<string, Array<{ re: RegExp; replacement: string }>>();
  for (const [chatId, cfg] of deps.configs) {
    if (cfg.rewriteRules.length > 0) {
      compiledRewrites.set(
        chatId,
        cfg.rewriteRules.map(([pattern, replacement]) => ({ re: new RegExp(pattern), replacement })),
      );
    }
  }

  const getCached = (key: string): CachedMeta | null | undefined => {
    const entry = cache.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      cache.delete(key);
      return undefined;
    }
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
    if (!rules) return url;
    let current = url;
    for (const { re, replacement } of rules)
      current = current.replace(re, replacement);
    return current;
  };

  const downloadPreviewImage: LinkPreviewer['downloadPreviewImage'] = async (imageUrl, referer, parentSignal) =>
    await retryTransient(async () => {
      const signal = createTimeoutSignal(IMAGE_TIMEOUT_MS, parentSignal);
      const res = await guardedFetch(imageUrl, {
        headers: {
          'User-Agent': BROWSER_USER_AGENT,
          Accept: 'image/avif,image/webp,image/png,image/jpeg,*/*;q=0.8',
          ...(referer ? { Referer: referer } : {}),
        },
        signal,
        maxBytes: IMAGE_MAX_BYTES,
        truncateOnLimit: false,
        lookup: deps.lookup,
        fetchFn: deps.fetchFn,
      });
      if (res.status < 200 || res.status >= 300)
        throw Object.assign(new Error(`Preview image HTTP ${res.status}`), { status: res.status });
      const contentType = res.headers.get('content-type')?.toLowerCase() ?? '';
      if (contentType && !contentType.startsWith('image/') && !contentType.includes('octet-stream'))
        throw new Error(`Preview image unexpected content-type: ${contentType}`);
      if (contentType.includes('svg') || contentType.includes('icon'))
        throw new Error(`Skipped vector/icon preview image: ${contentType}`);
      return res.body;
    }, { maxRetries: 1, baseDelayMs: 300, maxDelayMs: 1_500, signal: parentSignal });

  const fetchBilibiliApiMeta = async (
    bvid: string,
    signal: AbortSignal,
  ): Promise<CachedMeta | null> => {
    const apiUrl = `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`;
    const res = await retryTransient(async () => {
      const fetched = await guardedFetch(apiUrl, {
        headers: { 'User-Agent': BROWSER_USER_AGENT, Accept: 'application/json' },
        signal,
        maxBytes: 128 * 1024,
        truncateOnLimit: false,
        lookup: deps.lookup,
        fetchFn: deps.fetchFn,
      });
      if (fetched.status === 429 || fetched.status >= 500)
        throw Object.assign(new Error(`Bilibili API HTTP ${fetched.status}`), { status: fetched.status });
      return fetched;
    }, { maxRetries: 1, baseDelayMs: 300, maxDelayMs: 1_500, signal });
    if (res.status !== 200) return null;
    const parsed = JSON.parse(res.body.toString('utf8')) as {
      code?: number;
      data?: { title?: string; desc?: string; pic?: string; owner?: { name?: string } };
    };
    const title = parsed.data?.title ? normalizeMetaText(parsed.data.title) : '';
    if (parsed.code !== 0 || !title) return null;
    const canonical = `https://www.bilibili.com/video/${bvid}`;
    const desc = parsed.data?.desc ? normalizeMetaText(parsed.data.desc) : undefined;
    const pic = parsed.data?.pic?.replace(/^http:\/\//i, 'https://');
    return {
      candidateResolvedUrl: canonical,
      siteName: 'bilibili',
      title,
      ...(desc && desc !== '-' ? { description: desc } : {}),
      ...(parsed.data?.owner?.name ? { author: parsed.data.owner.name } : {}),
      ...(pic ? { imageUrl: pic } : {}),
    };
  };

  const fetchHtmlOnce = async (
    targetUrl: string,
    userAgent: string,
    signal: AbortSignal,
  ): Promise<{ finalUrl: string; status: number; meta: ParsedHtmlMeta | null }> => {
    const res = await retryTransient(
      () => guardedFetch(targetUrl, {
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
      }),
      { maxRetries: 1, baseDelayMs: 300, maxDelayMs: 1_500, signal },
    );
    if (res.status < 200 || res.status >= 300)
      return { finalUrl: res.url, status: res.status, meta: null };

    const contentType = res.headers.get('content-type')?.toLowerCase() ?? '';
    if (contentType && !contentType.includes('html') && !contentType.includes('xml') && !contentType.includes('text/plain'))
      return { finalUrl: res.url, status: res.status, meta: null };

    const meta = parseHtmlMetadata(res.body, res.url, res.headers.get('content-type'));
    return { finalUrl: res.url, status: res.status, meta };
  };

  const fetchDirectMetaUncached = async (
    fetchUrl: string,
    timeoutMs: number,
    parentSignal: AbortSignal,
  ): Promise<{ meta: CachedMeta | null; cacheable: boolean }> => {
    const signal = createTimeoutSignal(timeoutMs, parentSignal);
    const host = new URL(fetchUrl).hostname.toLowerCase();
    const firstUa = BROWSER_FIRST_HOSTS.has(host) ? BROWSER_USER_AGENT : BOT_USER_AGENT;
    const secondUa = firstUa === BOT_USER_AGENT ? BROWSER_USER_AGENT : BOT_USER_AGENT;

    let attempt = await fetchHtmlOnce(fetchUrl, firstUa, signal);
    let usable = attempt.meta !== null && !isShellOrBlockPage(attempt.meta, attempt.finalUrl);
    let transientError = false;

    if (!usable && attempt.status !== 404 && attempt.status !== 410) {
      if (signal.aborted) throw createAbortError(signal);
      try {
        const retry = await fetchHtmlOnce(fetchUrl, secondUa, signal);
        if (retry.meta !== null && !isShellOrBlockPage(retry.meta, retry.finalUrl)) {
          attempt = retry;
          usable = true;
        }
      } catch (error) {
        if (isProgrammerError(error) || isCanceledError(error, signal, parentSignal)) throw error;
        transientError = true;
        log.withError(error).withFields({ url: fetchUrl }).debug('Link preview UA retry failed');
      }
    }

    if (!usable) {
      const bvid = extractBilibiliBvid(attempt.finalUrl) ?? extractBilibiliBvid(fetchUrl);
      if (bvid) {
        if (signal.aborted) throw createAbortError(signal);
        try {
          const apiMeta = await fetchBilibiliApiMeta(bvid, signal);
          if (apiMeta) return { meta: apiMeta, cacheable: true };
        } catch (error) {
          if (isProgrammerError(error) || isCanceledError(error, signal, parentSignal)) throw error;
          transientError = true;
          log.withError(error).withFields({ url: fetchUrl, bvid }).debug('Bilibili link preview API fallback failed');
        }
      }
      if (signal.aborted) throw createAbortError(signal);
      return { meta: null, cacheable: !transientError };
    }

    const meta = attempt.meta!;
    const candidateResolvedUrl = cleanResolvedUrl(meta.canonicalUrl ?? attempt.finalUrl);
    return {
      meta: {
        candidateResolvedUrl,
        ...(meta.siteName ? { siteName: meta.siteName } : {}),
        ...(meta.title ? { title: meta.title } : {}),
        ...(meta.description ? { description: meta.description } : {}),
        ...(meta.author ? { author: meta.author } : {}),
        ...(meta.imageUrl && !isLikelyJunkImageUrl(meta.imageUrl) ? { imageUrl: meta.imageUrl } : {}),
      },
      cacheable: true,
    };
  };

  const fetchDirectMeta = async (
    chatId: string,
    originalUrl: string,
    timeoutMs: number,
    parentSignal: AbortSignal,
  ): Promise<{ meta: CachedMeta | null; fetchUrl: string }> => {
    if (parentSignal.aborted) throw createAbortError(parentSignal);
    const fetchUrl = applyRewrite(chatId, originalUrl);
    const cacheKey = normalizeUrlKey(fetchUrl);
    const hit = getCached(cacheKey);
    if (hit !== undefined) return { meta: hit, fetchUrl };

    let shared = inflight.get(cacheKey);
    if (!shared) {
      const controller = new AbortController();
      const promise = fetchLimit(async () => {
        if (controller.signal.aborted) throw createAbortError(controller.signal);
        try {
          const { meta, cacheable } = await fetchDirectMetaUncached(fetchUrl, timeoutMs, controller.signal);
          if (cacheable) setCached(cacheKey, meta);
          return meta;
        } catch (error) {
          if (isProgrammerError(error)) throw error;
          if (controller.signal.aborted || isContractAbortError(error))
            throw error;
          log.withError(error).withFields({ url: fetchUrl }).debug('Direct link preview fetch failed');
          return null;
        }
      });
      shared = { promise, controller, waiters: 0 };
      inflight.set(cacheKey, shared);
      const cleanup = (): void => {
        if (inflight.get(cacheKey) === shared) inflight.delete(cacheKey);
      };
      promise.then(cleanup, cleanup);
    }

    const entry = shared;
    entry.waiters++;
    let released = false;
    const releaseWaiter = (abortIfLast: boolean): void => {
      if (released) return;
      released = true;
      entry.waiters--;
      if (abortIfLast && entry.waiters === 0) {
        if (inflight.get(cacheKey) === entry) inflight.delete(cacheKey);
        entry.controller.abort(createAbortError(parentSignal));
      }
    };
    const onParentAbort = (): void => releaseWaiter(true);
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
    try {
      const meta = await raceWithAbort(entry.promise, parentSignal, () => createAbortError(parentSignal));
      return { meta, fetchUrl };
    } finally {
      parentSignal.removeEventListener('abort', onParentAbort);
      releaseWaiter(false);
    }
  };

  const buildPreviewImage = async (
    chatId: string,
    buffer: Buffer,
    meta: { imageUrl?: string; fromPlatformWebPage?: boolean },
    signal?: AbortSignal,
  ): Promise<ChatLinkPreviewImage | undefined> => {
    signal?.throwIfAborted();
    let thumb: Awaited<ReturnType<typeof generateThumbnailIfAtLeast>>;
    try {
      thumb = await generateThumbnailIfAtLeast(buffer, {
        minShortEdge: MIN_PREVIEW_IMAGE_SHORT_EDGE,
        minLongEdge: MIN_PREVIEW_IMAGE_LONG_EDGE,
      });
    } catch (error) {
      if (isProgrammerError(error) || isCanceledError(error, signal)) throw error;
      log.withError(error).withFields({ chatId }).debug('Preview image enrichment skipped');
      return undefined;
    }
    signal?.throwIfAborted();
    if (!thumb) return undefined;
    const thumbnailHash = deps.persistMediaBlob(thumb.data);
    return {
      width: thumb.width,
      height: thumb.height,
      thumbnailHash,
      ...(meta.imageUrl ? { imageUrl: meta.imageUrl } : {}),
      ...(meta.fromPlatformWebPage ? { fromPlatformWebPage: true } : {}),
    };
  };

  const buildLinkPreview = async (params: {
    chatId: string;
    url: string;
    resolvedUrl?: string;
    siteName?: string;
    title?: string;
    description?: string;
    author?: string;
    downloadImage?: () => Promise<Buffer | undefined>;
    imageMeta?: { imageUrl?: string; fromPlatformWebPage?: boolean };
    imageErrorMsg: string;
    signal?: AbortSignal;
  }): Promise<ChatLinkPreview | null> => {
    if (!params.title && !params.description) return null;
    let buffer: Buffer | undefined;
    if (params.downloadImage && !params.signal?.aborted) {
      try {
        buffer = await raceWithAbort(params.downloadImage(), params.signal, () => createAbortError(params.signal));
      } catch (error) {
        if (isProgrammerError(error) || isCanceledError(error, params.signal))
          throw error;
        log.withError(error).withFields({ chatId: params.chatId, url: params.url }).debug(params.imageErrorMsg);
      }
    }
    if (params.signal?.aborted) throw createAbortError(params.signal);
    const image = buffer
      ? await buildPreviewImage(params.chatId, buffer, params.imageMeta ?? {}, params.signal)
      : undefined;

    return {
      url: params.url,
      ...(params.resolvedUrl ? { resolvedUrl: params.resolvedUrl } : {}),
      ...(params.siteName ? { siteName: params.siteName } : {}),
      ...(params.title ? { title: params.title } : {}),
      ...(params.description ? { description: params.description } : {}),
      ...(params.author ? { author: params.author } : {}),
      ...(image ? { image } : {}),
    };
  };

  const buildPreviewFromDirectMeta = async (
    chatId: string,
    originalUrl: string,
    fetchUrl: string,
    meta: CachedMeta,
    signal: AbortSignal,
  ): Promise<ChatLinkPreview | null> => {
    const resolvedUrl = fetchUrl === originalUrl
      && meta.candidateResolvedUrl
      && shouldEmitResolvedUrl(originalUrl, meta.candidateResolvedUrl)
      ? meta.candidateResolvedUrl
      : undefined;
    return await buildLinkPreview({
      chatId,
      url: originalUrl,
      resolvedUrl,
      siteName: meta.siteName,
      title: meta.title,
      description: meta.description,
      author: meta.author,
      ...(meta.imageUrl && !signal.aborted
        ? {
            downloadImage: () => downloadPreviewImage(meta.imageUrl!, resolvedUrl ?? originalUrl, signal),
            imageMeta: { imageUrl: meta.imageUrl },
          }
        : {}),
      imageErrorMsg: 'Preview image download skipped',
      signal,
    });
  };

  const buildPreviewFromNativePage: LinkPreviewer['buildPreviewFromNativePage'] = async ({
    chatId,
    page,
    originalUrl,
    signal,
  }) => {
    if (signal?.aborted) throw createAbortError(signal);
    const baseUrl = originalUrl ?? page.url;
    const cleanedResolved = cleanResolvedUrl(page.url);
    return await buildLinkPreview({
      chatId,
      url: baseUrl,
      ...(shouldEmitResolvedUrl(baseUrl, cleanedResolved) ? { resolvedUrl: cleanedResolved } : {}),
      siteName: page.siteName ? normalizeMetaText(page.siteName) : undefined,
      title: page.title ? normalizeMetaText(page.title) : undefined,
      description: page.description ? normalizeMetaText(page.description) : undefined,
      author: page.author ? normalizeMetaText(page.author) : undefined,
      ...(page.downloadPhoto && !signal?.aborted
        ? {
            downloadImage: page.downloadPhoto,
            imageMeta: { fromPlatformWebPage: true },
          }
        : {}),
      imageErrorMsg: 'Native web page photo download skipped',
      signal,
    });
  };

  const resolvePendingNativeWithHedge = async (
    chatId: string,
    originalUrl: string,
    waitForUpdate: (signal: AbortSignal) => Promise<NativeWebPageData | null>,
    cfg: LinkPreviewConfig,
    stageSignal: AbortSignal,
  ): Promise<ChatLinkPreview | null> => {
    if (stageSignal.aborted) throw createAbortError(stageSignal);

    if (isTelegramHost(originalUrl)) {
      const tgSignal = createTimeoutSignal(TELEGRAM_NATIVE_WAIT_MS, stageSignal);
      const page = await waitForUpdate(tgSignal);
      if (stageSignal.aborted) throw createAbortError(stageSignal);
      if (!page) return null;
      return await buildPreviewFromNativePage({ chatId, page, originalUrl, signal: stageSignal });
    }

    const nativeController = new AbortController();
    const nativeSignal = AbortSignal.any([stageSignal, nativeController.signal]);
    const waitController = new AbortController();
    const waitSignal = AbortSignal.any([stageSignal, waitController.signal]);
    const directController = new AbortController();
    const directSignal = AbortSignal.any([stageSignal, directController.signal]);

    // Start native waiter scoped to the full stage budget so it remains alive if direct fetch hedge launches.
    const nativeOutcome = settleHedgeBranch((async () => {
      const page = await waitForUpdate(nativeSignal);
      if (nativeSignal.aborted) throw createAbortError(nativeSignal);
      if (!page) return null;
      return await buildPreviewFromNativePage({ chatId, page, originalUrl, signal: nativeSignal });
    })());

    try {
      const first = await Promise.race<HedgeOutcome | 'phase-timeout'>([
        nativeOutcome,
        delayWithSignal(cfg.nativeWaitMs, waitSignal).then(() => 'phase-timeout' as const),
      ]);
      waitController.abort();

      if (stageSignal.aborted) throw createAbortError(stageSignal);

      let nativeError: unknown;
      let hasNativeError = false;
      if (first !== 'phase-timeout') {
        if (first.ok) {
          if (first.value) return first.value;
        } else {
          if (isCanceledError(first.error, stageSignal)) throw first.error;
          nativeError = first.error;
          hasNativeError = true;
        }
      }

      const directOutcome = settleHedgeBranch((async () => {
        const { meta, fetchUrl } = await fetchDirectMeta(chatId, originalUrl, cfg.fetchTimeoutMs, directSignal);
        if (!meta) return null;
        return await buildPreviewFromDirectMeta(chatId, originalUrl, fetchUrl, meta, directSignal);
      })());

      if (first !== 'phase-timeout') {
        const direct = await directOutcome;
        if (stageSignal.aborted) throw createAbortError(stageSignal);
        if (direct.ok) {
          if (direct.value) {
            if (hasNativeError) {
              log.withError(nativeError).withFields({ chatId, url: originalUrl })
                .warn('Native link preview wait failed; used direct fetch fallback');
            }
            return direct.value;
          }
          if (hasNativeError) throw nativeError;
          return null;
        }
        throw direct.error;
      }

      return await new Promise<ChatLinkPreview | null>((resolve, reject) => {
        let settled = false;
        let pending = 2;
        let branchError: unknown;
        let hasBranchError = false;

        const onStageAbort = (): void => {
          if (settled) return;
          settled = true;
          reject(createAbortError(stageSignal));
        };
        stageSignal.addEventListener('abort', onStageAbort, { once: true });

        const finish = (fn: () => void): void => {
          if (settled) return;
          settled = true;
          stageSignal.removeEventListener('abort', onStageAbort);
          fn();
        };

        const onOutcome = (branch: 'native' | 'direct', outcome: HedgeOutcome): void => {
          if (settled) {
            const branchSignal = branch === 'native' ? nativeSignal : directSignal;
            if (!outcome.ok && !isCanceledError(outcome.error, branchSignal)) {
              log.withError(outcome.error).withFields({ chatId, url: originalUrl, branch })
                .warn('Losing link preview hedge branch failed');
            }
            return;
          }

          if (outcome.ok) {
            if (outcome.value) {
              if (hasBranchError) {
                log.withError(branchError).withFields({ chatId, url: originalUrl })
                  .warn('Other link preview hedge branch failed; using winning preview');
              }
              finish(() => resolve(outcome.value));
              return;
            }
          } else {
            if (isCanceledError(outcome.error, stageSignal)) {
              finish(() => reject(outcome.error));
              return;
            }
            if (!hasBranchError) {
              branchError = outcome.error;
              hasBranchError = true;
            }
          }

          pending--;
          if (pending === 0) {
            if (hasBranchError) finish(() => reject(branchError));
            else finish(() => resolve(null));
          }
        };

        void nativeOutcome.then(outcome => onOutcome('native', outcome));
        void directOutcome.then(outcome => onOutcome('direct', outcome));
      });
    } finally {
      waitController.abort();
      nativeController.abort();
      directController.abort();
    }
  };

  const enrichTarget: LinkPreviewer['enrichTarget'] = async (target, signal) => {
    const cfg = deps.configs.get(target.chatId);
    if (!cfg) return;
    if (signal.aborted) throw createAbortError(signal);
    const budgetSignal = createTimeoutSignal(cfg.totalTimeoutMs, signal);

    const urls = extractMessageUrls(target.content, cfg.maxUrlsPerMessage);
    const native = target.nativeWebPage;

    // Fall back to a ready/pending native URL when content yields no http(s) URL (e.g. schemeless links or attached web pages).
    const nativeUrl = native?.kind === 'ready' ? native.page.url : native?.url;
    if (urls.length === 0 && nativeUrl)
      urls.push(nativeUrl);
    if (urls.length === 0) return;

    const nativeIdx = native
      ? (() => {
          const keys = candidateNativeKeys(native);
          const exact = keys.size > 0 ? urls.findIndex(u => keys.has(normalizeUrlKey(u))) : -1;
          if (exact !== -1) return exact;
          return urls.length === 1 ? 0 : -1;
        })()
      : -1;

    const results = await Promise.all(urls.map(async (url, idx): Promise<ChatLinkPreview | null> => {
      try {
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
        const { meta, fetchUrl } = await fetchDirectMeta(target.chatId, url, cfg.fetchTimeoutMs, budgetSignal);
        if (!meta) return null;
        return await buildPreviewFromDirectMeta(target.chatId, url, fetchUrl, meta, budgetSignal);
      } catch (error) {
        if (signal.aborted) throw error;
        if (budgetSignal.aborted) return null;
        throw error;
      }
    }));

    target.linkPreviews = results.filter((p): p is ChatLinkPreview => p !== null);
  };

  return {
    enrichTarget,
    buildPreviewFromNativePage,
    downloadPreviewImage,
  };
};
