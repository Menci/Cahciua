import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml, stringify } from 'yaml';

import { loadConfig, parseConfig } from './config';

const directory = mkdtempSync(join(tmpdir(), 'core-config-'));
const configPath = join(directory, 'config.yaml');

afterEach(() => {
  vi.unstubAllEnvs();
});

afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});

const baseConfig = () => ({
  models: {
    primary: { apiBaseUrl: 'https://llm.example/v1', apiKey: 'k1', model: 'gpt-5', apiFormat: 'responses' },
    vision: { apiBaseUrl: 'https://llm.example/v1', apiKey: 'k2', model: 'gpt-5-vision', apiFormat: 'openai-chat' },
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

describe('config schema, profile expansion, and single-pass resolution', () => {
  it('loads YAML from CONFIG_PATH and parses config.example.yaml cleanly', () => {
    vi.stubEnv('CONFIG_PATH', configPath);
    writeFileSync(configPath, stringify(baseConfig()));
    const loaded = loadConfig();

    expect(loaded.telegram.contactsPath).toBeUndefined();
    expect([...loaded.chats.keys()]).toEqual(['-1001']);
    const chat = loaded.chats.get('-1001')!;
    expect(chat.primary).toMatchObject({ kind: 'llm', key: 'primary', endpoint: { model: 'gpt-5', apiFormat: 'responses' } });
    expect(chat.probe.model.model).toBe('gpt-5');
    expect(chat.compaction).toEqual({
      maxContextTokens: 120_000,
      keepMinMessages: 15,
      keepMaxMessages: 45,
      keepMaxTokens: 24_000,
    });
    expect(chat.imageToText).toBeUndefined();
    expect(chat.maxAnimationFrames).toBe(5);
    expect(chat.tools).toEqual({
      banSpammer: false,
      bash: { defaultWaitMs: 10000 },
    });

    const examplePath = resolve(__dirname, '../../../../config.example.yaml');
    const dummyIdentityPath = join(directory, 'IDENTITY.md');
    writeFileSync(dummyIdentityPath, 'Test identity');
    const rawExample = parseYaml(
      readFileSync(examplePath, 'utf-8').replace('prompts/IDENTITY.md', dummyIdentityPath),
    );
    const example = parseConfig(rawExample, {
      OPENAI_API_KEY: 'sk-openai',
      ANTHROPIC_API_KEY: 'sk-anthropic',
      TELEGRAM_BOT_TOKEN: '123:bot',
      TELEGRAM_API_ID: '42',
      TELEGRAM_API_HASH: 'hash',
    });
    expect(example.models.get('primary')?.apiFormat).toBe('responses');
    expect(example.models.get('probe')?.apiFormat).toBe('anthropic-messages');
    expect(example.chats.get('-1000000000000')?.operatorUserIds.size).toBe(0);

    const withOperators = parseConfig({
      ...baseConfig(),
      chats: {
        profiles: {
          default: {
            operatorUserIds: [751414718, '10001'],
          },
        },
        entries: {
          '-1001': { use: ['default'] },
          '-1002': { use: ['default'], operatorUserIds: ['20002'] },
        },
      },
    });
    expect([...withOperators.chats.get('-1001')!.operatorUserIds]).toEqual(['751414718', '10001']);
    expect([...withOperators.chats.get('-1002')!.operatorUserIds]).toEqual(['20002']);
    expect(example.telegram.apiId).toBe(42);
    expect(example.chats.has('-1000000000000')).toBe(true);
  });

  it('interpolates ${VAR} and ${VAR:-default} after profile expansion and loads adjacent .env', () => {
    const envDir = mkdtempSync(join(tmpdir(), 'core-config-env-'));
    try {
      const envConfigPath = join(envDir, 'config.yaml');
      writeFileSync(join(envDir, '.env'), [
        'TEST_CAHCIUA_KEY=from-dotenv',
        'TEST_CAHCIUA_OVERRIDE=from-dotenv',
        'TEST_CAHCIUA_TG_ID=98765',
      ].join('\n'));
      writeFileSync(envConfigPath, stringify({
        models: {
          profiles: {
            used: { apiBaseUrl: 'https://llm.example/v1', apiKey: '${TEST_CAHCIUA_KEY}', apiFormat: 'responses' },
            unused: { apiBaseUrl: 'https://unused.example/v1', apiKey: '${NEVER_SET_SECRET}', apiFormat: 'openai-chat' },
          },
          entries: {
            primary: { use: ['used'], model: 'gpt-5' },
          },
        },
        web: {
          jina: { apiKey: '${UNSET_JINA_KEY:-fallback-jina}' },
        },
        telegram: {
          botToken: '${TEST_CAHCIUA_OVERRIDE}',
          apiId: '${TEST_CAHCIUA_TG_ID}',
          apiHash: 'hash',
        },
        runtime: { writeFile: ['cat'], readFile: ['cat'] },
        chats: { '-1001': { tools: { web: { fetch: 'jina' } } } },
      }));

      vi.stubEnv('CONFIG_PATH', envConfigPath);
      vi.stubEnv('TEST_CAHCIUA_OVERRIDE', 'from-shell');
      const loaded = loadConfig();

      expect(loaded.models.get('primary')?.apiKey).toBe('from-dotenv');
      expect(loaded.telegram.botToken).toBe('from-shell');
      expect(loaded.telegram.apiId).toBe(98765);
      expect(loaded.chats.get('-1001')?.tools.webFetch).toEqual({
        provider: 'jina',
        apiKey: 'fallback-jina',
      });

      expect(() => parseConfig({
        ...baseConfig(),
        telegram: { ...baseConfig().telegram, botToken: '${MISSING_BOT_TOKEN}' },
      }, {})).toThrow('Missing environment variable "MISSING_BOT_TOKEN"');
    } finally {
      delete process.env.TEST_CAHCIUA_KEY;
      delete process.env.TEST_CAHCIUA_TG_ID;
      rmSync(envDir, { recursive: true, force: true });
    }
  });

  it('expands profiles/entries/use across models and chats, with null disabling inherited media/web sections', () => {
    const config = parseConfig({
      models: {
        profiles: {
          openai: {
            apiBaseUrl: 'https://llm.example/v1',
            apiKey: 'k-openai',
            apiFormat: 'responses',
            timeoutSec: 90,
            enablePromptCacheKey: false,
            stateful: true,
          },
          reasoning: { reasoning: { effort: 'high', summary: 'auto' } },
        },
        entries: {
          primary: { use: ['openai', 'reasoning'], model: 'gpt-5' },
          vision: { use: ['openai'], model: 'gpt-5-vision', timeoutSec: 45 },
        },
      },
      web: {
        tavily: { apiKey: 'tavily-key' },
        jina: { apiKey: 'jina-key' },
      },
      telegram: baseConfig().telegram,
      runtime: baseConfig().runtime,
      chats: {
        profiles: {
          base: {
            sendTypingAction: false,
            debounce: { initialDelayMs: 2500, typingExtendMs: 9000, maxDelayMs: 45000 },
            compaction: { maxContextTokens: 120000, keepMinMessages: 20, keepMaxMessages: 50, keepMaxTokens: 30000 },
            imageToText: { model: 'vision', maxConcurrency: 6 },
            maxAnimationFrames: 8,
            tools: {
              bash: { defaultWaitMs: 25000 },
              web: { search: 'tavily', fetch: 'jina' },
            },
          },
          moderated: {
            tools: { banSpammer: true },
          },
        },
        entries: {
          '-1001': {
            use: ['base', 'moderated'],
            debounce: { initialDelayMs: 500 },
            compaction: { keepMaxTokens: 12000 },
            imageToText: null,
            maxAnimationFrames: 3,
            tools: {
              web: { search: null },
            },
          },
        },
      },
    });

    expect(config.models.get('primary')).toMatchObject({
      apiBaseUrl: 'https://llm.example/v1',
      apiKey: 'k-openai',
      model: 'gpt-5',
      timeoutSec: 90,
      enablePromptCacheKey: false,
      stateful: true,
      reasoning: { effort: 'high', summary: 'auto' },
    });
    expect(config.models.get('vision')?.timeoutSec).toBe(45);

    const chat = config.chats.get('-1001')!;
    expect(chat.sendTypingAction).toBe(false);
    expect(chat.debounce).toEqual({ initialDelayMs: 500, typingExtendMs: 9000, maxDelayMs: 45000 });
    expect(chat.compaction).toEqual({
      maxContextTokens: 120000,
      keepMinMessages: 20,
      keepMaxMessages: 50,
      keepMaxTokens: 12000,
    });
    expect(chat.imageToText).toBeUndefined();
    expect(chat.maxAnimationFrames).toBe(3);
    expect(chat.tools).toEqual({
      banSpammer: true,
      bash: { defaultWaitMs: 25000 },
      webFetch: { provider: 'jina', apiKey: 'jina-key' },
    });
  });

  it('rejects unknown keys in strict mode, invalid profile directives, and unresolved model/web references', () => {
    expect(() => parseConfig({
      ...baseConfig(),
      telegram: { ...baseConfig().telegram, userbotEnabled: true },
    })).toThrow();

    expect(() => parseConfig({
      ...baseConfig(),
      chats: {
        profiles: { base: { use: ['other'] } },
        entries: { '-1001': { use: ['base'] } },
      },
    })).toThrow(/cannot specify "use"/);

    expect(() => parseConfig({
      ...baseConfig(),
      chats: {
        profiles: {},
        entries: { '-1001': { use: ['missing'] } },
      },
    })).toThrow(/Unknown profile "missing"/);

    expect(() => parseConfig({
      ...baseConfig(),
      chats: { '-1001': { imageToText: { model: 'missing-vision' } } },
    })).toThrow(/Unknown model "missing-vision"/);

    expect(() => parseConfig({
      ...baseConfig(),
      chats: { '-1001': { tools: { web: { search: 'tavily' } } } },
    })).toThrow(/web\.tavily\.apiKey is required/);
  });

  it('requires imageToText whenever primary or probe sets images.maxCount, validates images encoding options, and rejects removed keys', () => {
    const withModels = (overrides: Record<string, unknown>, chatOverride: Record<string, unknown> = {}) => ({
      ...baseConfig(),
      models: {
        ...baseConfig().models,
        ...overrides,
      },
      chats: { '-1001': chatOverride },
    });

    expect(() => parseConfig(withModels(
      { primary: { ...baseConfig().models.primary, images: { maxCount: 0 } } },
      { probe: { model: 'vision' } },
    ))).toThrow();

    expect(() => parseConfig(withModels(
      { cappedProbe: { ...baseConfig().models.vision, images: { maxCount: 5 } } },
      { probe: { model: 'cappedProbe' } },
    ))).toThrow();

    // Removed flat maxImagesAllowed key is rejected in strict mode.
    expect(() => parseConfig(withModels(
      { primary: { ...baseConfig().models.primary, maxImagesAllowed: 10 } },
    ))).toThrow();

    expect(() => parseConfig(withModels(
      {},
      { compaction: { model: 'vision' } },
    ))).toThrow();

    const valid = parseConfig(withModels(
      {
        primary: { ...baseConfig().models.primary, images: { maxCount: 0 } },
        cappedProbe: { ...baseConfig().models.vision, images: { maxCount: 5, format: 'webp', quality: 80 } },
      },
      {
        probe: { model: 'cappedProbe' },
        imageToText: { model: 'vision', maxConcurrency: 2 },
      },
    ));
    expect(valid.chats.get('-1001')?.imageToText?.model.model).toBe('gpt-5-vision');
    expect(valid.models.get('cappedProbe')?.images).toEqual({ maxCount: 5, format: 'webp', quality: 80 });

    // Format-only images config without maxCount does not require imageToText.
    const formatOnly = parseConfig(withModels(
      { primary: { ...baseConfig().models.primary, images: { format: 'jpeg', quality: 85 } } },
    ));
    expect(formatOnly.models.get('primary')?.images).toEqual({ format: 'jpeg', quality: 85 });

    // Profile inheritance deep-merges images sub-fields cleanly.
    const mergedProfile = parseConfig({
      ...baseConfig(),
      models: {
        profiles: {
          base: {
            apiBaseUrl: 'https://llm.example/v1',
            apiKey: 'k1',
            apiFormat: 'responses',
            images: { format: 'jpeg', quality: 85 },
          },
        },
        entries: {
          primary: { use: ['base'], model: 'gpt-5', images: { maxCount: 20 } },
          vision: { use: ['base'], model: 'gpt-5-vision' },
        },
      },
      chats: { '-1001': { imageToText: { model: 'vision' } } },
    });
    expect(mergedProfile.models.get('primary')?.images).toEqual({ maxCount: 20, format: 'jpeg', quality: 85 });

    // Invalid images combinations: quality without format, quality with png, quality out of 1..100, text-only imageToText.
    expect(() => parseConfig(withModels(
      { primary: { ...baseConfig().models.primary, images: { quality: 85 } } },
    ))).toThrow(/images\.quality requires images\.format/);

    expect(() => parseConfig(withModels(
      { primary: { ...baseConfig().models.primary, images: { format: 'png', quality: 85 } } },
    ))).toThrow(/images\.quality cannot be used with images\.format="png"/);

    expect(() => parseConfig(withModels(
      { primary: { ...baseConfig().models.primary, images: { format: 'jpeg', quality: 0 } } },
    ))).toThrow();

    expect(() => parseConfig(withModels(
      { primary: { ...baseConfig().models.primary, images: { format: 'jpeg', quality: 101 } } },
    ))).toThrow();

    expect(() => parseConfig(withModels(
      { textOnly: { ...baseConfig().models.vision, images: { maxCount: 0 } } },
      { imageToText: { model: 'textOnly' } },
    ))).toThrow();
  });

  it('accepts optional telegram.contactsPath and rejects empty string', () => {
    const contactsFile = join(directory, 'configured-contacts.json');
    expect(parseConfig({
      ...baseConfig(),
      telegram: { ...baseConfig().telegram, contactsPath: contactsFile },
    }).telegram.contactsPath).toBe(contactsFile);
    expect(() => parseConfig({
      ...baseConfig(),
      telegram: { ...baseConfig().telegram, contactsPath: '' },
    })).toThrow();
  });

  it('enforces per-SDK endpoint fields and rejects cross-SDK options', () => {
    const withPrimary = (fields: Record<string, unknown>) => ({
      ...baseConfig(),
      models: {
        ...baseConfig().models,
        primary: {
          apiBaseUrl: 'https://llm.example/v1',
          apiKey: 'k1',
          model: 'test-model',
          ...fields,
        },
      },
    });

    expect(() => parseConfig(withPrimary({ apiFormat: 'responses', betas: ['beta-1'] }))).toThrow();
    expect(() => parseConfig(withPrimary({ apiFormat: 'openai-chat', stateful: true }))).toThrow();
    expect(() => parseConfig(withPrimary({ apiFormat: 'anthropic-messages', enablePromptCacheKey: false }))).toThrow();
    expect(() => parseConfig(withPrimary({ apiFormat: 'anthropic-messages', betas: [''] }))).toThrow();
    expect(() => parseConfig(withPrimary({ apiFormat: 'gemini-generate-content', effort: 'high' }))).toThrow();
    expect(() => parseConfig(withPrimary({
      apiFormat: 'gemini-generate-content',
      thinking: { thinkingLevel: 'high', thinkingBudget: 1024 },
    }))).toThrow();

    expect(parseConfig(withPrimary({
      apiFormat: 'anthropic-messages',
      betas: ['feature-a-2026-01-01'],
      thinking: { type: 'adaptive' },
      effort: 'high',
    })).models.get('primary')).toMatchObject({
      apiFormat: 'anthropic-messages',
      betas: ['feature-a-2026-01-01'],
      thinking: { type: 'adaptive' },
      effort: 'high',
    });

    expect(parseConfig(withPrimary({
      apiFormat: 'gemini-generate-content',
      apiVersion: 'v1beta',
      maxOutputTokens: 8192,
      thinking: { includeThoughts: true, thinkingLevel: 'high' },
    })).models.get('primary')).toMatchObject({
      apiFormat: 'gemini-generate-content',
      apiVersion: 'v1beta',
      maxOutputTokens: 8192,
      thinking: { includeThoughts: true, thinkingLevel: 'high' },
    });
  });

  it('defaults linkPreview enabled per chat, allows null to disable, and validates rewriteRules regexes', () => {
    const enabled = parseConfig(baseConfig()).chats.get('-1001')?.linkPreview;
    expect(enabled).toBeDefined();

    const disabled = parseConfig({
      ...baseConfig(),
      chats: { '-1001': { linkPreview: null } },
    }).chats.get('-1001')?.linkPreview;
    expect(disabled).toBeUndefined();

    expect(() => parseConfig({
      ...baseConfig(),
      chats: { '-1001': { linkPreview: { rewriteRules: [['[invalid', 'https://x']] } } },
    })).toThrow();
  });

  it('replaces models.*.thinking whole when an entry overrides a profile thinking variant', () => {
    const parsed = parseConfig({
      ...baseConfig(),
      models: {
        profiles: {
          claudeBase: {
            apiFormat: 'anthropic-messages',
            apiBaseUrl: 'https://llm.example/v1',
            apiKey: 'k1',
            thinking: { type: 'enabled', budgetTokens: 8_000 },
          },
        },
        entries: {
          primary: {
            use: ['claudeBase'],
            model: 'claude-4',
            thinking: { type: 'adaptive' },
          },
          vision: {
            apiFormat: 'openai-chat',
            apiBaseUrl: 'https://llm.example/v1',
            apiKey: 'k1',
            model: 'vision-1',
          },
        },
      },
    });
    expect(parsed.models.get('primary')).toMatchObject({
      apiFormat: 'anthropic-messages',
      thinking: { type: 'adaptive' },
    });
  });
});
