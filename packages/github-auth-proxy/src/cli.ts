import { Format, LogLevel, setGlobalFormat, setGlobalLogLevel, useLogg } from '@guiiai/logg';

import { generateProxyCerts } from './certs';
import { loadProxyConfig } from './config';
import { createGithubAuthProxy } from './proxy';

const readFlag = (args: readonly string[], flag: string): string | undefined => {
  const index = args.indexOf(flag);
  if (index === -1) return undefined;
  return args[index + 1];
};

const runInitCerts = (args: readonly string[]): void => {
  const dir = readFlag(args, '--dir') ?? './certs';
  const daysRaw = readFlag(args, '--days');
  const days = daysRaw !== undefined ? Number(daysRaw) : undefined;
  if (days !== undefined && (!Number.isInteger(days) || days < 1))
    throw new Error(`Invalid --days value: "${daysRaw}"`);
  const force = args.includes('--force');

  const certs = generateProxyCerts({ dir, ...(days !== undefined ? { days } : {}), force });
  console.log(`CA certificate:   ${certs.caCertPath}`);
  console.log(`CA private key:   ${certs.caKeyPath}`);
  console.log(`Leaf certificate: ${certs.leafCertPath}`);
  console.log(`Leaf private key: ${certs.leafKeyPath}`);
};

const runStart = async (args: readonly string[]): Promise<void> => {
  const configPath = readFlag(args, '--config') ?? process.env.GITHUB_AUTH_PROXY_CONFIG;
  if (!configPath)
    throw new Error('Missing config path: pass --config <path> or set GITHUB_AUTH_PROXY_CONFIG');

  setGlobalFormat(Format.Pretty);
  setGlobalLogLevel(process.env.LOG_LEVEL === 'debug' ? LogLevel.Debug : LogLevel.Log);
  const logger = useLogg('github-auth-proxy');

  const config = loadProxyConfig(configPath);
  const proxy = createGithubAuthProxy({ config, logger });
  await proxy.start();

  let stopping = false;
  const shutdown = (signal: NodeJS.Signals): void => {
    if (stopping) return;
    stopping = true;
    logger.withFields({ signal }).log('Shutting down GitHub auth proxy');
    void proxy.stop().finally(() => process.exit(0));
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
};

const main = async (): Promise<void> => {
  const args = process.argv.slice(2);
  const subcommand = args[0] && !args[0].startsWith('-') ? args[0] : 'start';
  const rest = args[0] && !args[0].startsWith('-') ? args.slice(1) : args;

  if (subcommand === 'init-certs') {
    runInitCerts(rest);
    return;
  }
  if (subcommand === 'start') {
    await runStart(rest);
    return;
  }
  throw new Error(`Unknown command "${subcommand}". Expected "start" or "init-certs".`);
};

void main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
