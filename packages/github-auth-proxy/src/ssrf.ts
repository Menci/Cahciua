import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

const isPrivateIpv4 = (ip: string): boolean => {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => Number.isNaN(n) || n < 0 || n > 255))
    return true;
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // RFC 6598 CGNAT
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking
  if (a >= 224) return true; // Multicast / reserved
  return false;
};

export const isPrivateOrLoopbackIp = (rawIp: string): boolean => {
  const ip = rawIp.toLowerCase();
  const family = isIP(ip);
  if (family === 4) return isPrivateIpv4(ip);
  if (family !== 6) return true;

  if (ip === '::' || ip === '::1') return true;
  if (ip.startsWith('::ffff:')) {
    const mapped = ip.slice('::ffff:'.length);
    return isIP(mapped) === 4 ? isPrivateIpv4(mapped) : true;
  }
  if (ip.startsWith('fc') || ip.startsWith('fd')) return true; // Unique local
  if (ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb'))
    return true; // Link-local
  if (ip.startsWith('ff')) return true; // Multicast
  return false;
};

/**
 * Resolves `hostname` and returns a verified public IP address for blind CONNECT
 * tunneling, rejecting loopback, link-local, and RFC 1918/4193 private addresses.
 */
export const resolvePublicTunnelAddress = async (
  hostname: string,
): Promise<{ readonly address: string; readonly family: 4 | 6 }> => {
  const cleanHost = hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname;

  const literalFamily = isIP(cleanHost);
  if (literalFamily === 4 || literalFamily === 6) {
    if (isPrivateOrLoopbackIp(cleanHost))
      throw new Error(`Refused CONNECT tunnel to non-public IP: ${cleanHost}`);
    return { address: cleanHost, family: literalFamily };
  }

  const records = await lookup(cleanHost, { all: true, verbatim: true });
  if (records.length === 0)
    throw new Error(`DNS lookup returned no addresses for ${cleanHost}`);

  for (const record of records) {
    if (isPrivateOrLoopbackIp(record.address))
      throw new Error(`Refused CONNECT tunnel to non-public address ${record.address} for ${cleanHost}`);
  }
  const first = records[0]!;
  return { address: first.address, family: first.family === 6 ? 6 : 4 };
};
