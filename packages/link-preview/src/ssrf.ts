import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

import { raceWithAbort } from '@cahciua/contracts';

export type DnsLookupFn = (hostname: string) => Promise<ReadonlyArray<{ address: string; family: number }>>;

const defaultLookup: DnsLookupFn = async hostname =>
  await dnsLookup(hostname, { all: true, verbatim: true });

const tryIpv4ToInt = (ip: string): number | null => {
  if (isIP(ip) !== 4) return null;
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    value = ((value << 8) | n) >>> 0;
  }
  return value;
};

const ipv4ToInt = (ip: string): number => {
  const value = tryIpv4ToInt(ip);
  if (value === null) throw new Error(`Invalid IPv4 address: ${ip}`);
  return value;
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

const BLOCKED_IPV4_RANGES: ReadonlyArray<readonly [number, number]> = BLOCKED_IPV4_CIDRS.map(([base, prefixLen]) => {
  const mask = (~0 << (32 - prefixLen)) >>> 0;
  return [(ipv4ToInt(base) & mask) >>> 0, mask] as const;
});

const isBlockedIpv4Int = (ipInt: number): boolean =>
  BLOCKED_IPV4_RANGES.some(([network, mask]) => ((ipInt & mask) >>> 0) === network);

const isBlockedIpv4 = (ip: string): boolean => {
  const ipInt = tryIpv4ToInt(ip);
  return ipInt === null || isBlockedIpv4Int(ipInt);
};

type Ipv6Words = readonly [number, number, number, number, number, number, number, number];

const toIpv6Words = (words: readonly number[]): Ipv6Words | null => {
  if (words.length !== 8) return null;
  return [
    words[0]!,
    words[1]!,
    words[2]!,
    words[3]!,
    words[4]!,
    words[5]!,
    words[6]!,
    words[7]!,
  ];
};

const parseIpv6Groups = (section: string, allowTrailingIpv4: boolean): number[] | null => {
  if (section === '') return [];
  const rawGroups = section.split(':');
  const words: number[] = [];
  for (let i = 0; i < rawGroups.length; i++) {
    const group = rawGroups[i]!;
    if (allowTrailingIpv4 && i === rawGroups.length - 1 && group.includes('.')) {
      const v4 = tryIpv4ToInt(group);
      if (v4 === null) return null;
      words.push((v4 >>> 16) & 0xFFFF, v4 & 0xFFFF);
      continue;
    }
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    words.push(parseInt(group, 16));
  }
  return words;
};

const parseIpv6Words = (ip: string): Ipv6Words | null => {
  const halves = ip.toLowerCase().split('::');
  if (halves.length > 2) return null;

  if (halves.length === 1) {
    const words = parseIpv6Groups(halves[0]!, true);
    return words ? toIpv6Words(words) : null;
  }

  const left = parseIpv6Groups(halves[0]!, false);
  const right = parseIpv6Groups(halves[1]!, true);
  if (!left || !right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return toIpv6Words([...left, ...Array<number>(missing).fill(0), ...right]);
};

const wordsToIpv4Int = (hi: number, lo: number): number => (((hi << 16) | lo) >>> 0);

const isBlockedIpv6 = ([w0, w1, w2, w3, w4, w5, w6, w7]: Ipv6Words): boolean => {
  // ::ffff:0:0/96 (IPv4-mapped IPv6): delegate to IPv4 blocklist.
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0xFFFF)
    return isBlockedIpv4Int(wordsToIpv4Int(w6, w7));

  // 64:ff9b::/96 (NAT64 well-known prefix, RFC 6052): delegate embedded IPv4.
  if (w0 === 0x0064 && w1 === 0xFF9B && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0)
    return isBlockedIpv4Int(wordsToIpv4Int(w6, w7));

  // ::/96 (covers ::/128 unspecified, ::1/128 loopback, and deprecated IPv4-compatible ::a.b.c.d).
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0)
    return true;

  // ::ffff:0:0:0/96 (IPv4-translated, RFC 2765) and 64:ff9b:1::/48 (NAT64 local-use, RFC 8215).
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0xFFFF && w5 === 0)
    return true;
  if (w0 === 0x0064 && w1 === 0xFF9B && w2 === 0x0001)
    return true;

  // 100::/64 (discard-only, RFC 6666).
  if (w0 === 0x0100 && w1 === 0 && w2 === 0 && w3 === 0)
    return true;

  // 2001::/32 (Teredo), 2001:2::/48 (benchmarking), 2001:10::/28 & 2001:20::/28 (ORCHID), 2001:db8::/32 (documentation).
  if (w0 === 0x2001) {
    if (w1 === 0 || w1 === 0x0DB8) return true;
    if (w1 === 0x0002 && w2 === 0) return true;
    if ((w1 & 0xFFF0) === 0x0010 || (w1 & 0xFFF0) === 0x0020) return true;
  }

  // 2002::/16 (6to4): block when embedded IPv4 is non-public.
  if (w0 === 0x2002 && isBlockedIpv4Int(wordsToIpv4Int(w1, w2)))
    return true;

  // fc00::/7 (ULA), fe80::/10 (link-local), fec0::/10 (deprecated site-local), ff00::/8 (multicast).
  if ((w0 & 0xFE00) === 0xFC00) return true;
  if ((w0 & 0xFFC0) === 0xFE80) return true;
  if ((w0 & 0xFFC0) === 0xFEC0) return true;
  if ((w0 & 0xFF00) === 0xFF00) return true;

  return false;
};

export const isBlockedIp = (rawIp: string): boolean => {
  const ip = rawIp.replace(/^\[|\]$/g, '').split('%')[0] ?? '';
  const version = isIP(ip);
  if (version === 4) return isBlockedIpv4(ip);
  if (version !== 6) return true;

  const words = parseIpv6Words(ip);
  if (!words) return true;
  return isBlockedIpv6(words);
};

export const isBlockedHostname = (rawHost: string): boolean => {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal'))
    return true;
  const ipCandidate = host.split('%')[0] ?? '';
  if (isIP(ipCandidate) !== 0) return isBlockedIp(host);
  return false;
};

const assertSafeUrl = async (rawUrl: string, lookup: DnsLookupFn, signal?: AbortSignal): Promise<URL> => {
  signal?.throwIfAborted();
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    throw new Error(`Unsupported URL protocol: ${parsed.protocol}`);
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  if (isBlockedHostname(hostname))
    throw new Error(`Blocked host: ${hostname}`);
  if (isIP(hostname) === 0) {
    const records = await raceWithAbort(lookup(hostname), signal);
    signal?.throwIfAborted();
    if (records.length === 0) throw new Error(`DNS lookup returned no addresses for ${hostname}`);
    for (const record of records) {
      if (isBlockedIp(record.address))
        throw new Error(`Blocked resolved IP ${record.address} for ${hostname}`);
    }
  }
  return parsed;
};

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

interface GuardedFetchOptions {
  headers?: Record<string, string>;
  signal?: AbortSignal;
  maxBytes: number;
  /** When true, stops reading cleanly at `maxBytes`; when false, rejects responses exceeding `maxBytes`. */
  truncateOnLimit?: boolean;
  lookup?: DnsLookupFn;
  fetchFn?: typeof fetch;
}

interface GuardedFetchResult {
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
  const truncateOnLimit = options.truncateOnLimit ?? false;

  let currentUrl = initialUrl;
  for (let hop = 0; ; hop++) {
    options.signal?.throwIfAborted();
    const safeUrl = await assertSafeUrl(currentUrl, lookup, options.signal);
    const res = await fetchFn(safeUrl.href, {
      method: 'GET',
      headers: options.headers,
      redirect: 'manual',
      signal: options.signal,
    });

    if (REDIRECT_STATUSES.has(res.status)) {
      void res.body?.cancel().catch(() => {});
      const location = res.headers.get('location');
      if (!location) throw new Error(`Redirect (${res.status}) without Location header`);
      if (hop === MAX_REDIRECTS) throw new Error(`Too many redirects (>${MAX_REDIRECTS})`);
      currentUrl = new URL(location, safeUrl).href;
      continue;
    }

    if (!truncateOnLimit) {
      const contentLength = Number(res.headers.get('content-length') ?? '');
      if (Number.isFinite(contentLength) && contentLength > options.maxBytes) {
        void res.body?.cancel().catch(() => {});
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
          if (done) break;
          if (total + value.byteLength > options.maxBytes) {
            if (truncateOnLimit) {
              const remaining = options.maxBytes - total;
              if (remaining > 0) chunks.push(value.subarray(0, remaining));
              await reader.cancel().catch(() => {});
              break;
            }
            await reader.cancel().catch(() => {});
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
};
