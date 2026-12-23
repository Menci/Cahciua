import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { INTERCEPTED_GITHUB_HOSTS } from './owner-router';

export interface GenerateProxyCertsOptions {
  readonly dir: string;
  readonly days?: number;
  readonly force?: boolean;
}

export interface GeneratedProxyCerts {
  readonly caCertPath: string;
  readonly caKeyPath: string;
  readonly leafCertPath: string;
  readonly leafKeyPath: string;
}

const DEFAULT_CERT_DAYS = 3650;

const runOpenSsl = (args: readonly string[]): void => {
  execFileSync('openssl', args, { stdio: ['ignore', 'pipe', 'pipe'] });
};

/**
 * Generates a private local CA and a leaf certificate covering GitHub hosts
 * (`github.com`, `api.github.com`, `raw.githubusercontent.com`, `uploads.github.com`).
 */
export const generateProxyCerts = (
  options: GenerateProxyCertsOptions,
): GeneratedProxyCerts => {
  const dir = resolve(options.dir);
  const days = options.days ?? DEFAULT_CERT_DAYS;
  mkdirSync(dir, { recursive: true, mode: 0o700 });

  const caKeyPath = join(dir, 'ca.key');
  const caCertPath = join(dir, 'ca.crt');
  const leafKeyPath = join(dir, 'github-leaf.key');
  const leafCertPath = join(dir, 'github-leaf.crt');
  const csrPath = join(dir, 'github-leaf.csr');
  const extPath = join(dir, 'github-leaf.ext');
  const serialPath = join(dir, 'ca.srl');

  if (!options.force && existsSync(caCertPath) && existsSync(leafCertPath)) {
    return { caCertPath, caKeyPath, leafCertPath, leafKeyPath };
  }

  try {
    runOpenSsl([
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-keyout',
      caKeyPath,
      '-out',
      caCertPath,
      '-days',
      String(days),
      '-subj',
      '/CN=GitHub Auth Proxy Local CA',
      '-addext',
      'basicConstraints=critical,CA:TRUE,pathlen:0',
      '-addext',
      'keyUsage=critical,keyCertSign,cRLSign',
    ]);
    chmodSync(caKeyPath, 0o600);
    chmodSync(caCertPath, 0o644);

    runOpenSsl([
      'req',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-keyout',
      leafKeyPath,
      '-out',
      csrPath,
      '-subj',
      '/CN=github.com',
    ]);
    chmodSync(leafKeyPath, 0o600);

    const sanList = INTERCEPTED_GITHUB_HOSTS.map(host => `DNS:${host}`).join(',');
    writeFileSync(
      extPath,
      [
        'basicConstraints=critical,CA:FALSE',
        'keyUsage=critical,digitalSignature,keyEncipherment',
        'extendedKeyUsage=serverAuth',
        `subjectAltName=${sanList}`,
      ].join('\n'),
      'utf8',
    );

    runOpenSsl([
      'x509',
      '-req',
      '-in',
      csrPath,
      '-CA',
      caCertPath,
      '-CAkey',
      caKeyPath,
      '-CAcreateserial',
      '-out',
      leafCertPath,
      '-days',
      String(days),
      '-extfile',
      extPath,
    ]);
    chmodSync(leafCertPath, 0o644);
  } finally {
    for (const tempPath of [csrPath, extPath, serialPath]) {
      if (existsSync(tempPath)) unlinkSync(tempPath);
    }
  }

  return { caCertPath, caKeyPath, leafCertPath, leafKeyPath };
};
