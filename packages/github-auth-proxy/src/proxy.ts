import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import type { RequestOptions } from 'node:https';
import { connect as netConnect } from 'node:net';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { createSecureContext, TLSSocket } from 'node:tls';

import type { Logger } from '@guiiai/logg';

import type { ProxyConfig } from './config';
import { asGithubHost, classifyGitHttpOperation, resolveTokenForRequest } from './owner-router';
import type { GithubHost, ResolvedToken } from './owner-router';
import { resolvePublicTunnelAddress } from './ssrf';

export interface UpstreamOverride {
  readonly host: string;
  readonly port: number;
  readonly rejectUnauthorized?: boolean;
}

export interface CreateGithubAuthProxyOptions {
  readonly config: ProxyConfig;
  readonly logger: Logger;
  /** Test hook redirecting intercepted GitHub hosts to local mock HTTPS servers. */
  readonly upstreamOverrides?: Readonly<Partial<Record<GithubHost, UpstreamOverride>>>;
  /** Idle socket timeout in milliseconds (defaults to 5 minutes for large clones/pushes). */
  readonly socketTimeoutMs?: number;
}

export interface GithubAuthProxy {
  readonly start: () => Promise<{ readonly host: string; readonly port: number }>;
  readonly stop: () => Promise<void>;
}

const DEFAULT_SOCKET_TIMEOUT_MS = 5 * 60 * 1_000;
const MAX_GRAPHQL_BODY_BYTES = 10 * 1024 * 1024;
const REPO_AUTH_CACHE_TTL_MS = 5 * 60 * 1_000;
const REPO_AUTH_CACHE_MAX_ENTRIES = 2_048;

const STRIPPED_REQUEST_HEADERS = new Set([
  'authorization',
  'connection',
  'expect',
  'host',
  'keep-alive',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailers',
  'upgrade',
]);

const STRIPPED_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
]);

const parseConnectAuthority = (
  authority: string | undefined,
): { readonly host: string; readonly port: number } | null => {
  if (!authority) return null;
  if (authority.startsWith('[')) {
    const closeIdx = authority.indexOf(']');
    if (closeIdx === -1 || authority[closeIdx + 1] !== ':') return null;
    const host = authority.slice(1, closeIdx);
    const port = Number(authority.slice(closeIdx + 2));
    return host.length > 0 && Number.isInteger(port) && port >= 1 && port <= 65535
      ? { host, port }
      : null;
  }
  const colonIdx = authority.lastIndexOf(':');
  if (colonIdx <= 0) return null;
  const host = authority.slice(0, colonIdx);
  const port = Number(authority.slice(colonIdx + 1));
  return Number.isInteger(port) && port >= 1 && port <= 65535
    ? { host, port }
    : null;
};

const filterRequestHeaders = (
  headers: IncomingHttpHeaders,
  targetHost: string,
  authHeader?: string,
  bufferedBodyLength?: number,
): OutgoingHttpHeaders => {
  const out: OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (STRIPPED_REQUEST_HEADERS.has(lower)) continue;
    if (bufferedBodyLength !== undefined && (lower === 'content-length' || lower === 'transfer-encoding'))
      continue;
    out[lower] = value;
  }
  out.host = targetHost;
  if (authHeader !== undefined) out.authorization = authHeader;
  if (bufferedBodyLength !== undefined) out['content-length'] = String(bufferedBodyLength);
  return out;
};

const filterResponseHeaders = (headers: IncomingHttpHeaders): OutgoingHttpHeaders => {
  const out: OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    if (STRIPPED_RESPONSE_HEADERS.has(key.toLowerCase())) continue;
    out[key] = value;
  }
  return out;
};

const formatGitBasicAuth = (token: string): string =>
  `Basic ${Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64')}`;

const formatBearerAuth = (token: string): string => `Bearer ${token}`;

const formatAuthLabel = (resolved: ResolvedToken, usedAuth: boolean): string => {
  if (!usedAuth || resolved.kind === 'none') return 'anonymous';
  return resolved.kind === 'org' ? `org:${resolved.owner}` : 'fallback';
};

const readBodyUpTo = (req: IncomingMessage, maxBytes: number): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        reject(new Error(`Request body exceeded ${maxBytes} bytes`));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.once('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.once('error', error => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });

const createRepoAuthCache = () => {
  const entries = new Map<string, { readonly requiresAuth: boolean; readonly expiresAt: number }>();

  const get = (repoKey: string): boolean | undefined => {
    const entry = entries.get(repoKey);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      entries.delete(repoKey);
      return undefined;
    }
    return entry.requiresAuth;
  };

  const set = (repoKey: string, requiresAuth: boolean): void => {
    if (entries.size >= REPO_AUTH_CACHE_MAX_ENTRIES && !entries.has(repoKey)) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey !== undefined) entries.delete(oldestKey);
    }
    entries.set(repoKey, {
      requiresAuth,
      expiresAt: Date.now() + REPO_AUTH_CACHE_TTL_MS,
    });
  };

  return { get, set };
};

/**
 * Host-side HTTPS CONNECT proxy injecting per-org and fallback GitHub PATs
 * strictly outside sandboxed clients (`git`, `gh`, `curl`) without locking
 * permissions to read-only.
 */
export const createGithubAuthProxy = (
  options: CreateGithubAuthProxyOptions,
): GithubAuthProxy => {
  const { config, upstreamOverrides } = options;
  const socketTimeoutMs = options.socketTimeoutMs ?? DEFAULT_SOCKET_TIMEOUT_MS;
  const log = options.logger.withContext('github-auth-proxy');

  const cert = readFileSync(config.tls.certPath);
  const key = readFileSync(config.tls.keyPath);
  const secureContext = createSecureContext({ cert, key });
  // Disable upstream keep-alive pooling so intermittent agent git/gh calls never hit stale half-closed sockets.
  const upstreamAgent = new HttpsAgent({ keepAlive: false });

  const routing = {
    orgs: config.orgs,
    ...(config.fallback !== undefined ? { fallback: config.fallback } : {}),
  };
  const repoAuthCache = createRepoAuthCache();
  const socketHosts = new WeakMap<Duplex, GithubHost>();
  const activeSockets = new Set<Duplex>();

  const trackSocket = (socket: Duplex): void => {
    activeSockets.add(socket);
    socket.once('close', () => {
      activeSockets.delete(socket);
    });
  };

  const buildUpstreamRequestOptions = (
    targetHost: GithubHost,
    method: string,
    path: string,
    headers: OutgoingHttpHeaders,
  ): RequestOptions => {
    const override = upstreamOverrides?.[targetHost];
    return {
      agent: upstreamAgent,
      host: override?.host ?? targetHost,
      port: override?.port ?? 443,
      servername: targetHost,
      ...(override?.rejectUnauthorized !== undefined
        ? { rejectUnauthorized: override.rejectUnauthorized }
        : {}),
      method,
      path,
      headers,
      timeout: socketTimeoutMs,
    };
  };

  const sendBufferedUpstream = (
    targetHost: GithubHost,
    method: string,
    path: string,
    headers: OutgoingHttpHeaders,
    body?: Buffer,
  ): Promise<IncomingMessage> =>
    new Promise((resolve, reject) => {
      const upstreamReq = httpsRequest(
        buildUpstreamRequestOptions(targetHost, method, path, headers),
        upstreamRes => resolve(upstreamRes),
      );
      upstreamReq.once('timeout', () => {
        upstreamReq.destroy(new Error(`Upstream request timed out for ${targetHost}${path}`));
      });
      upstreamReq.once('error', reject);
      if (body && body.length > 0) upstreamReq.end(body);
      else upstreamReq.end();
    });

  const pipeUpstreamResponse = (
    upstreamRes: IncomingMessage,
    clientRes: ServerResponse,
  ): Promise<number> =>
    new Promise((resolve, reject) => {
      const status = upstreamRes.statusCode ?? 502;
      clientRes.writeHead(status, upstreamRes.statusMessage, filterResponseHeaders(upstreamRes.headers));
      upstreamRes.pipe(clientRes);
      upstreamRes.once('error', reject);
      clientRes.once('finish', () => resolve(status));
      clientRes.once('close', () => {
        if (!clientRes.writableEnded) upstreamRes.destroy();
        resolve(status);
      });
    });

  const streamRequestUpstream = (
    targetHost: GithubHost,
    req: IncomingMessage,
    res: ServerResponse,
    headers: OutgoingHttpHeaders,
  ): Promise<number> =>
    new Promise((resolve, reject) => {
      const method = req.method ?? 'GET';
      const path = req.url ?? '/';
      const upstreamReq = httpsRequest(
        buildUpstreamRequestOptions(targetHost, method, path, headers),
        upstreamRes => {
          void pipeUpstreamResponse(upstreamRes, res).then(resolve, reject);
        },
      );
      upstreamReq.once('timeout', () => {
        upstreamReq.destroy(new Error(`Upstream stream timed out for ${targetHost}${path}`));
      });
      upstreamReq.once('error', reject);
      req.once('aborted', () => upstreamReq.destroy());
      res.once('close', () => {
        if (!res.writableEnded) upstreamReq.destroy();
      });
      req.pipe(upstreamReq);
    });

  const handleInterceptedRequest = async (
    targetHost: GithubHost,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    const startedAt = Date.now();
    const method = (req.method ?? 'GET').toUpperCase();
    const rawUrl = req.url ?? '/';
    const safePathForLog = rawUrl.split('?')[0] ?? '/';

    const isGraphQl = targetHost === 'api.github.com' && method === 'POST' && safePathForLog === '/graphql';
    let bufferedBody: Buffer | undefined;
    if (isGraphQl) {
      try {
        bufferedBody = await readBodyUpTo(req, MAX_GRAPHQL_BODY_BYTES);
      } catch (error) {
        log.withError(error).withFields({ host: targetHost, path: safePathForLog }).warn('Rejected oversized GraphQL request');
        res.writeHead(413, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Payload Too Large');
        return;
      }
    }

    const resolved = resolveTokenForRequest(
      {
        host: targetHost,
        method,
        url: rawUrl,
        ...(bufferedBody ? { bodyText: bufferedBody.toString('utf8') } : {}),
      },
      routing,
    );
    const token = resolved.kind === 'none' ? undefined : resolved.token;

    try {
      // 1. GitHub API & release asset uploads: inject Bearer token directly (always supports public repos too).
      if (targetHost === 'api.github.com' || targetHost === 'uploads.github.com') {
        const authHeader = token !== undefined ? formatBearerAuth(token) : undefined;
        const headers = filterRequestHeaders(req.headers, targetHost, authHeader, bufferedBody?.length);
        const status = bufferedBody !== undefined
          ? await pipeUpstreamResponse(await sendBufferedUpstream(targetHost, method, rawUrl, headers, bufferedBody), res)
          : await streamRequestUpstream(targetHost, req, res, headers);
        log.withFields({
          host: targetHost,
          method,
          path: safePathForLog,
          ...(resolved.owner ? { owner: resolved.owner } : {}),
          auth: formatAuthLabel(resolved, authHeader !== undefined),
          status,
          ms: Date.now() - startedAt,
        }).debug('Proxied GitHub API request');
        return;
      }

      // 2. raw.githubusercontent.com: anonymous-first on GET/HEAD so fine-grained PATs never fail on public repos.
      if (targetHost === 'raw.githubusercontent.com') {
        if ((method === 'GET' || method === 'HEAD') && token !== undefined) {
          req.resume();
          const anonHeaders = filterRequestHeaders(req.headers, targetHost);
          const firstRes = await sendBufferedUpstream(targetHost, method, rawUrl, anonHeaders);
          if (firstRes.statusCode === 401 || firstRes.statusCode === 404) {
            firstRes.resume();
            const authHeaders = filterRequestHeaders(req.headers, targetHost, formatBearerAuth(token));
            const retryRes = await sendBufferedUpstream(targetHost, method, rawUrl, authHeaders);
            const status = await pipeUpstreamResponse(retryRes, res);
            log.withFields({
              host: targetHost,
              method,
              path: safePathForLog,
              ...(resolved.owner ? { owner: resolved.owner } : {}),
              auth: formatAuthLabel(resolved, true),
              status,
              ms: Date.now() - startedAt,
            }).debug('Proxied raw GitHub request');
            return;
          }
          const status = await pipeUpstreamResponse(firstRes, res);
          log.withFields({
            host: targetHost,
            method,
            path: safePathForLog,
            ...(resolved.owner ? { owner: resolved.owner } : {}),
            auth: 'anonymous',
            status,
            ms: Date.now() - startedAt,
          }).debug('Proxied raw GitHub request');
          return;
        }

        const authHeader = token !== undefined ? formatBearerAuth(token) : undefined;
        const headers = filterRequestHeaders(req.headers, targetHost, authHeader);
        const status = await streamRequestUpstream(targetHost, req, res, headers);
        log.withFields({
          host: targetHost,
          method,
          path: safePathForLog,
          ...(resolved.owner ? { owner: resolved.owner } : {}),
          auth: formatAuthLabel(resolved, authHeader !== undefined),
          status,
          ms: Date.now() - startedAt,
        }).debug('Proxied raw GitHub request');
        return;
      }

      // 3. github.com: smart Git HTTP + web/archive downloads.
      const gitOp = classifyGitHttpOperation(method, rawUrl);

      if (gitOp.kind === 'receive_pack') {
        const authHeader = token !== undefined ? formatGitBasicAuth(token) : undefined;
        const headers = filterRequestHeaders(req.headers, targetHost, authHeader);
        const status = await streamRequestUpstream(targetHost, req, res, headers);
        log.withFields({
          host: targetHost,
          method,
          path: safePathForLog,
          op: gitOp.kind,
          ...(resolved.owner ? { owner: resolved.owner } : {}),
          auth: formatAuthLabel(resolved, authHeader !== undefined),
          status,
          ms: Date.now() - startedAt,
        }).log('Proxied Git push request');
        return;
      }

      if (gitOp.kind === 'upload_pack_refs') {
        req.resume();
        const anonHeaders = filterRequestHeaders(req.headers, targetHost);
        const firstRes = await sendBufferedUpstream(targetHost, method, rawUrl, anonHeaders);
        const firstStatus = firstRes.statusCode ?? 502;

        if ((firstStatus === 401 || firstStatus === 404) && token !== undefined) {
          firstRes.resume();
          const authHeaders = filterRequestHeaders(req.headers, targetHost, formatGitBasicAuth(token));
          const retryRes = await sendBufferedUpstream(targetHost, method, rawUrl, authHeaders);
          const retryStatus = retryRes.statusCode ?? 502;
          if (retryStatus < 400) repoAuthCache.set(gitOp.repoKey, true);
          const status = await pipeUpstreamResponse(retryRes, res);
          log.withFields({
            host: targetHost,
            method,
            path: safePathForLog,
            op: gitOp.kind,
            ...(resolved.owner ? { owner: resolved.owner } : {}),
            auth: formatAuthLabel(resolved, true),
            status,
            ms: Date.now() - startedAt,
          }).log('Proxied Git refs request');
          return;
        }

        if (firstStatus < 400) repoAuthCache.set(gitOp.repoKey, false);
        const status = await pipeUpstreamResponse(firstRes, res);
        log.withFields({
          host: targetHost,
          method,
          path: safePathForLog,
          op: gitOp.kind,
          ...(resolved.owner ? { owner: resolved.owner } : {}),
          auth: 'anonymous',
          status,
          ms: Date.now() - startedAt,
        }).debug('Proxied Git refs request');
        return;
      }

      if (gitOp.kind === 'upload_pack') {
        const cachedRequiresAuth = repoAuthCache.get(gitOp.repoKey);
        const shouldAuth = cachedRequiresAuth ?? (resolved.kind === 'org');
        const authHeader = shouldAuth && token !== undefined ? formatGitBasicAuth(token) : undefined;
        const headers = filterRequestHeaders(req.headers, targetHost, authHeader);
        const status = await streamRequestUpstream(targetHost, req, res, headers);
        log.withFields({
          host: targetHost,
          method,
          path: safePathForLog,
          op: gitOp.kind,
          ...(resolved.owner ? { owner: resolved.owner } : {}),
          auth: formatAuthLabel(resolved, authHeader !== undefined),
          status,
          ms: Date.now() - startedAt,
        }).debug('Proxied Git upload-pack request');
        return;
      }

      // Other github.com endpoints (e.g. archive tarballs, release downloads): anonymous-first on GET/HEAD.
      if ((method === 'GET' || method === 'HEAD') && token !== undefined) {
        req.resume();
        const anonHeaders = filterRequestHeaders(req.headers, targetHost);
        const firstRes = await sendBufferedUpstream(targetHost, method, rawUrl, anonHeaders);
        if (firstRes.statusCode === 401 || firstRes.statusCode === 404) {
          firstRes.resume();
          const authHeaders = filterRequestHeaders(req.headers, targetHost, formatBearerAuth(token));
          const retryRes = await sendBufferedUpstream(targetHost, method, rawUrl, authHeaders);
          const status = await pipeUpstreamResponse(retryRes, res);
          log.withFields({
            host: targetHost,
            method,
            path: safePathForLog,
            ...(resolved.owner ? { owner: resolved.owner } : {}),
            auth: formatAuthLabel(resolved, true),
            status,
            ms: Date.now() - startedAt,
          }).debug('Proxied GitHub web request');
          return;
        }
        const status = await pipeUpstreamResponse(firstRes, res);
        log.withFields({
          host: targetHost,
          method,
          path: safePathForLog,
          ...(resolved.owner ? { owner: resolved.owner } : {}),
          auth: 'anonymous',
          status,
          ms: Date.now() - startedAt,
        }).debug('Proxied GitHub web request');
        return;
      }

      const authHeader = token !== undefined ? formatBearerAuth(token) : undefined;
      const headers = filterRequestHeaders(req.headers, targetHost, authHeader);
      const status = await streamRequestUpstream(targetHost, req, res, headers);
      log.withFields({
        host: targetHost,
        method,
        path: safePathForLog,
        ...(resolved.owner ? { owner: resolved.owner } : {}),
        auth: formatAuthLabel(resolved, authHeader !== undefined),
        status,
        ms: Date.now() - startedAt,
      }).debug('Proxied GitHub web request');
    } catch (error) {
      log.withError(error).withFields({ host: targetHost, method, path: safePathForLog }).warn('Upstream GitHub request failed');
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Bad Gateway');
      } else if (!res.writableEnded) {
        res.destroy();
      }
    }
  };

  const innerServer = createServer((req, res) => {
    const targetHost = socketHosts.get(req.socket);
    if (!targetHost) {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Missing target host');
      return;
    }
    void handleInterceptedRequest(targetHost, req, res);
  });
  innerServer.requestTimeout = 0;
  innerServer.headersTimeout = 60_000;

  const proxyServer = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('ok\n');
      return;
    }
    res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('HTTPS CONNECT proxy only\n');
  });

  proxyServer.on('connection', (socket: Socket) => {
    socket.setTimeout(socketTimeoutMs, () => socket.destroy());
    trackSocket(socket);
  });

  proxyServer.on('connect', (req: IncomingMessage, clientSocket: Duplex, head: Buffer) => {
    trackSocket(clientSocket);
    clientSocket.on('error', () => {
      clientSocket.destroy();
    });

    const authority = parseConnectAuthority(req.url);
    if (authority?.port !== 443) {
      clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }

    const githubHost = asGithubHost(authority.host);
    if (githubHost) {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) clientSocket.unshift(head);

      const tlsSocket = new TLSSocket(clientSocket, {
        isServer: true,
        secureContext,
        ALPNProtocols: ['http/1.1'],
      });
      trackSocket(tlsSocket);
      socketHosts.set(tlsSocket, githubHost);
      tlsSocket.on('error', error => {
        log.withError(error).withFields({ host: githubHost }).debug('TLS tunnel error');
        tlsSocket.destroy();
      });
      innerServer.emit('connection', tlsSocket);
      return;
    }

    // Blind TCP passthrough for public HTTPS hosts (e.g. GitHub release/Actions CDN redirects) with zero auth injection.
    void resolvePublicTunnelAddress(authority.host)
      .then(({ address, family }) => {
        if (clientSocket.destroyed) return;
        const upstreamSocket = netConnect({ host: address, port: authority.port, family });
        trackSocket(upstreamSocket);
        upstreamSocket.setTimeout(socketTimeoutMs, () => upstreamSocket.destroy());

        let established = false;
        upstreamSocket.once('connect', () => {
          established = true;
          clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (head.length > 0) upstreamSocket.write(head);
          upstreamSocket.pipe(clientSocket);
          clientSocket.pipe(upstreamSocket);
        });
        upstreamSocket.on('error', () => {
          if (!established && !clientSocket.destroyed)
            clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
          clientSocket.destroy();
        });
        clientSocket.once('close', () => upstreamSocket.destroy());
      })
      .catch(error => {
        log.withError(error).withFields({ host: authority.host }).warn('Blocked CONNECT blind-tunnel target');
        if (!clientSocket.destroyed)
          clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      });
  });

  return {
    start: () => new Promise((resolve, reject) => {
      proxyServer.once('error', reject);
      proxyServer.listen(config.listen.port, config.listen.host, () => {
        proxyServer.off('error', reject);
        const addr = proxyServer.address();
        const bound = typeof addr === 'object' ? addr : null;
        const host = bound?.address ?? config.listen.host;
        const port = bound?.port ?? config.listen.port;
        log.withFields({
          host,
          port,
          orgs: [...config.orgs.keys()],
          hasFallback: config.fallback !== undefined,
        }).log('GitHub auth proxy listening');
        resolve({ host, port });
      });
    }),

    stop: () => new Promise(resolve => {
      upstreamAgent.destroy();
      for (const socket of activeSockets) socket.destroy();
      activeSockets.clear();
      proxyServer.close(() => {
        innerServer.close(() => resolve());
      });
    }),
  };
};
