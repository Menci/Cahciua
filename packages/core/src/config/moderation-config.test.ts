import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { parseConfig } from './config';

const directory = mkdtempSync(join(tmpdir(), 'moderation-config-'));
const identityPath = join(directory, 'IDENTITY.md');
const policyPath = join(directory, 'group-policy.md');
writeFileSync(identityPath, 'Shared identity');
writeFileSync(policyPath, 'Group-only moderation policy');

afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});

const fixture = (
  entries: Record<string, Record<string, unknown>>,
  defaultProfile: Record<string, unknown> = {},
) => parseConfig({
  models: { primary: { apiBaseUrl: 'https://example.test', apiKey: 'test', model: 'test', apiFormat: 'openai-chat' } },
  telegram: { botToken: 'test', apiId: 1, apiHash: 'test' },
  runtime: { writeFile: ['cat'], readFile: ['cat'] },
  chats: {
    profiles: {
      default: { systemFiles: [identityPath], ...defaultProfile },
    },
    entries: {
      '-100123': { use: ['default'] },
      '-100456': { use: ['default'] },
      ...Object.fromEntries(
        Object.entries(entries).map(([id, override]) => [id, { use: ['default'], ...override }]),
      ),
    },
  },
});

describe('per-chat moderation configuration', () => {
  it('defaults to disabled and enables only the chosen group with its identity and policy', () => {
    const config = fixture({
      '-100123': { tools: { banSpammer: true }, systemFiles: [identityPath, policyPath] },
    });
    const enabled = config.chats.get('-100123')!;
    const disabled = config.chats.get('-100456')!;
    expect(enabled.tools.banSpammer).toBe(true);
    expect(enabled.systemFiles.map(file => file.content)).toEqual(['Shared identity', 'Group-only moderation policy']);
    expect(disabled.tools.banSpammer).toBe(false);
    expect(disabled.systemFiles.map(file => file.content)).toEqual(['Shared identity']);
  });

  it('allows a chat to explicitly disable an inherited capability', () => {
    const config = fixture(
      { '-100123': { tools: { banSpammer: false } } },
      { tools: { banSpammer: true } },
    );
    expect(config.chats.get('-100123')!.tools.banSpammer).toBe(false);
    expect(config.chats.get('-100456')!.tools.banSpammer).toBe(true);
  });

  it('rejects non-boolean capability settings', () => {
    expect(() => fixture({ '-100123': { tools: { banSpammer: 'true' } } })).toThrow();
  });
});
