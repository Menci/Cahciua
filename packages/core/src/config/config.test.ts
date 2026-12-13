import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Logger } from '@guiiai/logg';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { stringify } from 'yaml';

import { loadContacts } from '../contacts';
import { getChatIds, loadConfig, resolveChatConfig } from './config';

const directory = mkdtempSync(join(tmpdir(), 'core-config-'));
const configPath = join(directory, 'config.yaml');

afterEach(() => {
  vi.unstubAllEnvs();
});

afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});

const writeAndLoad = (raw: Record<string, unknown>) => {
  vi.stubEnv('CONFIG_PATH', configPath);
  writeFileSync(configPath, stringify(raw));
  return loadConfig();
};

const baseConfig = () => ({
  models: {
    primary: { apiBaseUrl: 'https://llm.example/v1', apiKey: 'k1', model: 'gpt-5' },
    vision: { apiBaseUrl: 'https://llm.example/v1', apiKey: 'k2', model: 'gpt-5-vision' },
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
    default: {
      tools: {},
    },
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

describe('config schema defaults and partial per-chat overrides', () => {
  it('populates defaults on chats.default while leaving per-chat overrides sparse', () => {
    const config = writeAndLoad(baseConfig());

    expect(config.contactsPath).toBeUndefined();
    expect(getChatIds(config)).toEqual(['-1001']);
    expect(config.chats['-1001']).toEqual({});

    const resolved = resolveChatConfig(config, '-1001');
    expect(resolved.sendTypingAction).toBe(true);
    expect(resolved.blockedUserIds).toEqual([]);
    expect(resolved.systemFiles).toEqual([]);
    expect(resolved.debounce).toEqual({
      initialDelayMs: 1000,
      typingExtendMs: 5000,
      maxDelayMs: 30000,
    });
    expect(resolved.compaction).toMatchObject({
      maxContextEstTokens: 200000,
      workingWindowEstTokens: 8000,
      model: { model: 'gpt-5' },
    });
    expect(resolved.imageToText).toEqual({
      enabled: false,
      model: undefined,
      maxConcurrency: 3,
    });
    expect(resolved.animationToText).toEqual({
      enabled: false,
      model: undefined,
      maxFrames: 5,
      maxConcurrency: 3,
    });
    expect(resolved.customEmojiToText).toEqual({
      enabled: false,
      model: undefined,
      maxFrames: 5,
      maxConcurrency: 3,
    });
    expect(resolved.tools).toEqual({
      banSpammer: false,
      bash: { defaultWaitMs: 10000 },
    });
  });

  it('merges nested per-chat overrides without injecting schema defaults over customized default values', () => {
    const config = writeAndLoad({
      ...baseConfig(),
      chats: {
        default: {
          sendTypingAction: false,
          debounce: { initialDelayMs: 2500, typingExtendMs: 9000, maxDelayMs: 45000 },
          compaction: { maxContextEstTokens: 120000, workingWindowEstTokens: 12000 },
          imageToText: { enabled: false, model: 'vision', maxConcurrency: 6 },
          animationToText: { enabled: false, model: 'vision', maxFrames: 8, maxConcurrency: 4 },
          customEmojiToText: { enabled: false, model: 'vision', maxFrames: 7, maxConcurrency: 2 },
          tools: {
            banSpammer: true,
            bash: { defaultWaitMs: 25000 },
            web: {
              providers: {
                tavily: { apiKey: 'default-tavily' },
                jina: { apiKey: 'default-jina' },
              },
              search: 'tavily',
              fetch: 'jina',
            },
          },
        },
        '-1001': {
          debounce: { initialDelayMs: 500 },
          compaction: { workingWindowEstTokens: 4000 },
          imageToText: { enabled: true },
          animationToText: { enabled: true },
          customEmojiToText: { maxFrames: 3 },
          tools: {
            web: {
              providers: {
                tavily: { apiKey: 'chat-tavily' },
              },
            },
          },
        },
      },
    });

    expect(config.chats['-1001']).toEqual({
      debounce: { initialDelayMs: 500 },
      compaction: { workingWindowEstTokens: 4000 },
      imageToText: { enabled: true },
      animationToText: { enabled: true },
      customEmojiToText: { maxFrames: 3 },
      tools: {
        web: {
          providers: {
            tavily: { apiKey: 'chat-tavily' },
          },
        },
      },
    });

    const resolved = resolveChatConfig(config, '-1001');
    expect(resolved.sendTypingAction).toBe(false);
    expect(resolved.debounce).toEqual({ initialDelayMs: 500, typingExtendMs: 9000, maxDelayMs: 45000 });
    expect(resolved.compaction).toMatchObject({ maxContextEstTokens: 120000, workingWindowEstTokens: 4000 });
    expect(resolved.imageToText).toEqual({ enabled: true, model: 'vision', maxConcurrency: 6 });
    expect(resolved.animationToText).toEqual({ enabled: true, model: 'vision', maxFrames: 8, maxConcurrency: 4 });
    expect(resolved.customEmojiToText).toEqual({ enabled: false, model: 'vision', maxFrames: 3, maxConcurrency: 2 });
    expect(resolved.tools).toEqual({
      banSpammer: true,
      bash: { defaultWaitMs: 25000 },
      webSearch: { provider: 'tavily', apiKey: 'chat-tavily' },
      webFetch: { provider: 'jina', jina: { apiKey: 'default-jina' } },
    });
  });

  it('requires tools on chats.default and rejects empty model names in both default and override', () => {
    expect(() => writeAndLoad({
      ...baseConfig(),
      chats: { default: {}, '-1001': {} },
    })).toThrow();

    expect(() => writeAndLoad({
      ...baseConfig(),
      chats: { default: { probe: { model: '' }, tools: {} }, '-1001': {} },
    })).toThrow();

    expect(() => writeAndLoad({
      ...baseConfig(),
      chats: { default: { tools: {} }, '-1001': { compaction: { model: '' } } },
    })).toThrow();
  });

  it('accepts optional contactsPath in root config and rejects empty string', () => {
    const contactsFile = join(directory, 'configured-contacts.json');
    const config = writeAndLoad({ ...baseConfig(), contactsPath: contactsFile });
    expect(config.contactsPath).toBe(contactsFile);

    expect(() => writeAndLoad({ ...baseConfig(), contactsPath: '' })).toThrow();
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
      expect(() => writeAndLoad(withPrimary({ extraBody: { reasoning: invalidReasoning } })))
        .toThrow('extraBody.reasoning must be an object when reasoningEffort is set on apiFormat="responses"');
    }

    expect(writeAndLoad(withPrimary({ extraBody: { reasoning: { summary: 'auto' } } })).models.primary?.extraBody)
      .toEqual({ reasoning: { summary: 'auto' } });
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
