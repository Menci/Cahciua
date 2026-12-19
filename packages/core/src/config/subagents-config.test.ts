import { SUBAGENT_INTERNAL_TOOL_NAMES } from '@cahciua/contracts';
import { describe, expect, it } from 'vitest';

import { parseConfig } from './config';

const baseRaw = () => ({
  models: {
    primary: { apiBaseUrl: 'https://llm.example/v1', apiKey: 'k1', model: 'gpt-5', apiFormat: 'responses' },
    fast: { apiBaseUrl: 'https://llm.example/v1', apiKey: 'k2', model: 'gpt-5-mini', apiFormat: 'openai-chat' },
    probe: { apiBaseUrl: 'https://llm.example/v1', apiKey: 'k3', model: 'claude-haiku', apiFormat: 'anthropic-messages' },
  },
  acp: {
    agy: {
      provider: 'agy',
      model: 'claude-sonnet-4-6',
      thoughtLevel: 'high',
    },
  },
  telegram: {
    botToken: '123:abc',
    apiId: 1,
    apiHash: 'hash',
  },
  runtime: {
    writeFile: ['cat'],
    readFile: ['cat'],
  },
  chats: {
    '-1001': {},
  },
});

describe('subagents config parsing, profile inheritance, and validation', () => {
  it('disables subagents when omitted and inherits primary backend and default toolset when enabled with minimal config', () => {
    const omitted = parseConfig(baseRaw()).chats.get('-1001')!;
    expect(omitted.subagents).toBeUndefined();

    const minimal = parseConfig({
      ...baseRaw(),
      chats: { '-1001': { subagents: {} } },
    }).chats.get('-1001')!;
    expect(minimal.subagents).toMatchObject({
      backend: { kind: 'llm', key: 'primary', endpoint: { model: 'gpt-5' } },
      tools: [...SUBAGENT_INTERNAL_TOOL_NAMES],
    });
  });

  it('resolves mixed LLM/ACP backends, maxDepth, and tool allowlists across profiles with whole-backend replacement', () => {
    const config = parseConfig({
      ...baseRaw(),
      chats: {
        profiles: {
          base: {
            probe: { model: 'probe' },
            subagents: {
              backend: { acp: 'agy' },
              maxConcurrent: 3,
              maxDepth: 2,
              idleTtlMs: 3_600_000,
              tools: ['web_search', 'web_fetch', 'web_search'],
            },
          },
        },
        entries: {
          '-1001': {
            use: ['base'],
          },
          '-1002': {
            use: ['base'],
            subagents: {
              backend: { model: 'fast' },
              maxDepth: 4,
              tools: ['bash', 'query_chat_db'],
            },
          },
          '-1003': {
            use: ['base'],
            subagents: null,
          },
        },
      },
    });

    const chat1 = config.chats.get('-1001')!;
    expect(chat1.subagents!.backend).toMatchObject({ kind: 'acp', key: 'agy', endpoint: { name: 'agy', model: 'claude-sonnet-4-6' } });
    expect(chat1.subagents!.maxConcurrent).toBe(3);
    expect(chat1.subagents!.maxDepth).toBe(2);
    expect(chat1.subagents!.idleTtlMs).toBe(3_600_000);
    expect(chat1.subagents!.tools).toEqual(['web_search', 'web_fetch']);

    const chat2 = config.chats.get('-1002')!;
    expect(chat2.subagents!.backend).toMatchObject({ kind: 'llm', key: 'fast', endpoint: { model: 'gpt-5-mini' } });
    expect(chat2.subagents!.maxConcurrent).toBe(3);
    expect(chat2.subagents!.maxDepth).toBe(4);
    expect(chat2.subagents!.idleTtlMs).toBe(3_600_000);
    expect(chat2.subagents!.tools).toEqual(['bash', 'query_chat_db']);

    expect(config.chats.get('-1003')!.subagents).toBeUndefined();
  });

  it('rejects disallowed tools, unknown subagents keys, and non-positive limits', () => {
    expect(() => parseConfig({
      ...baseRaw(),
      chats: { '-1001': { subagents: { tools: ['send_message'] } } },
    })).toThrow();

    expect(() => parseConfig({
      ...baseRaw(),
      chats: { '-1001': { subagents: { maxConcurrent: 0 } } },
    })).toThrow();

    expect(() => parseConfig({
      ...baseRaw(),
      chats: { '-1001': { subagents: { maxSteps: 8 } } },
    })).toThrow();
  });

  it('requires imageToText when subagents.backend sets images.maxCount', () => {
    const raw = baseRaw();
    const withCappedSubagent = {
      ...raw,
      models: {
        ...raw.models,
        fast: { ...raw.models.fast, images: { maxCount: 2 } },
      },
      chats: {
        '-1001': {
          subagents: { backend: { model: 'fast' } },
        },
      },
    };
    expect(() => parseConfig(withCappedSubagent)).toThrow(/imageToText must be configured/);

    const valid = parseConfig({
      ...withCappedSubagent,
      chats: {
        '-1001': {
          imageToText: { model: 'primary' },
          subagents: { backend: { model: 'fast' } },
        },
      },
    });
    expect(valid.chats.get('-1001')?.subagents?.backend).toMatchObject({
      kind: 'llm',
      key: 'fast',
      endpoint: { images: { maxCount: 2 } },
    });
  });
});
