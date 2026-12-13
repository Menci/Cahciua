import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, describe, expect, it, vi } from 'vitest';
import { stringify } from 'yaml';

const directory = mkdtempSync(join(tmpdir(), 'acp-config-'));
const configPath = join(directory, 'config.yaml');
vi.stubEnv('CONFIG_PATH', configPath);
const { loadConfig, resolveChatConfig } = await import('./config');

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

const writeAndLoad = (raw: Record<string, unknown>) => {
  writeFileSync(configPath, stringify(raw));
  return loadConfig();
};

const baseRaw = {
  telegram: {
    botToken: '123:abc',
    apiId: 1,
    apiHash: 'hash',
  },
  models: {
    main: { apiBaseUrl: 'https://llm.example/v1', apiKey: 'k1', model: 'gpt-5' },
    probe: { apiBaseUrl: 'https://llm.example/v1', apiKey: 'k2', model: 'gpt-5-mini' },
    compact: { apiBaseUrl: 'https://llm.example/v1', apiKey: 'k3', model: 'gpt-5-nano' },
  },
  acp: {
    agy: {
      provider: 'agy',
      model: 'claude-sonnet-4-6',
      thoughtLevel: 'high',
    },
  },
  runtime: {
    writeFile: ['cat'],
    readFile: ['cat'],
  },
  chats: {
    default: {
      primary: { model: 'main' },
      probe: { model: 'probe' },
      compaction: { model: 'compact' },
      tools: {},
    },
    '-1001': {},
    '-1002': {
      primary: { acp: 'agy' },
    },
  },
};

describe('ACP primary config parsing and resolution', () => {
  it('resolves model primary and ACP primary independently across chats', () => {
    const config = writeAndLoad(baseRaw);

    const llmChat = resolveChatConfig(config, '-1001');
    expect(llmChat.primary).toMatchObject({
      kind: 'llm',
      model: { model: 'gpt-5' },
    });
    expect(llmChat.compaction.model.model).toBe('gpt-5-nano');

    const acpChat = resolveChatConfig(config, '-1002');
    expect(acpChat.primary).toEqual({
      kind: 'acp',
      acp: {
        name: 'agy',
        provider: 'agy',
        model: 'claude-sonnet-4-6',
        thoughtLevel: 'high',
        command: 'agy',
        args: [],
        workspaceDir: './data/acp-workspace',
        turnTimeoutSec: 300,
        processPerSession: false,
      },
    });
    expect(acpChat.probe.model.model).toBe('gpt-5-mini');
    expect(acpChat.compaction.model.model).toBe('gpt-5-nano');
  });

  it('allows overriding default ACP primary back to an LLM model on a specific chat', () => {
    const config = writeAndLoad({
      ...baseRaw,
      chats: {
        default: {
          primary: { acp: 'agy' },
          probe: { model: 'probe' },
          compaction: { model: 'compact' },
          tools: {},
        },
        '-1001': {},
        '-1002': { primary: { model: 'main' } },
      },
    });

    expect(resolveChatConfig(config, '-1001').primary.kind).toBe('acp');
    expect(resolveChatConfig(config, '-1002').primary).toMatchObject({
      kind: 'llm',
      model: { model: 'gpt-5' },
    });
  });

  it('rejects specifying both primary.model and primary.acp', () => {
    expect(() => writeAndLoad({
      ...baseRaw,
      chats: {
        ...baseRaw.chats,
        '-1001': { primary: { model: 'main', acp: 'agy' } },
      },
    })).toThrow(/primary cannot specify both/);
  });

  it('requires probe.model and compaction.model when primary uses ACP', () => {
    const missingProbe = writeAndLoad({
      ...baseRaw,
      chats: {
        default: {
          primary: { acp: 'agy' },
          compaction: { model: 'compact' },
          tools: {},
        },
        '-1001': {},
      },
    });
    expect(() => resolveChatConfig(missingProbe, '-1001')).toThrow(/probe\.model is required/);

    const missingCompaction = writeAndLoad({
      ...baseRaw,
      chats: {
        default: {
          primary: { acp: 'agy' },
          probe: { model: 'probe' },
          tools: {},
        },
        '-1001': {},
      },
    });
    expect(() => resolveChatConfig(missingCompaction, '-1001')).toThrow(/compaction\.model is required/);
  });

  it('throws when referencing an undefined ACP endpoint', () => {
    const config = writeAndLoad({
      ...baseRaw,
      chats: {
        ...baseRaw.chats,
        '-1001': { primary: { acp: 'missing' } },
      },
    });
    expect(() => resolveChatConfig(config, '-1001')).toThrow(/Unknown ACP backend "missing"/);
  });
});
