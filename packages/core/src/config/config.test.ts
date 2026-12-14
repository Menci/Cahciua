import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import type { Logger } from '@guiiai/logg';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml, stringify } from 'yaml';

import { loadContacts } from '../contacts';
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

const createMockLogger = () => {
  const logger = {
    withFields: vi.fn(),
    warn: vi.fn(),
    log: vi.fn(),
  };
  logger.withFields.mockReturnValue(logger);
  return logger;
};

describe('config schema, profile expansion, and single-pass resolution', () => {
  it('loads YAML from CONFIG_PATH and parses config.example.yaml cleanly', () => {
    vi.stubEnv('CONFIG_PATH', configPath);
    writeFileSync(configPath, stringify(baseConfig()));
    const loaded = loadConfig();

    expect(loaded.contactsPath).toBeUndefined();
    expect([...loaded.chats.keys()]).toEqual(['-1001']);
    const chat = loaded.chats.get('-1001')!;
    expect(chat.primary).toMatchObject({ kind: 'llm', model: { model: 'gpt-5', apiFormat: 'responses' } });
    expect(chat.probe.model.model).toBe('gpt-5');
    expect(chat.compaction).toEqual({
      maxContextEstTokens: 200000,
      workingWindowEstTokens: 8000,
    });
    expect(chat.imageToText).toBeUndefined();
    expect(chat.animationToText).toBeUndefined();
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
        jina: { apiKey: 'fallback-jina' },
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
            disablePromptCacheKey: true,
          },
          reasoning: { reasoningEffort: 'high', extraBody: { reasoning: { summary: 'auto' } } },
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
            compaction: { maxContextEstTokens: 120000, workingWindowEstTokens: 12000 },
            imageToText: { model: 'vision', maxConcurrency: 6 },
            animationToText: { model: 'vision', maxFrames: 8, maxConcurrency: 4 },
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
            compaction: { workingWindowEstTokens: 4000 },
            imageToText: null,
            animationToText: { maxFrames: 3 },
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
      disablePromptCacheKey: true,
      reasoningEffort: 'high',
      extraBody: { reasoning: { summary: 'auto' } },
    });
    expect(config.models.get('vision')?.timeoutSec).toBe(45);

    const chat = config.chats.get('-1001')!;
    expect(chat.sendTypingAction).toBe(false);
    expect(chat.debounce).toEqual({ initialDelayMs: 500, typingExtendMs: 9000, maxDelayMs: 45000 });
    expect(chat.compaction).toMatchObject({ maxContextEstTokens: 120000, workingWindowEstTokens: 4000 });
    expect(chat.imageToText).toBeUndefined();
    expect(chat.animationToText).toMatchObject({ model: { model: 'gpt-5-vision' }, maxFrames: 3, maxConcurrency: 4 });
    expect(chat.tools).toEqual({
      banSpammer: true,
      bash: { defaultWaitMs: 25000 },
      webFetch: { provider: 'jina', jina: { apiKey: 'jina-key' } },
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

  it('requires imageToText whenever primary or probe sets maxImagesAllowed, rejects maxImagesAllowed=0 on imageToText.model, and rejects removed compaction.model', () => {
    const withModels = (overrides: Record<string, unknown>, chatOverride: Record<string, unknown> = {}) => ({
      ...baseConfig(),
      models: {
        ...baseConfig().models,
        ...overrides,
      },
      chats: { '-1001': chatOverride },
    });

    expect(() => parseConfig(withModels(
      { primary: { ...baseConfig().models.primary, maxImagesAllowed: 0 } },
      { probe: { model: 'vision' } },
    ))).toThrow();

    expect(() => parseConfig(withModels(
      { cappedProbe: { ...baseConfig().models.vision, maxImagesAllowed: 5 } },
      { probe: { model: 'cappedProbe' } },
    ))).toThrow();

    expect(() => parseConfig(withModels(
      {},
      { compaction: { model: 'vision' } },
    ))).toThrow();

    const valid = parseConfig(withModels(
      {
        primary: { ...baseConfig().models.primary, maxImagesAllowed: 0 },
        cappedProbe: { ...baseConfig().models.vision, maxImagesAllowed: 5 },
      },
      {
        probe: { model: 'cappedProbe' },
        imageToText: { model: 'vision', maxConcurrency: 2 },
      },
    ));
    expect(valid.chats.get('-1001')?.imageToText?.model.model).toBe('gpt-5-vision');

    expect(() => parseConfig(withModels(
      { textOnly: { ...baseConfig().models.vision, maxImagesAllowed: 0 } },
      { imageToText: { model: 'textOnly' } },
    ))).toThrow();
  });

  it('rejects animationToText.model when maxImagesAllowed is below animationToText.maxFrames', () => {
    const withAnimModel = (maxImagesAllowed: number, maxFrames?: number) => ({
      ...baseConfig(),
      models: {
        ...baseConfig().models,
        animModel: { ...baseConfig().models.vision, maxImagesAllowed },
      },
      chats: {
        '-1001': {
          animationToText: {
            model: 'animModel',
            ...(maxFrames !== undefined ? { maxFrames } : {}),
          },
        },
      },
    });

    expect(() => parseConfig(withAnimModel(3))).toThrow();

    const valid = parseConfig(withAnimModel(3, 3));
    expect(valid.chats.get('-1001')?.animationToText).toMatchObject({
      model: { model: 'gpt-5-vision', maxImagesAllowed: 3 },
      maxFrames: 3,
    });
  });

  it('accepts optional contactsPath in root config and rejects empty string', () => {
    const contactsFile = join(directory, 'configured-contacts.json');
    expect(parseConfig({ ...baseConfig(), contactsPath: contactsFile }).contactsPath).toBe(contactsFile);
    expect(() => parseConfig({ ...baseConfig(), contactsPath: '' })).toThrow();
  });

  it('rejects non-object extraBody.reasoning when reasoningEffort is set on apiFormat="responses"', () => {
    const withPrimary = (extra: Record<string, unknown>) => ({
      ...baseConfig(),
      models: {
        ...baseConfig().models,
        primary: {
          apiBaseUrl: 'https://llm.example/v1',
          apiKey: 'k1',
          model: 'gpt-5',
          apiFormat: 'responses',
          reasoningEffort: 'high',
          ...extra,
        },
      },
    });

    for (const invalidReasoning of ['high', null, ['high'], 42]) {
      expect(() => parseConfig(withPrimary({ extraBody: { reasoning: invalidReasoning } })))
        .toThrow('extraBody.reasoning must be an object when reasoningEffort is set on apiFormat="responses"');
    }

    expect(parseConfig(withPrimary({ extraBody: { reasoning: { summary: 'auto' } } })).models.get('primary')?.extraBody)
      .toEqual({ reasoning: { summary: 'auto' } });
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
});

describe('loadContacts', () => {
  it('loads valid contacts from explicit path over CONTACTS_PATH, skipping deleted and nameless users', () => {
    const envPath = join(directory, 'env-contacts.json');
    const explicitPath = join(directory, 'explicit-contacts.json');
    writeFileSync(envPath, JSON.stringify({ users: [{ id: '999', firstName: 'EnvOnly' }] }));
    writeFileSync(explicitPath, JSON.stringify({
      className: 'contacts.Contacts',
      users: [
        { id: '1', firstName: 'Alice', lastName: 'Smith', accessHash: '12345' },
        { id: '2', firstName: 'Bob' },
        { id: '3', firstName: 'Deleted', deleted: true },
        { id: '4', firstName: '', lastName: '' },
      ],
    }));
    vi.stubEnv('CONTACTS_PATH', envPath);

    const logger = createMockLogger();
    const contacts = loadContacts(logger as unknown as Logger, explicitPath);
    expect([...contacts.entries()]).toEqual([
      ['1', 'Alice Smith'],
      ['2', 'Bob'],
    ]);

    const fromEnv = loadContacts(logger as unknown as Logger);
    expect([...fromEnv.entries()]).toEqual([['999', 'EnvOnly']]);
  });

  it('returns an empty map when users is omitted or the file does not exist', () => {
    const emptyUsersPath = join(directory, 'empty-users.json');
    writeFileSync(emptyUsersPath, JSON.stringify({}));
    const logger = createMockLogger();

    expect(loadContacts(logger as unknown as Logger, emptyUsersPath).size).toBe(0);

    const missingPath = join(directory, 'does-not-exist.json');
    expect(loadContacts(logger as unknown as Logger, missingPath).size).toBe(0);
    expect(logger.warn).toHaveBeenCalledWith('Contacts file not found, skipping');
  });

  it('throws on malformed JSON, invalid schema, and non-ENOENT read errors', () => {
    const logger = createMockLogger();

    const badJsonPath = join(directory, 'bad.json');
    writeFileSync(badJsonPath, '{not valid json');
    expect(() => loadContacts(logger as unknown as Logger, badJsonPath)).toThrow(SyntaxError);

    const badSchemaPath = join(directory, 'bad-schema.json');
    writeFileSync(badSchemaPath, JSON.stringify({ users: [{ id: 123, firstName: 'NumericId' }] }));
    expect(() => loadContacts(logger as unknown as Logger, badSchemaPath)).toThrow();

    const wrongUsersTypePath = join(directory, 'wrong-users-type.json');
    writeFileSync(wrongUsersTypePath, JSON.stringify({ users: 'not-an-array' }));
    expect(() => loadContacts(logger as unknown as Logger, wrongUsersTypePath)).toThrow();

    // Passing a directory triggers EISDIR rather than ENOENT and must propagate.
    expect(() => loadContacts(logger as unknown as Logger, directory)).toThrow();
  });
});
