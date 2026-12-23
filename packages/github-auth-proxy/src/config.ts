import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { loadEnvFile } from 'node:process';

import * as v from 'valibot';
import { parse as parseYaml } from 'yaml';

export interface ProxyConfig {
  readonly listen: {
    readonly host: string;
    readonly port: number;
  };
  readonly tls: {
    readonly certPath: string;
    readonly keyPath: string;
  };
  readonly fallback?: string;
  /** Lowercased GitHub owner (user or organization) -> raw PAT/token. */
  readonly orgs: ReadonlyMap<string, string>;
}

const ENV_VAR_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const substituteEnv = (
  value: unknown,
  env: Record<string, string | undefined>,
): unknown => {
  if (typeof value === 'string') {
    return value.replace(ENV_VAR_PATTERN, (_match, name: string, fallback: string | undefined) => {
      const resolved = env[name];
      if (fallback !== undefined)
        return resolved !== undefined && resolved !== '' ? resolved : fallback;
      if (resolved === undefined)
        throw new Error(`Missing environment variable "${name}" referenced in proxy config`);
      return resolved;
    });
  }
  if (Array.isArray(value))
    return value.map(item => substituteEnv(item, env));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value))
      out[key] = substituteEnv(item, env);
    return out;
  }
  return value;
};

const loadOptionalEnvFile = (envPath: string): void => {
  try {
    loadEnvFile(envPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
};

const nonEmptyString = v.pipe(v.string(), v.trim(), v.minLength(1));

const RawProxyConfigSchema = v.strictObject({
  listen: v.optional(
    v.strictObject({
      host: v.optional(nonEmptyString, '127.0.0.1'),
      port: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(65535)), 18080),
    }),
    () => ({ host: '127.0.0.1', port: 18080 }),
  ),
  tls: v.strictObject({
    certPath: nonEmptyString,
    keyPath: nonEmptyString,
  }),
  fallback: v.optional(nonEmptyString),
  orgs: v.optional(v.nullable(v.record(nonEmptyString, nonEmptyString)), () => ({})),
});

export interface ParseProxyConfigOptions {
  readonly baseDir: string;
  readonly env?: Record<string, string | undefined>;
}

export const parseProxyConfig = (
  raw: unknown,
  options: ParseProxyConfigOptions,
): ProxyConfig => {
  const substituted = substituteEnv(raw, options.env ?? process.env);
  const parsed = v.parse(RawProxyConfigSchema, substituted);

  const orgs = new Map<string, string>();
  for (const [owner, token] of Object.entries(parsed.orgs ?? {})) {
    const normalized = owner.toLowerCase();
    if (orgs.has(normalized))
      throw new Error(`Duplicate org entry (case-insensitive): "${owner}"`);
    orgs.set(normalized, token);
  }

  return {
    listen: parsed.listen,
    tls: {
      certPath: resolve(options.baseDir, parsed.tls.certPath),
      keyPath: resolve(options.baseDir, parsed.tls.keyPath),
    },
    ...(parsed.fallback !== undefined ? { fallback: parsed.fallback } : {}),
    orgs,
  };
};

export const loadProxyConfig = (
  configPath: string,
  env?: Record<string, string | undefined>,
): ProxyConfig => {
  const absolutePath = resolve(configPath);
  const baseDir = dirname(absolutePath);
  if (!env) loadOptionalEnvFile(resolve(baseDir, '.env'));
  const text = readFileSync(absolutePath, 'utf8');
  const raw: unknown = parseYaml(text);
  return parseProxyConfig(raw, { baseDir, ...(env ? { env } : {}) });
};
