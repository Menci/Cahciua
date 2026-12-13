import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export type DnsLookupFn = (hostname: string) => Promise<ReadonlyArray<{ address: string; family: number }>>;

const defaultLookup: DnsLookupFn = async hostname =>
  await dnsLookup(hostname, { all: true, verbatim: true });

const ipv4ToInt = (ip: string): number | null => {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    value = ((value << 8) | n) >>> 0;
  }
  return value;
};

const inIpv4Cidr = (ipInt: number, base: string, prefixLen: number): boolean => {
  const baseInt = ipv4ToInt(base);
  if (baseInt === null) return false;
  const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
};

const BLOCKED_IPV4_CIDRS: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

const isBlockedIpv4 = (ip: string): boolean => {
  const ipInt = ipv4ToInt(ip);
  if (ipInt === null) return true;
  return BLOCKED_IPV4_CIDRS.some(([base, prefix]) => inIpv4Cidr(ipInt, base, prefix));
};

const extractMappedIpv4 = (ipv6: string): string | null => {
  const lower = ipv6.toLowerCase();
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (dotted?.[1]) return dotted[1];
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hex?.[1] && hex[2]) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return `${(hi >> 8) & 0xFF}.${hi & 0xFF}.${(lo >> 8) & 0xFF}.${lo & 0xFF}`;
  }
  return null;
};

export const isBlockedIp = (rawIp: string): boolean => {
  const ip = rawIp.replace(/^\[|\]$/g, '').split('%')[0] ?? '';
  const version = isIP(ip);
  if (version === 4) return isBlockedIpv4(ip);
  if (version !== 6) return true;

  const mappedV4 = extractMappedIpv4(ip);
  if (mappedV4) return isBlockedIpv4(mappedV4);

  const lower = ip.toLowerCase();
  if (lower === '::' || lower === '::1') return true;
  const firstGroup = lower.split(':')[0] ?? '';
  if (firstGroup === '') return false;
  const firstWord = parseInt(firstGroup, 16);
  if (Number.isNaN(firstWord)) return true;
  // fc00::/7 (ULA), fe80::/10 (link-local), fec0::/10 (site-local), ff00::/8 (multicast)
  if ((firstWord & 0xFE00) === 0xFC00) return true;
  if ((firstWord & 0xFFC0) === 0xFE80) return true;
  if ((firstWord & 0xFFC0) === 0xFEC0) return true;
  if ((firstWord & 0xFF00) === 0xFF00) return true;
  return false;
};

export const isBlockedHostname = (rawHost: string): boolean => {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal'))
    return true;
  if (isIP(host) !== 0) return isBlockedIp(host);
  return false;
};

const assertSafeUrl = async (rawUrl: string, lookup: DnsLookupFn): Promise<URL> => {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  if (isBlockedHostname(hostname))
    throw new Error(`Blocked host: ${hostname}`);
  if (isIP(hostname) === 0) {
    const records = await lookup(hostname);
    if (records.length === 0) throw new Error(`DNS lookup returned no addresses for ${hostname}`);
    for (const record of records) {
      if (isBlockedIp(record.address))
        throw new Error(`Blocked resolved IP ${record.address} for ${hostname}`);
    }
  }
  return parsed;
};

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface GuardedFetchOptions {
  headers?: Record<string, string>;
  signal?: AbortSignal;
  maxRedirects?: number;
  maxBytes: number;
  /** When true, stops reading cleanly at `maxBytes`; when false, rejects responses exceeding `maxBytes`. */
  truncateOnLimit?: boolean;
  lookup?: DnsLookupFn;
  fetchFn?: typeof fetch;
}

export interface GuardedFetchResult {
  url: string;
  status: number;
  headers: Headers;
  body: Buffer;
}

export const guardedFetch = async (
  initialUrl: string,
  options: GuardedFetchOptions,
): Promise<GuardedFetchResult> => {
  const lookup = options.lookup ?? defaultLookup;
  const fetchFn = options.fetchFn ?? fetch;
  const maxRedirects = options.maxRedirects ?? 5;
  const truncateOnLimit = options.truncateOnLimit ?? false;

  let currentUrl = initialUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const safeUrl = await assertSafeUrl(currentUrl, lookup);
    const res = await fetchFn(safeUrl.href, {
      method: 'GET',
      headers: options.headers,
      redirect: 'manual',
      signal: options.signal,
    });

    if (REDIRECT_STATUSES.has(res.status)) {
      void res.body?.cancel();
      const location = res.headers.get('location');
      if (!location) throw new Error(`Redirect (${res.status}) without Location header`);
      if (hop === maxRedirects) throw new Error(`Too many redirects (>${maxRedirects})`);
      currentUrl = new URL(location, safeUrl).href;
      continue;
    }

    if (!truncateOnLimit) {
      const contentLength = Number(res.headers.get('content-length') ?? '');
      if (Number.isFinite(contentLength) && contentLength > options.maxBytes) {
        void res.body?.cancel();
        throw new Error(`Response size ${contentLength} exceeds limit ${options.maxBytes}`);
      }
    }

    const reader = res.body?.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    if (reader) {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done || !value) break;
          if (total + value.byteLength > options.maxBytes) {
            if (truncateOnLimit) {
              const remaining = options.maxBytes - total;
              if (remaining > 0) chunks.push(value.subarray(0, remaining));
              await reader.cancel();
              break;
            }
            await reader.cancel();
            throw new Error(`Response exceeded max size ${options.maxBytes}`);
          }
          chunks.push(value);
          total += value.byteLength;
        }
      } finally {
        reader.releaseLock();
      }
    }

    return {
      url: safeUrl.href,
      status: res.status,
      headers: res.headers,
      body: Buffer.concat(chunks),
    };
  }

  throw new Error('Redirect loop exceeded limit');
};
