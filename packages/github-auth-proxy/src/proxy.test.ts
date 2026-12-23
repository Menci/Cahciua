import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect as tlsConnect } from 'node:tls';

import { createLogg } from '@guiiai/logg';
import { afterEach, describe, expect, it } from 'vitest';

import { generateProxyCerts } from './certs';
import { createGithubAuthProxy } from './proxy';

const logger = createLogg('github-auth-proxy-test');

interface CapturedRequest {
  readonly method: string;
  readonly url: string;
  readonly authorization?: string;
  readonly gitProtocol?: string;
  readonly body: string;
}

const readIncomingBody = (req: IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.once('error', reject);
  });

const sendThroughConnectProxy = (params: {
  readonly proxyPort: number;
  readonly targetHost: string;
  readonly ca: Buffer;
  readonly method: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}): Promise<{ readonly status: number; readonly body: string }> =>
  new Promise((resolve, reject) => {
    const connectReq = httpRequest({
      host: '127.0.0.1',
      port: params.proxyPort,
      method: 'CONNECT',
      path: `${params.targetHost}:443`,
    });

    connectReq.once('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        resolve({ status: res.statusCode ?? 500, body: '' });
        return;
      }

      const tlsSocket = tlsConnect({
        socket,
        servername: params.targetHost,
        ca: params.ca,
      });

      const innerReq = httpsRequest(
        {
          createConnection: () => tlsSocket,
          host: params.targetHost,
          port: 443,
          method: params.method,
          path: params.path,
          headers: {
            connection: 'close',
            ...(params.headers ?? {}),
            ...(params.body !== undefined
              ? { 'content-length': String(Buffer.byteLength(params.body, 'utf8')) }
              : {}),
          },
        },
        innerRes => {
          const chunks: Buffer[] = [];
          innerRes.on('data', (chunk: Buffer) => chunks.push(chunk));
          innerRes.once('end', () => {
            resolve({
              status: innerRes.statusCode ?? 0,
              body: Buffer.concat(chunks).toString('utf8'),
            });
          });
          innerRes.once('error', reject);
        },
      );
      innerReq.once('error', reject);
      if (params.body !== undefined) innerReq.end(params.body);
      else innerReq.end();
    });

    connectReq.once('error', reject);
    connectReq.end();
  });

describe('github-auth-proxy end-to-end TLS CONNECT proxy', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  it('routes multi-org REST/GraphQL/Git/raw requests, keeps public git anonymous, allows push, and blocks private blind tunnels', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'gh-auth-proxy-test-'));
    cleanups.push(async () => {
      rmSync(tempDir, { recursive: true, force: true });
    });

    const certs = generateProxyCerts({ dir: join(tempDir, 'certs') });
    const caBuf = readFileSync(certs.caCertPath);
    const leafCert = readFileSync(certs.leafCertPath);
    const leafKey = readFileSync(certs.leafKeyPath);

    const seenApi: CapturedRequest[] = [];
    const seenGit: CapturedRequest[] = [];
    const seenRaw: CapturedRequest[] = [];

    const startMockUpstream = (
      handler: (req: CapturedRequest) => { status: number; body: string },
      sink: CapturedRequest[],
    ): Promise<{ port: number; close: () => Promise<void> }> =>
      new Promise((resolve, reject) => {
        const srv = createHttpsServer({ cert: leafCert, key: leafKey }, (req, res) => {
          void readIncomingBody(req).then(body => {
            const captured: CapturedRequest = {
              method: req.method ?? 'GET',
              url: req.url ?? '/',
              ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}),
              ...(typeof req.headers['git-protocol'] === 'string' ? { gitProtocol: req.headers['git-protocol'] } : {}),
              body,
            };
            sink.push(captured);
            const reply = handler(captured);
            res.writeHead(reply.status, { 'content-type': 'application/json' });
            res.end(reply.body);
          });
        });
        srv.once('error', reject);
        srv.listen(0, '127.0.0.1', () => {
          const addr = srv.address();
          const port = typeof addr === 'object' && addr ? addr.port : 0;
          resolve({
            port,
            close: () => new Promise(r => srv.close(() => r())),
          });
        });
      });

    const apiUpstream = await startMockUpstream(
      req => ({ status: 200, body: JSON.stringify({ auth: req.authorization ?? null }) }),
      seenApi,
    );
    const gitUpstream = await startMockUpstream(
      req => {
        // Private repo rejects anonymous requests with 401; public repo succeeds anonymously.
        if (req.url.startsWith('/OrgA/private.git/') && !req.authorization)
          return { status: 401, body: 'auth required' };
        return { status: 200, body: JSON.stringify({ auth: req.authorization ?? null, proto: req.gitProtocol ?? null }) };
      },
      seenGit,
    );
    const rawUpstream = await startMockUpstream(
      req => {
        if (req.url.startsWith('/OrgB/secret/') && !req.authorization)
          return { status: 404, body: 'Not Found' };
        return { status: 200, body: JSON.stringify({ auth: req.authorization ?? null }) };
      },
      seenRaw,
    );
    cleanups.push(apiUpstream.close, gitUpstream.close, rawUpstream.close);

    const proxy = createGithubAuthProxy({
      config: {
        listen: { host: '127.0.0.1', port: 0 },
        tls: { certPath: certs.leafCertPath, keyPath: certs.leafKeyPath },
        fallback: 'pat_fallback',
        orgs: new Map([
          ['orga', 'pat_orga'],
          ['orgb', 'pat_orgb'],
        ]),
      },
      logger,
      upstreamOverrides: {
        'api.github.com': { host: '127.0.0.1', port: apiUpstream.port, rejectUnauthorized: false },
        'github.com': { host: '127.0.0.1', port: gitUpstream.port, rejectUnauthorized: false },
        'raw.githubusercontent.com': { host: '127.0.0.1', port: rawUpstream.port, rejectUnauthorized: false },
      },
    });
    const { port: proxyPort } = await proxy.start();
    cleanups.push(() => proxy.stop());

    // 1. REST request replaces placeholder `GH_TOKEN=proxy-managed` with OrgA's PAT.
    const restRes = await sendThroughConnectProxy({
      proxyPort,
      targetHost: 'api.github.com',
      ca: caBuf,
      method: 'GET',
      path: '/repos/OrgA/private/pulls',
      headers: { authorization: 'token proxy-managed' },
    });
    expect(restRes.status).toBe(200);
    expect(JSON.parse(restRes.body)).toEqual({ auth: 'Bearer pat_orga' });

    // 2. GraphQL request routes by `variables.owner` to OrgB, and ownerless `viewer` uses fallback.
    const gqlOrgRes = await sendThroughConnectProxy({
      proxyPort,
      targetHost: 'api.github.com',
      ca: caBuf,
      method: 'POST',
      path: '/graphql',
      headers: { authorization: 'token proxy-managed', 'content-type': 'application/json' },
      body: JSON.stringify({
        query: 'query($owner: String!, $repo: String!) { repository(owner: $owner, name: $repo) { id } }',
        variables: { owner: 'OrgB', repo: 'secret' },
      }),
    });
    expect(JSON.parse(gqlOrgRes.body)).toEqual({ auth: 'Bearer pat_orgb' });

    const gqlViewerRes = await sendThroughConnectProxy({
      proxyPort,
      targetHost: 'api.github.com',
      ca: caBuf,
      method: 'POST',
      path: '/graphql',
      headers: { authorization: 'token proxy-managed', 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'query { viewer { login } }' }),
    });
    expect(JSON.parse(gqlViewerRes.body)).toEqual({ auth: 'Bearer pat_fallback' });

    // 3. Git public repo clone stays completely anonymous (refs + upload-pack) and preserves Git-Protocol header.
    const pubRefs = await sendThroughConnectProxy({
      proxyPort,
      targetHost: 'github.com',
      ca: caBuf,
      method: 'GET',
      path: '/OrgA/public.git/info/refs?service=git-upload-pack',
      headers: { 'git-protocol': 'version=2' },
    });
    expect(pubRefs.status).toBe(200);
    expect(JSON.parse(pubRefs.body)).toEqual({ auth: null, proto: 'version=2' });

    const pubPack = await sendThroughConnectProxy({
      proxyPort,
      targetHost: 'github.com',
      ca: caBuf,
      method: 'POST',
      path: '/OrgA/public.git/git-upload-pack',
      body: '0000',
    });
    expect(pubPack.status).toBe(200);
    expect(JSON.parse(pubPack.body)).toEqual({ auth: null, proto: null });

    // 4. Git private repo clone tries anonymous -> retries with OrgA Basic auth -> caches for upload-pack.
    const expectedOrgABasic = `Basic ${Buffer.from('x-access-token:pat_orga').toString('base64')}`;
    const privRefs = await sendThroughConnectProxy({
      proxyPort,
      targetHost: 'github.com',
      ca: caBuf,
      method: 'GET',
      path: '/OrgA/private.git/info/refs?service=git-upload-pack',
    });
    expect(privRefs.status).toBe(200);
    expect(JSON.parse(privRefs.body)).toEqual({ auth: expectedOrgABasic, proto: null });

    const privPack = await sendThroughConnectProxy({
      proxyPort,
      targetHost: 'github.com',
      ca: caBuf,
      method: 'POST',
      path: '/OrgA/private.git/git-upload-pack',
      body: '0000',
    });
    expect(privPack.status).toBe(200);
    expect(JSON.parse(privPack.body)).toEqual({ auth: expectedOrgABasic, proto: null });

    // 5. Git push (receive-pack) is allowed and immediately injects org auth.
    const pushRes = await sendThroughConnectProxy({
      proxyPort,
      targetHost: 'github.com',
      ca: caBuf,
      method: 'POST',
      path: '/OrgA/private.git/git-receive-pack',
      body: 'pack-bytes',
    });
    expect(pushRes.status).toBe(200);
    expect(JSON.parse(pushRes.body)).toEqual({ auth: expectedOrgABasic, proto: null });

    // 6. raw.githubusercontent.com retries 404 with OrgB Bearer token for private files.
    const rawRes = await sendThroughConnectProxy({
      proxyPort,
      targetHost: 'raw.githubusercontent.com',
      ca: caBuf,
      method: 'GET',
      path: '/OrgB/secret/main/README.md',
    });
    expect(rawRes.status).toBe(200);
    expect(JSON.parse(rawRes.body)).toEqual({ auth: 'Bearer pat_orgb' });

    // 7. Blind CONNECT tunnels to loopback/private IPs or non-443 ports are rejected with 403.
    const blockedLoopback = await sendThroughConnectProxy({
      proxyPort,
      targetHost: '127.0.0.1',
      ca: caBuf,
      method: 'GET',
      path: '/',
    });
    expect(blockedLoopback.status).toBe(403);
  });
});
