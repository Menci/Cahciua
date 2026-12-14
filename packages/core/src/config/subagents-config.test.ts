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
  it('disables subagents when omitted and inherits primary backend when enabled with minimal config', () => {
    const omitted = parseConfig(baseRaw()).chats.get('-1001')!;
    expect(omitted.subagents).toBeUndefined();

    const minimal = parseConfig({
      ...baseRaw(),
      chats: { '-1001': { subagents: {} } },
    }).chats.get('-1001')!;
    expect(minimal.subagents?.backend).toMatchObject({ kind: 'llm', modelKey: 'primary', model: { model: 'gpt-5' } });
  });

  it('resolves mixed LLM and ACP backends across default and presets, with profile inheritance and whole-backend replacement', () => {
    const config = parseConfig({
      ...baseRaw(),
      chats: {
        profiles: {
          base: {
            probe: { model: 'probe' },
            compaction: { model: 'fast' },
            subagents: {
              backend: { acp: 'agy' },
              maxConcurrent: 3,
              presets: {
                research: {
                  backend: { model: 'fast' },
                  tools: ['web_search', 'web_fetch', 'web_search'],
                  description: 'Web research helper',
                },
                coder: {
                  backend: { acp: 'agy' },
                  tools: ['bash', 'manage_task'],
                },
              },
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
              presets: {
                coder: {
                  backend: { model: 'primary' },
                },
                research: null,
              },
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
    expect(chat1.subagents!.backend).toMatchObject({ kind: 'acp', acp: { name: 'agy', model: 'claude-sonnet-4-6' } });
    expect(chat1.subagents!.maxConcurrent).toBe(3);
    expect(chat1.subagents!.presets.get('research')).toEqual({
      name: 'research',
      backend: expect.objectContaining({
        kind: 'llm',
        modelKey: 'fast',
        model: expect.objectContaining({ model: 'gpt-5-mini' }),
      }),
      tools: ['web_search', 'web_fetch'],
      description: 'Web research helper',
    });
    expect(chat1.subagents!.presets.get('coder')).toMatchObject({
      name: 'coder',
      backend: { kind: 'acp', acp: { name: 'agy' } },
      tools: ['bash', 'manage_task'],
    });

    const chat2 = config.chats.get('-1002')!;
    expect(chat2.subagents!.backend).toMatchObject({ kind: 'llm', modelKey: 'fast', model: { model: 'gpt-5-mini' } });
    expect(chat2.subagents!.presets.has('research')).toBe(false);
    expect(chat2.subagents!.presets.get('coder')).toMatchObject({
      name: 'coder',
      backend: { kind: 'llm', modelKey: 'primary', model: { model: 'gpt-5' } },
      tools: ['bash', 'manage_task'],
    });

    expect(config.chats.get('-1003')!.subagents).toBeUndefined();
  });

  it('merges presets named "backend" or "primary" recursively while replacing nested backend targets whole', () => {
    const config = parseConfig({
      ...baseRaw(),
      chats: {
        profiles: {
          base: {
            probe: { model: 'probe' },
            compaction: { model: 'fast' },
            subagents: {
              presets: {
                backend: {
                  backend: { acp: 'agy' },
                  tools: ['bash'],
                  description: 'Backend engineer',
                },
                primary: {
                  backend: { acp: 'agy' },
                  tools: ['web_search'],
                  description: 'Primary helper',
                },
              },
            },
          },
        },
        entries: {
          '-1001': {
            use: ['base'],
            subagents: {
              presets: {
                backend: {
                  backend: { model: 'fast' },
                },
                primary: {
                  tools: ['web_search', 'read_old_messages'],
                },
              },
            },
          },
        },
      },
    });

    const presets = config.chats.get('-1001')!.subagents!.presets;
    expect(presets.get('backend')).toEqual({
      name: 'backend',
      backend: expect.objectContaining({
        kind: 'llm',
        modelKey: 'fast',
        model: expect.objectContaining({ model: 'gpt-5-mini' }),
      }),
      tools: ['bash'],
      description: 'Backend engineer',
    });
    expect(presets.get('primary')).toEqual({
      name: 'primary',
      backend: expect.objectContaining({ kind: 'acp', acp: expect.objectContaining({ name: 'agy' }) }),
      tools: ['web_search', 'read_old_messages'],
      description: 'Primary helper',
    });
  });

  it('rejects disallowed tools, invalid preset names, non-positive concurrency limits, and removed maxSteps keys', () => {
    expect(() => parseConfig({
      ...baseRaw(),
      chats: {
        '-1001': {
          subagents: {
            presets: { helper: { tools: ['send_message'] } },
          },
        },
      },
    })).toThrow();

    expect(() => parseConfig({
      ...baseRaw(),
      chats: {
        '-1001': {
          subagents: {
            presets: { 'bad preset name': { description: 'spaces not allowed' } },
          },
        },
      },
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

  it('requires imageToText when subagent default or preset backends set maxImagesAllowed', () => {
    const raw = baseRaw();
    const withCappedSubagent = {
      ...raw,
      models: {
        ...raw.models,
        fast: { ...raw.models.fast, maxImagesAllowed: 2 },
      },
      chats: {
        '-1001': {
          subagents: {
            presets: { research: { backend: { model: 'fast' } } },
          },
        },
      },
    };
    expect(() => parseConfig(withCappedSubagent)).toThrow(/imageToText must be configured/);

    const valid = parseConfig({
      ...withCappedSubagent,
      chats: {
        '-1001': {
          imageToText: { model: 'primary' },
          subagents: {
            presets: { research: { backend: { model: 'fast' } } },
          },
        },
      },
    });
    expect(valid.chats.get('-1001')?.subagents?.presets.get('research')?.backend).toMatchObject({
      kind: 'llm',
      modelKey: 'fast',
      model: { maxImagesAllowed: 2 },
    });
  });
});
