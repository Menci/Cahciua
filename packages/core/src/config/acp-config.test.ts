import { describe, expect, it } from 'vitest';

import { parseConfig } from './config';

const baseRaw = {
  telegram: {
    botToken: '123:abc',
    apiId: 1,
    apiHash: 'hash',
  },
  models: {
    main: { apiBaseUrl: 'https://llm.example/v1', apiKey: 'k1', model: 'gpt-5', apiFormat: 'openai-chat' },
    probe: { apiBaseUrl: 'https://llm.example/v1', apiKey: 'k2', model: 'gpt-5-mini', apiFormat: 'openai-chat' },
    compact: { apiBaseUrl: 'https://llm.example/v1', apiKey: 'k3', model: 'gpt-5-nano', apiFormat: 'openai-chat' },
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
    profiles: {
      default: {
        primary: { model: 'main' },
        probe: { model: 'probe' },
        compaction: { model: 'compact' },
      },
    },
    entries: {
      '-1001': { use: ['default'] },
      '-1002': { use: ['default'], primary: { acp: 'agy' } },
    },
  },
};

describe('ACP primary config parsing and resolution', () => {
  it('resolves model primary and ACP primary independently across chats', () => {
    const config = parseConfig(baseRaw);

    const llmChat = config.chats.get('-1001')!;
    expect(llmChat.primary).toMatchObject({
      kind: 'llm',
      model: { model: 'gpt-5' },
    });
    expect(llmChat.compaction.model.model).toBe('gpt-5-nano');

    const acpChat = config.chats.get('-1002')!;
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

  it('replaces inherited ACP primary whole when a chat overrides back to an LLM model', () => {
    const config = parseConfig({
      ...baseRaw,
      chats: {
        profiles: {
          default: {
            primary: { acp: 'agy' },
            probe: { model: 'probe' },
            compaction: { model: 'compact' },
          },
        },
        entries: {
          '-1001': { use: ['default'] },
          '-1002': { use: ['default'], primary: { model: 'main' } },
        },
      },
    });

    expect(config.chats.get('-1001')!.primary.kind).toBe('acp');
    expect(config.chats.get('-1002')!.primary).toMatchObject({
      kind: 'llm',
      model: { model: 'gpt-5' },
    });
  });

  it('rejects specifying both primary.model and primary.acp', () => {
    expect(() => parseConfig({
      ...baseRaw,
      chats: {
        '-1001': { primary: { model: 'main', acp: 'agy' } },
      },
    })).toThrow();
  });

  it('requires probe.model and compaction.model when primary uses ACP', () => {
    expect(() => parseConfig({
      ...baseRaw,
      chats: {
        '-1001': { primary: { acp: 'agy' }, compaction: { model: 'compact' } },
      },
    })).toThrow(/probe\.model is required/);

    expect(() => parseConfig({
      ...baseRaw,
      chats: {
        '-1001': { primary: { acp: 'agy' }, probe: { model: 'probe' } },
      },
    })).toThrow(/compaction\.model is required/);
  });

  it('throws when referencing an undefined ACP endpoint', () => {
    expect(() => parseConfig({
      ...baseRaw,
      chats: {
        '-1001': {
          primary: { acp: 'missing' },
          probe: { model: 'probe' },
          compaction: { model: 'compact' },
        },
      },
    })).toThrow(/Unknown ACP backend "missing"/);
  });

  it('supports maxImagesAllowed on ACP endpoints and requires imageToText when set', () => {
    const rawWithCap = {
      ...baseRaw,
      acp: {
        agy: {
          ...baseRaw.acp.agy,
          maxImagesAllowed: 8,
        },
      },
    };

    expect(() => parseConfig(rawWithCap)).toThrow();

    const valid = parseConfig({
      ...rawWithCap,
      chats: {
        '-1002': {
          primary: { acp: 'agy' },
          probe: { model: 'probe' },
          compaction: { model: 'compact' },
          imageToText: { model: 'main' },
        },
      },
    });
    expect(valid.chats.get('-1002')?.primary).toMatchObject({
      kind: 'acp',
      acp: { maxImagesAllowed: 8 },
    });
  });
});
