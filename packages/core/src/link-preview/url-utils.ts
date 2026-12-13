import type { RichTextNode } from '@cahciua/contracts';

const TELEGRAM_HOSTS = new Set(['t.me', 'telegram.me', 'telegram.dog']);

const TRACKING_QUERY_PARAMS = new Set([
  'fbclid',
  'gclid',
  'yclid',
  'mc_cid',
  'mc_eid',
  'spm_id_from',
  'from_spmid',
  'buvid',
  'vd_source',
  'share_from',
  'share_medium',
  'share_plat',
  'share_session_id',
  'share_source',
  'share_tag',
  'is_story_h5',
  'plat_id',
  'unique_k',
  'mid',
  'up_id',
  'timestamp',
  'ref_src',
  'ref_url',
  'si',
]);

const JUNK_IMAGE_HOSTS = new Set([
  'opengraph.githubassets.com',
]);

const JUNK_IMAGE_EXTENSIONS = /\.(?:svg|ico)(?:$|\?)/i;

const BARE_URL_RE = /https?:\/\/[^\s<>"')\]]+/gi;

export const isTelegramHost = (rawUrl: string): boolean => {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return TELEGRAM_HOSTS.has(host);
  } catch {
    return false;
  }
};

export const normalizeUrlKey = (rawUrl: string): string => {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return rawUrl.trim();
    // Preserve SPA hash-router paths such as `music.163.com/#/song?id=...`.
    if (!parsed.hash.startsWith('#/')) parsed.hash = '';
    return parsed.href.replace(/\/+$/, '');
  } catch {
    return rawUrl.trim();
  }
};

export const cleanResolvedUrl = (rawUrl: string): string => {
  try {
    const parsed = new URL(rawUrl);
    for (const key of [...parsed.searchParams.keys()]) {
      if (key.startsWith('utm_') || TRACKING_QUERY_PARAMS.has(key))
        parsed.searchParams.delete(key);
    }
    if (!parsed.hash.startsWith('#/')) parsed.hash = '';
    return parsed.href;
  } catch {
    return rawUrl;
  }
};

const stripWww = (host: string): string => host.toLowerCase().replace(/^www\./, '');

export const shouldEmitResolvedUrl = (originalUrl: string, resolvedUrl: string): boolean => {
  try {
    const a = new URL(originalUrl);
    const b = new URL(resolvedUrl);
    if (stripWww(a.hostname) !== stripWww(b.hostname)) return true;
    return a.pathname.replace(/\/+$/, '') !== b.pathname.replace(/\/+$/, '');
  } catch {
    return originalUrl !== resolvedUrl;
  }
};

export const isLikelyJunkImageUrl = (rawUrl: string): boolean => {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return true;
    if (JUNK_IMAGE_HOSTS.has(parsed.hostname.toLowerCase())) return true;
    if (JUNK_IMAGE_EXTENSIONS.test(parsed.pathname)) return true;
    return false;
  } catch {
    return true;
  }
};

export const extractBilibiliBvid = (rawUrl: string): string | undefined => {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (host !== 'bilibili.com' && !host.endsWith('.bilibili.com')) return undefined;
    const match = /\/video\/(BV[A-Za-z0-9]+)/.exec(parsed.pathname);
    return match?.[1];
  } catch {
    return undefined;
  }
};

const isHttpUrl = (raw: string): boolean => {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
};

/**
 * Extracts unique http(s) URLs from RichText nodes (skipping `code` / `pre`),
 * preserving appearance order and capping at `maxUrls`.
 */
export const extractMessageUrls = (
  nodes: readonly RichTextNode[],
  maxUrls: number,
): string[] => {
  if (maxUrls <= 0) return [];
  const urls: string[] = [];
  const seen = new Set<string>();

  const push = (raw: string): void => {
    if (urls.length >= maxUrls) return;
    const trimmed = raw.trim();
    if (!isHttpUrl(trimmed)) return;
    const key = normalizeUrlKey(trimmed);
    if (seen.has(key)) return;
    seen.add(key);
    urls.push(trimmed);
  };

  const walk = (list: readonly RichTextNode[]): void => {
    for (const node of list) {
      if (urls.length >= maxUrls) return;
      if (node.type === 'code' || node.type === 'pre' || node.type === 'custom_emoji' || node.type === 'contact')
        continue;
      if (node.type === 'link') {
        push(node.href);
        continue;
      }
      if (node.type === 'text') {
        for (const match of node.text.matchAll(BARE_URL_RE)) {
          if (urls.length >= maxUrls) return;
          push(match[0]);
        }
        continue;
      }
      walk(node.children);
    }
  };

  walk(nodes);
  return urls;
};
