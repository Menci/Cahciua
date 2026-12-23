import { describe, expect, it } from 'vitest';

import { parseProxyConfig } from './config';
import { classifyGitHttpOperation, resolveTokenForRequest } from './owner-router';
import { isPrivateOrLoopbackIp } from './ssrf';

describe('github-auth-proxy config and owner routing', () => {
  it('parses YAML config with env substitution, case-insensitive org keys, and relative cert paths', () => {
    const cfg = parseProxyConfig(
      {
        listen: { host: '172.17.0.1', port: 18080 },
        tls: { certPath: './certs/leaf.crt', keyPath: './certs/leaf.key' },
        fallback: '${FALLBACK_PAT}',
        orgs: {
          Menci: '${MENCI_PAT}',
          'Org-Alpha': 'pat_alpha',
        },
      },
      {
        baseDir: '/tmp/proxy-cfg',
        env: { FALLBACK_PAT: 'pat_fb', MENCI_PAT: 'pat_menci' },
      },
    );

    expect(cfg.listen).toEqual({ host: '172.17.0.1', port: 18080 });
    expect(cfg.tls).toEqual({
      certPath: '/tmp/proxy-cfg/certs/leaf.crt',
      keyPath: '/tmp/proxy-cfg/certs/leaf.key',
    });
    expect(cfg.fallback).toBe('pat_fb');
    expect(cfg.orgs.get('menci')).toBe('pat_menci');
    expect(cfg.orgs.get('org-alpha')).toBe('pat_alpha');
  });

  it('rejects case-insensitive duplicate org entries and missing env vars', () => {
    expect(() => parseProxyConfig(
      {
        tls: { certPath: 'a.crt', keyPath: 'a.key' },
        orgs: { MyOrg: 'pat1', myorg: 'pat2' },
      },
      { baseDir: '/tmp', env: {} },
    )).toThrow(/Duplicate org entry/);

    expect(() => parseProxyConfig(
      {
        tls: { certPath: 'a.crt', keyPath: 'a.key' },
        fallback: '${MISSING_TOKEN}',
      },
      { baseDir: '/tmp', env: {} },
    )).toThrow(/Missing environment variable "MISSING_TOKEN"/);
  });

  it('routes github.com, raw, uploads, REST, and GraphQL requests to the right org or fallback token', () => {
    const routing = {
      orgs: new Map([
        ['menci', 'tok_menci'],
        ['org-a', 'tok_orga'],
      ]),
      fallback: 'tok_fb',
    };

    // Git & raw paths
    expect(resolveTokenForRequest(
      { host: 'github.com', method: 'GET', url: '/Org-A/secret.git/info/refs?service=git-upload-pack' },
      routing,
    )).toEqual({ kind: 'org', owner: 'org-a', token: 'tok_orga' });

    expect(resolveTokenForRequest(
      { host: 'raw.githubusercontent.com', method: 'GET', url: '/Menci/priv/main/README.md' },
      routing,
    )).toEqual({ kind: 'org', owner: 'menci', token: 'tok_menci' });

    expect(resolveTokenForRequest(
      { host: 'uploads.github.com', method: 'POST', url: '/repos/Org-A/secret/releases/1/assets?name=a.zip' },
      routing,
    )).toEqual({ kind: 'org', owner: 'org-a', token: 'tok_orga' });

    // REST paths & search qualifiers
    expect(resolveTokenForRequest(
      { host: 'api.github.com', method: 'GET', url: '/repos/Org-A/secret/pulls' },
      routing,
    )).toEqual({ kind: 'org', owner: 'org-a', token: 'tok_orga' });

    expect(resolveTokenForRequest(
      { host: 'api.github.com', method: 'GET', url: '/search/issues?q=is:pr+repo:Org-A/secret' },
      routing,
    )).toEqual({ kind: 'org', owner: 'org-a', token: 'tok_orga' });

    // GraphQL variables.owner
    expect(resolveTokenForRequest(
      {
        host: 'api.github.com',
        method: 'POST',
        url: '/graphql',
        bodyText: JSON.stringify({
          query: 'query($owner: String!, $repo: String!) { repository(owner: $owner, name: $repo) { id } }',
          variables: { owner: 'Org-A', repo: 'secret' },
        }),
      },
      routing,
    )).toEqual({ kind: 'org', owner: 'org-a', token: 'tok_orga' });

    // GraphQL variables.nameWithOwner
    expect(resolveTokenForRequest(
      {
        host: 'api.github.com',
        method: 'POST',
        url: '/graphql',
        bodyText: JSON.stringify({
          query: 'query($nameWithOwner: String!) { ... }',
          variables: { nameWithOwner: 'Menci/priv' },
        }),
      },
      routing,
    )).toEqual({ kind: 'org', owner: 'menci', token: 'tok_menci' });

    // GraphQL inline repository(owner: "...")
    expect(resolveTokenForRequest(
      {
        host: 'api.github.com',
        method: 'POST',
        url: '/graphql',
        bodyText: JSON.stringify({
          query: '{ repository(owner: "Org-A", name: "secret") { nameWithOwner } }',
        }),
      },
      routing,
    )).toEqual({ kind: 'org', owner: 'org-a', token: 'tok_orga' });

    // GraphQL viewer query without owner -> fallback
    expect(resolveTokenForRequest(
      {
        host: 'api.github.com',
        method: 'POST',
        url: '/graphql',
        bodyText: JSON.stringify({ query: 'query { viewer { login } }' }),
      },
      routing,
    )).toEqual({ kind: 'fallback', token: 'tok_fb' });

    // Cross-org GraphQL referencing two configured orgs -> fallback (ambiguous)
    expect(resolveTokenForRequest(
      {
        host: 'api.github.com',
        method: 'POST',
        url: '/graphql',
        bodyText: JSON.stringify({
          query: '{ a: repository(owner: "Menci", name: "x") { id } b: repository(owner: "Org-A", name: "y") { id } }',
        }),
      },
      routing,
    )).toEqual({ kind: 'fallback', token: 'tok_fb' });

    // Unknown owner without fallback -> none
    expect(resolveTokenForRequest(
      { host: 'api.github.com', method: 'GET', url: '/repos/torvalds/linux' },
      { orgs: routing.orgs },
    )).toEqual({ kind: 'none', owner: 'torvalds' });
  });

  it('classifies Git Smart HTTP operations and identifies private/loopback IPs', () => {
    expect(classifyGitHttpOperation('GET', '/Org-A/priv.git/info/refs?service=git-upload-pack'))
      .toEqual({ kind: 'upload_pack_refs', repoKey: 'org-a/priv' });
    expect(classifyGitHttpOperation('POST', '/Org-A/priv.git/git-upload-pack'))
      .toEqual({ kind: 'upload_pack', repoKey: 'org-a/priv' });
    expect(classifyGitHttpOperation('GET', '/Org-A/priv.git/info/refs?service=git-receive-pack'))
      .toEqual({ kind: 'receive_pack', repoKey: 'org-a/priv' });
    expect(classifyGitHttpOperation('POST', '/Org-A/priv.git/git-receive-pack'))
      .toEqual({ kind: 'receive_pack', repoKey: 'org-a/priv' });
    expect(classifyGitHttpOperation('GET', '/settings/tokens'))
      .toEqual({ kind: 'other' });

    expect(isPrivateOrLoopbackIp('127.0.0.1')).toBe(true);
    expect(isPrivateOrLoopbackIp('172.17.0.1')).toBe(true);
    expect(isPrivateOrLoopbackIp('169.254.169.254')).toBe(true);
    expect(isPrivateOrLoopbackIp('::1')).toBe(true);
    expect(isPrivateOrLoopbackIp('::ffff:127.0.0.1')).toBe(true);
    expect(isPrivateOrLoopbackIp('140.82.113.4')).toBe(false);
  });
});
