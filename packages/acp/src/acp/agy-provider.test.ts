import { lstat, mkdir, mkdtemp, readlink, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { buildAcpSubprocessEnvForTesting, createAgyProvider } from './agy-provider';
import type { AcpEndpoint } from './types';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

const makeEndpoint = (workspaceDir: string, args: string[] = []): AcpEndpoint => ({
  name: 'agy',
  provider: 'agy',
  command: 'agy',
  args,
  workspaceDir,
  turnTimeoutSec: 300,
  processPerSession: false,
});

describe('createAgyProvider session isolation', () => {
  it('isolates AGY data dir under <workspaceDir>/.agy-data/state and symlinks host OAuth tokens', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cahciua-agy-provider-'));
    tempDirs.push(root);
    const fakeHomeAgy = join(root, 'home-agy');
    const workspaceDir = join(root, 'workspace');
    await mkdir(fakeHomeAgy, { recursive: true });
    await writeFile(join(fakeHomeAgy, 'antigravity-oauth-token-unified'), 'token-data');
    await writeFile(join(fakeHomeAgy, 'antigravity-oauth-token-unified-session'), '');

    const provider = createAgyProvider({ authSourceDir: fakeHomeAgy });
    const endpoint = makeEndpoint(workspaceDir);
    const cwd = await provider.prepareWorkspace(endpoint);

    const tokenLink = resolve(cwd, '.agy-data', 'state', 'antigravity-oauth-token-unified');
    const sessionLink = resolve(cwd, '.agy-data', 'state', 'antigravity-oauth-token-unified-session');
    expect((await lstat(tokenLink)).isSymbolicLink()).toBe(true);
    expect(await readlink(tokenLink)).toBe(resolve(fakeHomeAgy, 'antigravity-oauth-token-unified'));
    expect((await lstat(sessionLink)).isSymbolicLink()).toBe(true);

    const spec = provider.buildSpawnSpec(endpoint, cwd);
    expect(spec.args).toContain('--gemini-dir');
    expect(spec.args).toContain(resolve(cwd, '.agy-data'));
    expect(spec.args).toContain('--app-data-dir');
    expect(spec.args).toContain('state');
  });

  it('respects explicit user --gemini-dir/--app-data-dir args without adding duplicate flags', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cahciua-agy-provider-custom-'));
    tempDirs.push(root);
    const workspaceDir = join(root, 'workspace');
    const provider = createAgyProvider({ authSourceDir: join(root, 'nonexistent') });
    const endpoint = makeEndpoint(workspaceDir, ['--gemini-dir=/custom/dir', '--app-data-dir', 'custom']);
    const cwd = await provider.prepareWorkspace(endpoint);

    const spec = provider.buildSpawnSpec(endpoint, cwd);
    expect(spec.args.filter(a => a.startsWith('--gemini-dir'))).toEqual(['--gemini-dir=/custom/dir']);
    expect(spec.args.filter(a => a === '--app-data-dir')).toHaveLength(1);
  });

  it('omits MCP tool guide from buildSessionMeta when tools is empty', () => {
    const provider = createAgyProvider();
    const meta = provider.buildSessionMeta('Compact only.', [], 'cahciua') as {
      antigravity: { systemPrompt: { append: string } };
    };
    expect(meta.antigravity.systemPrompt.append).toBe('Compact only.');

    const withTool = provider.buildSessionMeta('Normal mode.', [{
      name: 'bash',
      description: 'run shell',
      parameters: { type: 'object', properties: {} },
    }], 'cahciua') as {
      antigravity: { systemPrompt: { append: string } };
    };
    expect(withTool.antigravity.systemPrompt.append).toContain('`bash`');
  });

  it('strips host secrets from subprocess env while keeping safe OS/runtime/proxy vars and explicit endpoint.env overrides', () => {
    const filtered = buildAcpSubprocessEnvForTesting({
      PATH: '/usr/bin',
      HOME: '/home/tester',
      USER: 'tester',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'en_US.UTF-8',
      TZ: 'UTC',
      TMPDIR: '/tmp',
      XDG_CONFIG_HOME: '/home/tester/.config',
      NODE_OPTIONS: '--max-old-space-size=4096',
      NODE_AUTH_TOKEN: 'leaked-npm-token',
      NVM_DIR: '/home/tester/.nvm',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      NO_PROXY: '127.0.0.1,localhost',
      TELEGRAM_BOT_TOKEN: '123:secret-bot',
      TELEGRAM_API_HASH: 'secret-hash',
      OPENAI_API_KEY: 'sk-openai',
      ANTHROPIC_API_KEY: 'sk-ant',
      TAVILY_API_KEY: 'tvly-secret',
    }, {
      CUSTOM_ACP_FLAG: 'enabled',
      HTTPS_PROXY: 'http://127.0.0.1:8888',
    });

    expect(filtered).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/tester',
      USER: 'tester',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'en_US.UTF-8',
      TZ: 'UTC',
      TMPDIR: '/tmp',
      XDG_CONFIG_HOME: '/home/tester/.config',
      NODE_OPTIONS: '--max-old-space-size=4096',
      NVM_DIR: '/home/tester/.nvm',
      HTTPS_PROXY: 'http://127.0.0.1:8888',
      NO_PROXY: '127.0.0.1,localhost',
      CUSTOM_ACP_FLAG: 'enabled',
    });
  });
});
