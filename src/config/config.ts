import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

import { merge } from 'es-toolkit';
import * as v from 'valibot';
import { parse as parseYaml } from 'yaml';

import type { CompactionConfig, DebounceConfig } from '../driver/types';
import type { WebFetchConfig } from '../driver/web-fetch/types';
import type { WebSearchConfig } from '../driver/web-search/types';
import type { LlmEndpoint } from '../llm/types';

const llmEndpointEntries = {
  apiBaseUrl: v.string(),
  apiKey: v.string(),
  model: v.string(),
  apiFormat: v.optional(v.picklist(['openai-chat', 'responses', 'anthropic-messages'])),
  maxImagesAllowed: v.optional(v.number()),
  timeoutSec: v.optional(v.number()),
  extraBody: v.optional(v.record(v.string(), v.unknown())),
  anthropicBetas: v.optional(v.array(v.pipe(v.string(), v.minLength(1)))),
  forceToolChoiceSupport: v.optional(v.picklist(['none', 'reasoningDisabledOnly', 'anyToolOnly', 'full'])),
  reasoningEffort: v.optional(v.pipe(v.string(), v.minLength(1))),
};

const LlmEndpointSchema = v.pipe(
  v.object(llmEndpointEntries),
  v.check(endpoint => endpoint.anthropicBetas === undefined || endpoint.apiFormat === 'anthropic-messages',
    'anthropicBetas requires apiFormat="anthropic-messages"'),
);

export type AcpProviderKind = 'agy';

const AcpEndpointSchema = v.object({
  provider: v.picklist(['agy']),
  model: v.optional(v.pipe(v.string(), v.minLength(1))),
  thoughtLevel: v.optional(v.pipe(v.string(), v.minLength(1))),
  command: v.optional(v.pipe(v.string(), v.minLength(1)), 'agy'),
  args: v.optional(v.array(v.string()), []),
  workspaceDir: v.optional(v.pipe(v.string(), v.minLength(1)), './data/acp-workspace'),
  turnTimeoutSec: v.optional(v.pipe(v.number(), v.minValue(1)), 300),
  processPerSession: v.optional(v.boolean(), false),
});

export interface AcpEndpoint {
  name: string;
  provider: AcpProviderKind;
  model?: string;
  thoughtLevel?: string;
  command: string;
  args: string[];
  workspaceDir: string;
  turnTimeoutSec: number;
  processPerSession: boolean;
}

export type PrimaryBackendConfig =
  | { kind: 'llm'; model: LlmEndpoint }
  | { kind: 'acp'; acp: AcpEndpoint };

const PrimaryTargetSchema = v.pipe(
  v.object({
    model: v.optional(v.pipe(v.string(), v.minLength(1))),
    acp: v.optional(v.pipe(v.string(), v.minLength(1))),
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

const ChatConfigSchema = v.object({
  primary: v.optional(PrimaryTargetSchema, {}),
  systemFiles: v.optional(v.array(v.string()), []),
  sendTypingAction: v.optional(v.boolean(), true),
  blockedUserIds: v.optional(v.array(v.string()), []),
  debounce: v.optional(v.object({
    initialDelayMs: v.optional(v.number(), 1000),
    typingExtendMs: v.optional(v.number(), 5000),
    maxDelayMs: v.optional(v.number(), 30000),
  }), {}),
  compaction: v.optional(v.object({
    maxContextEstTokens: v.optional(v.number(), 200000),
    workingWindowEstTokens: v.optional(v.number(), 8000),
    model: v.optional(v.string()),
  }), {}),
  probe: v.optional(v.object({
    model: v.optional(v.string()),
  }), {}),
  imageToText: v.optional(v.object({
    enabled: v.optional(v.boolean(), false),
    model: v.optional(v.pipe(v.string(), v.minLength(1))),
    maxConcurrency: v.optional(v.number(), 3),
  }), {}),
  animationToText: v.optional(v.object({
    enabled: v.optional(v.boolean(), false),
    model: v.optional(v.pipe(v.string(), v.minLength(1))),
    maxFrames: v.optional(v.number(), 5),
    maxConcurrency: v.optional(v.number(), 3),
  }), {}),
  customEmojiToText: v.optional(v.object({
    enabled: v.optional(v.boolean(), false),
    model: v.optional(v.pipe(v.string(), v.minLength(1))),
    maxFrames: v.optional(v.number(), 5),
    maxConcurrency: v.optional(v.number(), 3),
  }), {}),
  tools: v.object({
    banSpammer: v.optional(v.boolean(), false),
    bash: v.optional(v.object({
      backgroundThresholdSec: v.optional(v.number(), 10),
    }), {}),
    web: v.optional(v.object({
      providers: v.optional(v.object({
        tavily: v.optional(v.object({ apiKey: v.optional(v.string(), '') }), {}),
        microsoftGrounding: v.optional(v.object({ apiKey: v.optional(v.string(), '') }), {}),
        jina: v.optional(v.object({ apiKey: v.optional(v.string(), '') }), {}),
        exa: v.optional(v.object({ apiKey: v.optional(v.string(), '') }), {}),
      }), {}),
      search: v.optional(v.picklist(['tavily', 'microsoft-grounding', 'jina', 'exa'])),
      fetch: v.optional(v.picklist(['jina'])),
    }), {}),
  }),
});

// Per-chat overrides: all fields optional, no defaults
const ChatOverrideSchema = v.optional(v.partial(v.object({
  primary: PrimaryTargetSchema,
  systemFiles: v.array(v.string()),
  sendTypingAction: v.boolean(),
  blockedUserIds: v.array(v.string()),
  debounce: v.partial(v.object({
    initialDelayMs: v.number(),
    typingExtendMs: v.number(),
    maxDelayMs: v.number(),
  })),
  compaction: v.partial(v.object({
    maxContextEstTokens: v.number(),
    workingWindowEstTokens: v.number(),
    model: v.pipe(v.string(), v.minLength(1)),
  })),
  probe: v.partial(v.object({
    model: v.pipe(v.string(), v.minLength(1)),
  })),
  imageToText: v.partial(v.object({
    enabled: v.boolean(),
    model: v.pipe(v.string(), v.minLength(1)),
    maxConcurrency: v.number(),
  })),
  animationToText: v.partial(v.object({
    enabled: v.boolean(),
    model: v.pipe(v.string(), v.minLength(1)),
    maxFrames: v.number(),
    maxConcurrency: v.number(),
  })),
  customEmojiToText: v.partial(v.object({
    enabled: v.boolean(),
    model: v.pipe(v.string(), v.minLength(1)),
    maxFrames: v.number(),
    maxConcurrency: v.number(),
  })),
  tools: v.partial(v.object({
    banSpammer: v.boolean(),
    bash: v.partial(v.object({
      backgroundThresholdSec: v.number(),
    })),
    web: v.partial(v.object({
      providers: v.partial(v.object({
        tavily: v.partial(v.object({ apiKey: v.string() })),
        microsoftGrounding: v.partial(v.object({ apiKey: v.string() })),
        jina: v.partial(v.object({ apiKey: v.string() })),
        exa: v.partial(v.object({ apiKey: v.string() })),
      })),
      search: v.picklist(['tavily', 'microsoft-grounding', 'jina', 'exa']),
      fetch: v.picklist(['jina']),
    })),
  })),
})), {});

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
    /** Whether to enable userbot. Requires running `pnpm login` once to save a session. */
    userbotEnabled: v.optional(v.boolean(), false),
    /** Override the persisted userbot session string (defaults to data/session). */
    userbotSessionPath: v.optional(v.string()),
    /** Override the bot's local session storage (defaults to data/bot-session). */
    botSessionPath: v.optional(v.string()),
  }),
  database: v.optional(v.object({
    path: v.optional(v.string(), './data/cahciua.db'),
  }), {}),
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
    bash: { backgroundThresholdSec: number };
    webSearch?: WebSearchConfig;
    webFetch?: WebFetchConfig;
  };
}

const CONFIG_PATH = process.env.CONFIG_PATH ?? 'config.yaml';

export const loadConfig = (): Config => {
  const raw = readFileSync(CONFIG_PATH, 'utf-8');
  const parsed = parseYaml(raw);
  return v.parse(ConfigSchema, parsed);
};

export const resolveModel = (config: Config, name: string): LlmEndpoint => {
  const entry = config.models[name];
  if (!entry) throw new Error(`Unknown model "${name}" — not found in models registry`);
  return { ...entry, apiFormat: entry.apiFormat ?? 'openai-chat' };
};

export const resolveAcp = (config: Config, name: string): AcpEndpoint => {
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
      bash: { backgroundThresholdSec: merged.tools.bash.backgroundThresholdSec },
      ...(webSearch ? { webSearch } : {}),
      ...(webFetch ? { webFetch } : {}),
    },
  };
};
