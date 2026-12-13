import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

import type { AcpEndpoint, AcpProviderKind } from '@cahciua/acp';
import type { LlmEndpoint } from '@cahciua/llm';
import { merge } from 'es-toolkit';
import * as v from 'valibot';
import { parse as parseYaml } from 'yaml';

import type { WebFetchConfig, WebSearchConfig } from '../tools/web';

export interface DebounceConfig {
  initialDelayMs: number;
  typingExtendMs: number;
  maxDelayMs: number;
}

export interface CompactionConfig {
  maxContextEstTokens: number;
  workingWindowEstTokens: number;
  model: LlmEndpoint;
}

export type { AcpEndpoint, AcpProviderKind };

const nonEmptyString = v.pipe(v.string(), v.minLength(1));

const llmEndpointEntries = {
  apiBaseUrl: v.string(),
  apiKey: v.string(),
  model: v.string(),
  apiFormat: v.optional(v.picklist(['openai-chat', 'responses', 'anthropic-messages'])),
  maxImagesAllowed: v.optional(v.number()),
  timeoutSec: v.optional(v.number()),
  extraBody: v.optional(v.record(v.string(), v.unknown())),
  anthropicBetas: v.optional(v.array(nonEmptyString)),
  forceToolChoiceSupport: v.optional(v.picklist(['none', 'anyToolOnly', 'full'])),
  reasoningEffort: v.optional(nonEmptyString),
};

const LlmEndpointSchema = v.pipe(
  v.object(llmEndpointEntries),
  v.check(
    endpoint => endpoint.anthropicBetas === undefined || endpoint.apiFormat === 'anthropic-messages',
    'anthropicBetas requires apiFormat="anthropic-messages"',
  ),
  v.check(
    endpoint => endpoint.apiFormat !== 'responses'
      || endpoint.reasoningEffort === undefined
      || endpoint.extraBody?.reasoning === undefined
      || (typeof endpoint.extraBody.reasoning === 'object'
        && endpoint.extraBody.reasoning !== null
        && !Array.isArray(endpoint.extraBody.reasoning)),
    'extraBody.reasoning must be an object when reasoningEffort is set on apiFormat="responses"',
  ),
);

const AcpEndpointSchema = v.object({
  provider: v.picklist(['agy']),
  model: v.optional(nonEmptyString),
  thoughtLevel: v.optional(nonEmptyString),
  command: v.optional(nonEmptyString, 'agy'),
  args: v.optional(v.array(v.string()), []),
  workspaceDir: v.optional(nonEmptyString, './data/acp-workspace'),
  turnTimeoutSec: v.optional(v.pipe(v.number(), v.minValue(1)), 300),
  processPerSession: v.optional(v.boolean(), false),
});

export type PrimaryBackendConfig =
  | { kind: 'llm'; model: LlmEndpoint }
  | { kind: 'acp'; acp: AcpEndpoint };

const PrimaryTargetSchema = v.pipe(
  v.object({
    model: v.optional(nonEmptyString),
    acp: v.optional(nonEmptyString),
  }),
  v.check(
    primary => !(primary.model !== undefined && primary.acp !== undefined),
    'primary cannot specify both "model" and "acp"',
  ),
);

// --- Runtime config schema (top-level, global) ---

const DEFAULT_FILE_SIZE_LIMIT = 20 * 1024 * 1024; // 20 MB

const RuntimeSchema = v.object({
  shell: v.optional(v.pipe(v.array(v.string()), v.minLength(1)), ['/bin/bash', '-c']),
  writeFile: v.pipe(v.array(v.string()), v.minLength(1)),
  readFile: v.pipe(v.array(v.string()), v.minLength(1)),
  writeFileSizeLimit: v.optional(v.number(), DEFAULT_FILE_SIZE_LIMIT),
  readFileSizeLimit: v.optional(v.number(), DEFAULT_FILE_SIZE_LIMIT),
});

// --- Chat-level config schemas ---

// Paired default/override builders keep ChatConfigSchema (with defaults) and
// ChatOverrideSchema (deep-partial, no defaults) defined from a single field list.
type AnySchema = v.BaseSchema<unknown, unknown, v.BaseIssue<unknown>>;

interface SchemaPair<
  TDefault extends AnySchema = AnySchema,
  TOverride extends AnySchema = AnySchema,
> {
  readonly default: TDefault;
  readonly override: TOverride;
}

type PairEntries = Record<string, SchemaPair>;

const withDefault = <
  const TSchema extends AnySchema,
  const TDefault extends v.Default<TSchema, undefined>,
>(
  schema: TSchema,
  defaultValue: TDefault,
) => ({
  default: v.optional(schema, defaultValue),
  override: v.optional(schema),
});

const optionalField = <const TSchema extends AnySchema>(schema: TSchema) => {
  const optional = v.optional(schema);
  return { default: optional, override: optional };
};

const section = <TEntries extends PairEntries>(entries: TEntries) => {
  const defaultEntries = Object.fromEntries(
    Object.entries(entries).map(([key, pair]) => [key, pair.default]),
  ) as { [K in keyof TEntries]: TEntries[K]['default'] };
  const overrideEntries = Object.fromEntries(
    Object.entries(entries).map(([key, pair]) => [key, pair.override]),
  ) as { [K in keyof TEntries]: TEntries[K]['override'] };
  return {
    default: v.object(defaultEntries),
    override: v.object(overrideEntries),
  };
};

const optionalSection = <TEntries extends PairEntries>(entries: TEntries) => {
  const pair = section(entries);
  return {
    default: v.optional(pair.default, () => ({}) as v.InferInput<typeof pair.default>),
    override: v.optional(pair.override),
  };
};

const requiredSection = <TEntries extends PairEntries>(entries: TEntries) => {
  const pair = section(entries);
  return {
    default: pair.default,
    override: v.optional(pair.override),
  };
};

const apiKeySection = () => optionalSection({
  apiKey: withDefault(v.string(), ''),
});

const frameMediaSection = () => optionalSection({
  enabled: withDefault(v.boolean(), false),
  model: optionalField(nonEmptyString),
  maxFrames: withDefault(v.number(), 5),
  maxConcurrency: withDefault(v.number(), 3),
});

const chatSection = section({
  primary: withDefault(PrimaryTargetSchema, () => ({})),
  systemFiles: withDefault(v.array(v.string()), () => []),
  sendTypingAction: withDefault(v.boolean(), true),
  blockedUserIds: withDefault(v.array(v.string()), () => []),
  debounce: optionalSection({
    initialDelayMs: withDefault(v.number(), 1000),
    typingExtendMs: withDefault(v.number(), 5000),
    maxDelayMs: withDefault(v.number(), 30000),
  }),
  compaction: optionalSection({
    maxContextEstTokens: withDefault(v.number(), 200000),
    workingWindowEstTokens: withDefault(v.number(), 8000),
    model: optionalField(nonEmptyString),
  }),
  probe: optionalSection({
    model: optionalField(nonEmptyString),
  }),
  imageToText: optionalSection({
    enabled: withDefault(v.boolean(), false),
    model: optionalField(nonEmptyString),
    maxConcurrency: withDefault(v.number(), 3),
  }),
  animationToText: frameMediaSection(),
  customEmojiToText: frameMediaSection(),
  tools: requiredSection({
    banSpammer: withDefault(v.boolean(), false),
    bash: optionalSection({
      defaultWaitMs: withDefault(v.pipe(v.number(), v.minValue(0)), 10000),
    }),
    web: optionalSection({
      providers: optionalSection({
        tavily: apiKeySection(),
        microsoftGrounding: apiKeySection(),
        jina: apiKeySection(),
        exa: apiKeySection(),
      }),
      search: optionalField(v.picklist(['tavily', 'microsoft-grounding', 'jina', 'exa'])),
      fetch: optionalField(v.picklist(['jina'])),
    }),
  }),
});

const ChatConfigSchema = chatSection.default;
const ChatOverrideSchema = v.optional(chatSection.override, () => ({}));

const BackgroundTasksSchema = v.optional(v.object({
  outputDir: v.optional(v.string(), './data/task-outputs'),
  retentionCount: v.optional(v.number(), 20),
}), {});

const ConfigSchema = v.object({
  models: v.record(v.string(), LlmEndpointSchema),
  acp: v.optional(v.record(v.string(), AcpEndpointSchema), {}),
  telegram: v.object({
    botToken: v.string(),
    apiId: v.number(),
    apiHash: v.string(),
    /** Override the persisted userbot session string (defaults to data/session). */
    userbotSessionPath: v.optional(v.string()),
    /** Override the bot's local session storage (defaults to data/bot-session). */
    botSessionPath: v.optional(v.string()),
  }),
  database: v.optional(v.object({
    path: v.optional(v.string(), './data/cahciua.db'),
  }), {}),
  /** Override the contacts export JSON path (defaults to CONTACTS_PATH or contacts.json). */
  contactsPath: v.optional(nonEmptyString),
  runtime: RuntimeSchema,
  backgroundTasks: BackgroundTasksSchema,
  chats: v.objectWithRest({ default: ChatConfigSchema }, ChatOverrideSchema),
});

export type Config = v.InferOutput<typeof ConfigSchema>;
export type ChatConfig = v.InferOutput<typeof ChatConfigSchema>;

export type RuntimeConfig = Config['runtime'];
export type BackgroundTasksConfig = Config['backgroundTasks'];

export interface ResolvedChatConfig {
  primary: PrimaryBackendConfig;
  systemFiles: { filename: string; content: string }[];
  sendTypingAction: boolean;
  blockedUserIds: string[];
  debounce: DebounceConfig;
  compaction: CompactionConfig;
  probe: { model: LlmEndpoint };
  imageToText: { enabled: boolean; model?: string; maxConcurrency: number };
  animationToText: { enabled: boolean; model?: string; maxFrames: number; maxConcurrency: number };
  customEmojiToText: { enabled: boolean; model?: string; maxFrames: number; maxConcurrency: number };
  tools: {
    banSpammer: boolean;
    bash: { defaultWaitMs: number };
    webSearch?: WebSearchConfig;
    webFetch?: WebFetchConfig;
  };
}

export const loadConfig = (): Config => {
  const configPath = process.env.CONFIG_PATH ?? 'config.yaml';
  const raw = readFileSync(configPath, 'utf-8');
  const parsed = parseYaml(raw);
  return v.parse(ConfigSchema, parsed);
};

export const resolveModel = (config: Config, name: string): LlmEndpoint => {
  const entry = config.models[name];
  if (!entry) throw new Error(`Unknown model "${name}" — not found in models registry`);
  return { ...entry, apiFormat: entry.apiFormat ?? 'openai-chat' };
};

const resolveAcp = (config: Config, name: string): AcpEndpoint => {
  const entry = config.acp[name];
  if (!entry) throw new Error(`Unknown ACP backend "${name}" — not found in acp registry`);
  return { name, ...entry };
};

const resolvePrimary = (config: Config, defaultPrimary: ChatConfig['primary'], overridePrimary?: ChatConfig['primary']): PrimaryBackendConfig => {
  // Per-chat primary selection replaces the default target cleanly so switching
  // between `model` and `acp` never leaves both keys populated after merge.
  const effective = overridePrimary && (overridePrimary.model !== undefined || overridePrimary.acp !== undefined)
    ? overridePrimary
    : defaultPrimary;
  if (effective.acp !== undefined) return { kind: 'acp', acp: resolveAcp(config, effective.acp) };
  return { kind: 'llm', model: resolveModel(config, effective.model ?? 'primary') };
};

/** Return whitelisted chat IDs (all keys in chats except "default"). */
export const getChatIds = (config: Config): string[] =>
  Object.keys(config.chats).filter(k => k !== 'default');

/** Deep-merge default chat config with per-chat overrides and resolve model names. */
export const resolveChatConfig = (config: Config, chatId: string): ResolvedChatConfig => {
  const override = config.chats[chatId];
  if (!override) throw new Error(`Unknown chat "${chatId}" — not found in chats registry`);
  const { primary: overridePrimary, ...restOverride } = override;
  const merged: ChatConfig = merge(structuredClone(config.chats.default), restOverride);

  const primary = resolvePrimary(config, config.chats.default.primary, overridePrimary);
  let probeModel: LlmEndpoint;
  if (merged.probe.model) {
    probeModel = resolveModel(config, merged.probe.model);
  } else if (primary.kind === 'llm') {
    probeModel = primary.model;
  } else {
    throw new Error(`Chat ${chatId}: probe.model is required when primary uses ACP`);
  }

  let compactionModel: LlmEndpoint;
  if (merged.compaction.model) {
    compactionModel = resolveModel(config, merged.compaction.model);
  } else if (primary.kind === 'llm') {
    compactionModel = primary.model;
  } else {
    throw new Error(`Chat ${chatId}: compaction.model is required when primary uses ACP`);
  }
  const web = merged.tools.web;
  const providers = web.providers;

  let webSearch: WebSearchConfig | undefined;
  if (web.search) {
    const apiKey = web.search === 'tavily' ? providers.tavily.apiKey
      : web.search === 'microsoft-grounding' ? providers.microsoftGrounding.apiKey
        : web.search === 'jina' ? providers.jina.apiKey
          : providers.exa.apiKey;
    const providerKey = web.search === 'microsoft-grounding' ? 'microsoftGrounding' : web.search;
    if (!apiKey)
      throw new Error(`Chat ${chatId}: tools.web.providers.${providerKey}.apiKey is required for web.search="${web.search}".`);
    webSearch = { provider: web.search, apiKey };
  }

  let webFetch: WebFetchConfig | undefined;
  if (web.fetch === 'jina') {
    // Jina fetch's apiKey is optional (anonymous tier works); empty string passes through.
    webFetch = { provider: 'jina', jina: { apiKey: providers.jina.apiKey } };
  }

  return {
    primary,
    systemFiles: merged.systemFiles.map(path => ({
      filename: basename(path),
      content: readFileSync(path, 'utf-8').trim(),
    })),
    debounce: merged.debounce,
    sendTypingAction: merged.sendTypingAction,
    blockedUserIds: merged.blockedUserIds,
    compaction: {
      ...merged.compaction,
      model: compactionModel,
    },
    probe: { model: probeModel },
    imageToText: {
      enabled: merged.imageToText.enabled,
      model: merged.imageToText.model,
      maxConcurrency: merged.imageToText.maxConcurrency,
    },
    animationToText: {
      enabled: merged.animationToText.enabled,
      model: merged.animationToText.model,
      maxFrames: merged.animationToText.maxFrames,
      maxConcurrency: merged.animationToText.maxConcurrency,
    },
    customEmojiToText: {
      enabled: merged.customEmojiToText.enabled,
      model: merged.customEmojiToText.model,
      maxFrames: merged.customEmojiToText.maxFrames,
      maxConcurrency: merged.customEmojiToText.maxConcurrency,
    },
    tools: {
      banSpammer: merged.tools.banSpammer,
      bash: { defaultWaitMs: merged.tools.bash.defaultWaitMs },
      ...(webSearch ? { webSearch } : {}),
      ...(webFetch ? { webFetch } : {}),
    },
  };
};
