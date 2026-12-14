import { normalizeUrlKey } from '@cahciua/contracts';
import type { RichTextNode } from '@cahciua/contracts';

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

const BARE_URL_RE = /https?:\/\/[^\s<>"')\]]+/gi;

const isHttpUrl = (rawUrl: string): boolean => {
  try {
    const protocol = new URL(rawUrl).protocol;
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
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

export const extractMessageUrls = (
  nodes: readonly RichTextNode[],
  maxUrls: number,
): string[] => {
  const urls: string[] = [];
  const seen = new Set<string>();

  const push = (raw: string): void => {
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
