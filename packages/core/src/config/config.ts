import { readFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { loadEnvFile } from 'node:process';

import type { AcpEndpoint } from '@cahciua/acp';
import { DEFAULT_MEMORY_LIMITS, SUBAGENT_INTERNAL_TOOL_NAMES } from '@cahciua/contracts';
import type {
  ChatToolsConfig,
  MemoryLimits,
  ModelImageFormat,
  RuntimeConfig,
  SubagentInternalToolName,
  WebFetchConfig,
  WebSearchConfig,
} from '@cahciua/contracts';
import { DEFAULT_LINK_PREVIEW_CONFIG } from '@cahciua/link-preview';
import type { LinkPreviewConfig } from '@cahciua/link-preview';
import { isDecisionEndpoint, isImageGenEndpoint, isImageGenOnlyEndpoint } from '@cahciua/llm';
import type { ImageGenEndpoint, LlmEndpoint, ModelEndpoint, ObserverEndpoint } from '@cahciua/llm';
import * as v from 'valibot';
import { parse as parseYaml } from 'yaml';

const DEFAULT_STICKER_PACK_WINDOW_LIMIT = 8;
const DEFAULT_STICKER_PACK_SYNC_INTERVAL_MS = 30 * 60 * 1_000;
const DEFAULT_STICKER_PACK_MAX_ANIM_FRAMES = 5;
const DEFAULT_SEND_GUARD_MAX_REJECTIONS = 1;

export interface SendGuardConfig {
  readonly model: ObserverEndpoint;
  readonly maxRejectionsPerTurn: number;
}

export interface ResolvedImageGenModel {
  readonly key: string;
  readonly endpoint: ImageGenEndpoint;
}

export interface StickerPackServiceConfig {
  readonly summaryModel?: LlmEndpoint;
  readonly windowLimit: number;
  readonly syncIntervalMs: number;
  readonly maxAnimationFrames: number;
}

export interface DebounceConfig {
  initialDelayMs: number;
  typingExtendMs: number;
  maxDelayMs: number;
}

export interface CompactionConfig {
  /** Context token threshold (warm-anchored on provider `usage.inputTokens` or locally estimated) that triggers compaction. */
  maxContextTokens: number;
  /** Minimum recent chat messages kept verbatim across primary compaction. */
  keepMinMessages: number;
  /** Maximum recent chat messages inspected when locating a natural silence-gap boundary. */
  keepMaxMessages: number;
  /** Hard estimated token ceiling for the kept verbatim tail. */
  keepMaxTokens: number;
}

export interface ImageMediaConfig {
  model: LlmEndpoint;
  maxConcurrency: number;
}

export type AgentBackendConfig =
  | { readonly kind: 'llm'; readonly key: string; readonly endpoint: LlmEndpoint }
  | { readonly kind: 'acp'; readonly key: string; readonly endpoint: AcpEndpoint };

export interface ResolvedSubagentPresetConfig {
  name: string;
  backend: AgentBackendConfig;
  tools?: SubagentInternalToolName[];
  description?: string;
}

export interface ResolvedSubagentsConfig {
  backend: AgentBackendConfig;
  maxConcurrent: number;
  presets: ReadonlyMap<string, ResolvedSubagentPresetConfig>;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

type ReplaceWholePath = readonly string[];

const matchesReplaceWholePath = (
  path: readonly string[],
  patterns: readonly ReplaceWholePath[],
): boolean =>
  patterns.some(pattern => pattern.length === path.length
    && pattern.every((segment, index) => segment === '*' || segment === path[index]));

const deepMerge = (
  base: Record<string, unknown>,
  override: Record<string, unknown>,
  replaceWholePaths: readonly ReplaceWholePath[],
  path: readonly string[] = [],
): Record<string, unknown> => {
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    const prev = merged[key];
    const nextPath = [...path, key];
    merged[key] = !matchesReplaceWholePath(nextPath, replaceWholePaths) && isPlainObject(prev) && isPlainObject(value)
      ? deepMerge(prev, value, replaceWholePaths, nextPath)
      : value;
  }
  return merged;
};

/**
 * Expands `{ profiles, entries }` sections into plain named maps by merging each
 * entry's `use` profiles in order followed by the entry's own fields. Plain
 * objects merge recursively (except `replaceWholePaths`); arrays, primitives,
 * and `null` replace whole. Sections without `profiles`/`entries` pass through
 * as flat maps.
 */
const expandProfiles = (
  section: unknown,
  sectionName: string,
  replaceWholePaths: readonly ReplaceWholePath[] = [],
): unknown => {
  if (!isPlainObject(section)) return section;
  if (!('profiles' in section) && !('entries' in section)) return section;

  const unknownKeys = Object.keys(section).filter(k => k !== 'profiles' && k !== 'entries');
  if (unknownKeys.length > 0)
    throw new Error(`${sectionName}: unexpected keys alongside profiles/entries: ${unknownKeys.join(', ')}`);

  const rawProfiles = section.profiles ?? {};
  if (!isPlainObject(rawProfiles))
    throw new Error(`${sectionName}.profiles must be an object`);
  for (const [profileName, profile] of Object.entries(rawProfiles)) {
    if (!isPlainObject(profile))
      throw new Error(`${sectionName}.profiles.${profileName} must be an object`);
    if ('use' in profile)
      throw new Error(`${sectionName}.profiles.${profileName} cannot specify "use"`);
  }

  const rawEntries = section.entries;
  if (!isPlainObject(rawEntries))
    throw new Error(`${sectionName}.entries must be an object`);

  const expanded: Record<string, unknown> = {};
  for (const [entryName, rawEntry] of Object.entries(rawEntries)) {
    if (!isPlainObject(rawEntry))
      throw new Error(`${sectionName}.entries.${entryName} must be an object`);
    const { use, ...ownFields } = rawEntry;
    let merged: Record<string, unknown> = {};
    if (use !== undefined) {
      if (!Array.isArray(use) || !use.every((name): name is string => typeof name === 'string'))
        throw new Error(`${sectionName}.entries.${entryName}.use must be an array of profile names`);
      for (const profileName of use) {
        const profile = rawProfiles[profileName];
        if (!isPlainObject(profile))
          throw new Error(`Unknown profile "${profileName}" used by "${sectionName}.entries.${entryName}"`);
        merged = deepMerge(merged, profile, replaceWholePaths);
      }
    }
    expanded[entryName] = deepMerge(merged, ownFields, replaceWholePaths);
  }
  return expanded;
};

const ENV_VAR_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

const substituteEnv = (
  value: unknown,
  env: Record<string, string | undefined>,
): unknown => {
  if (typeof value === 'string') {
    return value.replace(ENV_VAR_PATTERN, (_match, name: string, fallback: string | undefined) => {
      const resolved = env[name];
      if (fallback !== undefined)
        return resolved !== undefined && resolved !== '' ? resolved : fallback;
      if (resolved === undefined)
        throw new Error(`Missing environment variable "${name}" referenced in config`);
      return resolved;
    });
  }
  if (Array.isArray(value))
    return value.map(item => substituteEnv(item, env));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value))
      out[key] = substituteEnv(item, env);
    return out;
  }
  return value;
};

const loadOptionalEnvFile = (envPath: string): void => {
  try {
    loadEnvFile(envPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
};

const nonEmptyString = v.pipe(v.string(), v.minLength(1));
const positiveInt = v.pipe(v.number(), v.integer(), v.minValue(1));
const nonNegativeInt = v.pipe(v.number(), v.integer(), v.minValue(0));
const userIdString = v.union([
  v.pipe(nonNegativeInt, v.transform(String)),
  nonEmptyString,
]);
const integerOrNumericString = v.union([
  nonNegativeInt,
  v.pipe(v.string(), v.regex(/^\d+$/), v.transform(Number)),
]);

const imageQuality = v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(100));

const makeModelImagesSchema = <const F extends readonly ModelImageFormat[]>(allowedFormats: F) => {
  const lossyList = allowedFormats.filter(f => f !== 'png').map(f => `"${f}"`).join(' or ');
  return v.pipe(
    v.strictObject({
      maxCount: v.optional(nonNegativeInt),
      format: v.optional(v.picklist(allowedFormats)),
      quality: v.optional(imageQuality),
    }),
    v.check(
      img => !(img.quality !== undefined && img.format === undefined),
      `images.quality requires images.format (${lossyList})`,
    ),
    v.check(
      img => !(img.format === 'png' && img.quality !== undefined),
      'images.quality cannot be used with images.format="png"',
    ),
  );
};

const LlmImagesSchema = makeModelImagesSchema(['webp', 'jpeg', 'png']);
const NonWebpImagesSchema = makeModelImagesSchema(['jpeg', 'png']);

const commonLlmEntries = {
  apiBaseUrl: nonEmptyString,
  apiKey: v.string(),
  model: nonEmptyString,
  description: v.optional(nonEmptyString),
  timeoutSec: v.optional(v.pipe(v.number(), v.minValue(1))),
};

const AnthropicThinkingSchema = v.variant('type', [
  v.strictObject({ type: v.literal('adaptive') }),
  v.strictObject({ type: v.literal('enabled'), budgetTokens: positiveInt }),
  v.strictObject({ type: v.literal('disabled') }),
]);

const GeminiThinkingSchema = v.pipe(
  v.strictObject({
    includeThoughts: v.optional(v.boolean()),
    thinkingLevel: v.optional(v.picklist(['minimal', 'low', 'medium', 'high', 'xhigh'])),
    thinkingBudget: v.optional(v.pipe(v.number(), v.integer(), v.minValue(-1))),
  }),
  v.check(
    t => !(t.thinkingLevel !== undefined && t.thinkingBudget !== undefined),
    'thinking.thinkingLevel and thinking.thinkingBudget cannot be set together',
  ),
);

const OpenAiResponsesReasoningSchema = v.strictObject({
  effort: v.optional(nonEmptyString),
  summary: v.optional(v.picklist(['auto', 'concise', 'detailed'])),
});

const ModelEndpointSchema = v.variant('apiFormat', [
  v.strictObject({
    ...commonLlmEntries,
    apiFormat: v.literal('responses'),
    images: v.optional(LlmImagesSchema),
    stateful: v.optional(v.boolean()),
    reasoning: v.optional(OpenAiResponsesReasoningSchema),
    enablePromptCacheKey: v.optional(v.boolean()),
  }),
  v.strictObject({
    ...commonLlmEntries,
    apiFormat: v.literal('anthropic-messages'),
    images: v.optional(LlmImagesSchema),
    maxTokens: v.optional(positiveInt),
    betas: v.optional(v.array(nonEmptyString)),
    thinking: v.optional(AnthropicThinkingSchema),
    effort: v.optional(nonEmptyString),
  }),
  v.strictObject({
    ...commonLlmEntries,
    apiFormat: v.literal('gemini-generate-content'),
    apiVersion: v.optional(nonEmptyString),
    images: v.optional(LlmImagesSchema),
    maxOutputTokens: v.optional(positiveInt),
    thinking: v.optional(GeminiThinkingSchema),
  }),
  v.strictObject({
    ...commonLlmEntries,
    apiFormat: v.literal('openai-chat'),
    images: v.optional(LlmImagesSchema),
    reasoningEffort: v.optional(nonEmptyString),
    enablePromptCacheKey: v.optional(v.boolean()),
  }),
  v.strictObject({
    ...commonLlmEntries,
    apiFormat: v.literal('decisions'),
    images: v.optional(NonWebpImagesSchema),
    enablePromptCacheKey: v.optional(v.boolean()),
  }),
  v.strictObject({
    ...commonLlmEntries,
    apiFormat: v.literal('systemone'),
    images: v.optional(NonWebpImagesSchema),
    enableLongContext: v.optional(v.boolean()),
  }),
  v.strictObject({
    ...commonLlmEntries,
    apiFormat: v.literal('openai-images'),
  }),
]);

const AcpEndpointSchema = v.strictObject({
  provider: v.picklist(['agy']),
  model: v.optional(nonEmptyString),
  thoughtLevel: v.optional(nonEmptyString),
  images: v.optional(NonWebpImagesSchema),
  command: v.optional(nonEmptyString, 'agy'),
  args: v.optional(v.array(v.string()), () => []),
  workspaceDir: v.optional(nonEmptyString, './data/acp-workspace'),
  turnTimeoutSec: v.optional(v.pipe(v.number(), v.minValue(1)), 300),
  processPerSession: v.optional(v.boolean(), false),
  env: v.optional(v.record(v.string(), v.string())),
});

const ApiKeyObjectSchema = v.strictObject({
  apiKey: v.optional(v.string(), ''),
});

const WebProvidersSchema = v.optional(v.strictObject({
  tavily: v.optional(ApiKeyObjectSchema),
  microsoftGrounding: v.optional(ApiKeyObjectSchema),
  jina: v.optional(ApiKeyObjectSchema),
  exa: v.optional(ApiKeyObjectSchema),
}), () => ({}));

const DEFAULT_FILE_SIZE_LIMIT = 20 * 1024 * 1024; // 20 MB

const RuntimeSchema = v.strictObject({
  shell: v.optional(v.pipe(v.array(v.string()), v.minLength(1)), () => ['/bin/bash', '-c']),
  writeFile: v.pipe(v.array(v.string()), v.minLength(1)),
  readFile: v.pipe(v.array(v.string()), v.minLength(1)),
  writeFileSizeLimit: v.optional(positiveInt, DEFAULT_FILE_SIZE_LIMIT),
  readFileSizeLimit: v.optional(positiveInt, DEFAULT_FILE_SIZE_LIMIT),
});

const AgentBackendTargetSchema = v.union([
  v.strictObject({ model: nonEmptyString }),
  v.strictObject({ acp: nonEmptyString }),
]);

const DebounceSchema = v.strictObject({
  initialDelayMs: v.optional(nonNegativeInt, 2500),
  typingExtendMs: v.optional(nonNegativeInt, 5000),
  maxDelayMs: v.optional(nonNegativeInt, 30000),
});

const CompactionSchema = v.pipe(
  v.strictObject({
    maxContextTokens: v.optional(positiveInt, 120_000),
    keepMinMessages: v.optional(positiveInt, 15),
    keepMaxMessages: v.optional(positiveInt, 45),
    keepMaxTokens: v.optional(positiveInt, 24_000),
  }),
  v.check(
    c => c.keepMinMessages <= c.keepMaxMessages,
    'compaction.keepMinMessages cannot exceed compaction.keepMaxMessages',
  ),
);

const ImageMediaSchema = v.nullish(v.strictObject({
  model: nonEmptyString,
  maxConcurrency: v.optional(positiveInt, 3),
}));

const RewriteRuleSchema = v.pipe(
  v.tuple([nonEmptyString, v.string()]),
  v.check(([pattern]) => {
    try {
      void new RegExp(pattern);
      return true;
    } catch {
      return false;
    }
  }, 'Invalid regex pattern in linkPreview.rewriteRules'),
);

const LinkPreviewSchema = v.optional(
  v.nullable(v.strictObject({
    maxUrlsPerMessage: v.optional(positiveInt, DEFAULT_LINK_PREVIEW_CONFIG.maxUrlsPerMessage),
    maxConcurrency: v.optional(positiveInt, DEFAULT_LINK_PREVIEW_CONFIG.maxConcurrency),
    nativeWaitMs: v.optional(nonNegativeInt, DEFAULT_LINK_PREVIEW_CONFIG.nativeWaitMs),
    fetchTimeoutMs: v.optional(positiveInt, DEFAULT_LINK_PREVIEW_CONFIG.fetchTimeoutMs),
    totalTimeoutMs: v.optional(positiveInt, DEFAULT_LINK_PREVIEW_CONFIG.totalTimeoutMs),
    rewriteRules: v.optional(v.array(RewriteRuleSchema), () => []),
  })),
  () => ({ ...DEFAULT_LINK_PREVIEW_CONFIG, rewriteRules: [] }),
);

const ChatToolsSchema = v.strictObject({
  banSpammer: v.optional(v.boolean(), false),
  web: v.nullish(v.strictObject({
    search: v.nullish(v.picklist(['tavily', 'microsoft-grounding', 'jina', 'exa'])),
    fetch: v.nullish(v.picklist(['jina'])),
  })),
  imageGen: v.nullish(v.array(nonEmptyString)),
});

const SubagentPresetNameSchema = v.pipe(
  v.string(),
  v.regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'Subagent preset names must start with an alphanumeric character and contain only letters, digits, ".", "_", or "-"'),
);

const SubagentInternalToolNameSchema = v.picklist(SUBAGENT_INTERNAL_TOOL_NAMES);

const SubagentPresetSchema = v.strictObject({
  backend: v.optional(AgentBackendTargetSchema),
  tools: v.optional(v.array(SubagentInternalToolNameSchema)),
  description: v.optional(nonEmptyString),
});

const SubagentsSchema = v.nullish(v.strictObject({
  backend: v.optional(AgentBackendTargetSchema),
  maxConcurrent: v.optional(positiveInt, 2),
  presets: v.optional(v.record(SubagentPresetNameSchema, v.nullable(SubagentPresetSchema)), () => ({})),
}));

const SendGuardSchema = v.nullish(v.strictObject({
  model: nonEmptyString,
  maxRejectionsPerTurn: v.optional(positiveInt, DEFAULT_SEND_GUARD_MAX_REJECTIONS),
}));

const ChatSchema = v.strictObject({
  primary: v.optional(AgentBackendTargetSchema, () => ({ model: 'primary' })),
  systemFiles: v.optional(v.array(nonEmptyString), () => []),
  sendTypingAction: v.optional(v.boolean(), true),
  blockedUserIds: v.optional(v.array(userIdString), () => []),
  operatorUserIds: v.optional(v.array(userIdString), () => []),
  debounce: v.optional(DebounceSchema, () => ({ initialDelayMs: 2500, typingExtendMs: 5000, maxDelayMs: 30000 })),
  compaction: v.optional(CompactionSchema, () => ({
    maxContextTokens: 120_000,
    keepMinMessages: 15,
    keepMaxMessages: 45,
    keepMaxTokens: 24_000,
  })),
  probe: v.optional(v.strictObject({ model: v.optional(nonEmptyString) }), () => ({})),
  sendGuard: SendGuardSchema,
  imageToText: ImageMediaSchema,
  /** Maximum equidistant frames stitched into a horizontal strip for animations, animated stickers, and animated custom emojis. */
  maxAnimationFrames: v.optional(positiveInt, 5),
  linkPreview: LinkPreviewSchema,
  subagents: SubagentsSchema,
  tools: v.optional(ChatToolsSchema, () => ({ banSpammer: false })),
});

const MemorySchema = v.optional(
  v.strictObject({
    maxUserChars: v.optional(positiveInt, DEFAULT_MEMORY_LIMITS.maxUserChars),
    maxChatChars: v.optional(positiveInt, DEFAULT_MEMORY_LIMITS.maxChatChars),
  }),
  () => ({ ...DEFAULT_MEMORY_LIMITS }),
);

const StickerPacksSchema = v.optional(
  v.strictObject({
    summaryModel: v.optional(nonEmptyString),
    windowLimit: v.optional(positiveInt, DEFAULT_STICKER_PACK_WINDOW_LIMIT),
    syncIntervalMs: v.optional(positiveInt, DEFAULT_STICKER_PACK_SYNC_INTERVAL_MS),
    maxAnimationFrames: v.optional(positiveInt, DEFAULT_STICKER_PACK_MAX_ANIM_FRAMES),
  }),
  () => ({
    windowLimit: DEFAULT_STICKER_PACK_WINDOW_LIMIT,
    syncIntervalMs: DEFAULT_STICKER_PACK_SYNC_INTERVAL_MS,
    maxAnimationFrames: DEFAULT_STICKER_PACK_MAX_ANIM_FRAMES,
  }),
);

const RawConfigSchema = v.strictObject({
  models: v.record(nonEmptyString, ModelEndpointSchema),
  acp: v.optional(v.record(nonEmptyString, AcpEndpointSchema), () => ({})),
  web: WebProvidersSchema,
  telegram: v.strictObject({
    botToken: v.string(),
    apiId: integerOrNumericString,
    apiHash: v.string(),
    /** Override the persisted userbot session string (defaults to data/session). */
    userbotSessionPath: v.optional(nonEmptyString),
    /** Override the bot's local session storage (defaults to data/bot-session). */
    botSessionPath: v.optional(nonEmptyString),
    /** Override the Telegram contacts export JSON path (defaults to CONTACTS_PATH or contacts.json). */
    contactsPath: v.optional(nonEmptyString),
  }),
  database: v.optional(v.strictObject({
    path: v.optional(nonEmptyString, './data/cahciua.db'),
  }), () => ({ path: './data/cahciua.db' })),
  runtime: RuntimeSchema,
  memory: MemorySchema,
  stickerPacks: StickerPacksSchema,
  chats: v.optional(v.record(nonEmptyString, ChatSchema), () => ({})),
});

type RawConfig = v.InferOutput<typeof RawConfigSchema>;
type RawWebProviders = RawConfig['web'];

export type TelegramConfig = RawConfig['telegram'];

export interface ResolvedChatConfig {
  primary: AgentBackendConfig;
  systemFiles: { filename: string; content: string }[];
  sendTypingAction: boolean;
  blockedUserIds: ReadonlySet<string>;
  operatorUserIds: ReadonlySet<string>;
  debounce: DebounceConfig;
  compaction: CompactionConfig;
  probe: { model: ObserverEndpoint };
  sendGuard?: SendGuardConfig;
  imageToText?: ImageMediaConfig;
  imageGen?: readonly ResolvedImageGenModel[];
  maxAnimationFrames: number;
  linkPreview?: LinkPreviewConfig;
  subagents?: ResolvedSubagentsConfig;
  tools: ChatToolsConfig;
}

export interface AppConfig {
  models: ReadonlyMap<string, ModelEndpoint>;
  acp: ReadonlyMap<string, AcpEndpoint>;
  telegram: TelegramConfig;
  database: RawConfig['database'];
  runtime: RuntimeConfig;
  memory: MemoryLimits;
  stickerPacks: StickerPackServiceConfig;
  chats: ReadonlyMap<string, ResolvedChatConfig>;
}

const MODEL_REPLACE_WHOLE_PATHS: readonly ReplaceWholePath[] = [
  ['thinking'],
];

const CHAT_REPLACE_WHOLE_PATHS: readonly ReplaceWholePath[] = [
  ['primary'],
  ['subagents', 'backend'],
  ['subagents', 'presets', '*', 'backend'],
];

const WEB_SEARCH_PROVIDER_KEY: Record<WebSearchConfig['provider'], keyof RawWebProviders> = {
  'tavily': 'tavily',
  'microsoft-grounding': 'microsoftGrounding',
  'jina': 'jina',
  'exa': 'exa',
};

const requireModel = (models: ReadonlyMap<string, ModelEndpoint>, name: string): ModelEndpoint => {
  const endpoint = models.get(name);
  if (!endpoint) throw new Error(`Unknown model "${name}" — not found in models registry`);
  return endpoint;
};

const requireObserverModel = (
  models: ReadonlyMap<string, ModelEndpoint>,
  name: string,
  role: string,
): ObserverEndpoint => {
  const endpoint = requireModel(models, name);
  if (isImageGenOnlyEndpoint(endpoint)) {
    throw new Error(
      `Model "${name}" uses "${endpoint.apiFormat}" which only supports tools.imageGen, not ${role}`,
    );
  }
  return endpoint;
};

const requireLlmModel = (
  models: ReadonlyMap<string, ModelEndpoint>,
  name: string,
  role: string,
): LlmEndpoint => {
  const endpoint = requireObserverModel(models, name, role);
  if (isDecisionEndpoint(endpoint)) {
    throw new Error(
      `Model "${name}" uses "${endpoint.apiFormat}" which only supports decision roles (probe, sendGuard), not ${role}`,
    );
  }
  return endpoint;
};

const resolveImageGenModels = (
  chatId: string,
  rawKeys: readonly string[] | null | undefined,
  models: ReadonlyMap<string, ModelEndpoint>,
): readonly ResolvedImageGenModel[] | undefined => {
  if (!rawKeys || rawKeys.length === 0) return undefined;
  const resolved: ResolvedImageGenModel[] = [];
  const seen = new Set<string>();
  for (const key of rawKeys) {
    if (seen.has(key)) continue;
    seen.add(key);
    const endpoint = requireModel(models, key);
    if (!isImageGenEndpoint(endpoint)) {
      throw new Error(
        `Chat ${chatId}: tools.imageGen model "${key}" uses "${endpoint.apiFormat}", which is not an image generation protocol (expected "openai-images" or "gemini-generate-content").`,
      );
    }
    resolved.push({ key, endpoint });
  }
  return resolved;
};

const requireAcp = (acp: ReadonlyMap<string, AcpEndpoint>, name: string): AcpEndpoint => {
  const endpoint = acp.get(name);
  if (!endpoint) throw new Error(`Unknown ACP backend "${name}" — not found in acp registry`);
  return endpoint;
};

const resolveBackendTarget = (
  target: v.InferOutput<typeof AgentBackendTargetSchema>,
  models: ReadonlyMap<string, ModelEndpoint>,
  acp: ReadonlyMap<string, AcpEndpoint>,
  role: string,
): AgentBackendConfig =>
  'acp' in target
    ? { kind: 'acp', key: target.acp, endpoint: requireAcp(acp, target.acp) }
    : { kind: 'llm', key: target.model, endpoint: requireLlmModel(models, target.model, role) };

const resolveSubagentsConfig = (
  raw: RawConfig['chats'][string]['subagents'],
  primary: AgentBackendConfig,
  models: ReadonlyMap<string, ModelEndpoint>,
  acp: ReadonlyMap<string, AcpEndpoint>,
): ResolvedSubagentsConfig | undefined => {
  if (!raw) return undefined;
  const backend = raw.backend ? resolveBackendTarget(raw.backend, models, acp, 'subagents.backend') : primary;
  const presets = new Map<string, ResolvedSubagentPresetConfig>();
  for (const [name, rawPreset] of Object.entries(raw.presets)) {
    if (!rawPreset) continue;
    presets.set(name, {
      name,
      backend: rawPreset.backend ? resolveBackendTarget(rawPreset.backend, models, acp, `subagents.presets.${name}`) : backend,
      ...(rawPreset.tools !== undefined ? { tools: [...new Set(rawPreset.tools)] } : {}),
      ...(rawPreset.description !== undefined ? { description: rawPreset.description } : {}),
    });
  }
  return {
    backend,
    maxConcurrent: raw.maxConcurrent,
    presets,
  };
};

const resolveWebTools = (
  chatId: string,
  webTools: RawConfig['chats'][string]['tools']['web'],
  providers: RawWebProviders,
): { webSearch?: WebSearchConfig; webFetch?: WebFetchConfig } => {
  if (!webTools) return {};

  let webSearch: WebSearchConfig | undefined;
  if (webTools.search) {
    const providerKey = WEB_SEARCH_PROVIDER_KEY[webTools.search];
    const apiKey = providers[providerKey]?.apiKey ?? '';
    if (!apiKey)
      throw new Error(`Chat ${chatId}: web.${providerKey}.apiKey is required for tools.web.search="${webTools.search}".`);
    webSearch = { provider: webTools.search, apiKey };
  }

  // Jina Reader supports an anonymous tier when apiKey is empty.
  const webFetch: WebFetchConfig | undefined = webTools.fetch === 'jina'
    ? { provider: 'jina', apiKey: providers.jina?.apiKey ?? '' }
    : undefined;

  return {
    ...(webSearch ? { webSearch } : {}),
    ...(webFetch ? { webFetch } : {}),
  };
};

export const parseConfig = (
  raw: unknown,
  env: Record<string, string | undefined> = process.env,
): AppConfig => {
  const expanded = isPlainObject(raw)
    ? {
        ...raw,
        ...('models' in raw ? { models: expandProfiles(raw.models, 'models', MODEL_REPLACE_WHOLE_PATHS) } : {}),
        ...('acp' in raw ? { acp: expandProfiles(raw.acp, 'acp') } : {}),
        ...('chats' in raw ? { chats: expandProfiles(raw.chats, 'chats', CHAT_REPLACE_WHOLE_PATHS) } : {}),
      }
    : raw;

  const prepared = substituteEnv(expanded, env);
  const parsed = v.parse(RawConfigSchema, prepared);
  const models = new Map<string, ModelEndpoint>(Object.entries(parsed.models));
  const acp = new Map<string, AcpEndpoint>(
    Object.entries(parsed.acp).map(([name, endpoint]) => [name, { name, ...endpoint }]),
  );

  const chats = new Map<string, ResolvedChatConfig>();
  for (const [chatId, chat] of Object.entries(parsed.chats)) {
    const primary = resolveBackendTarget(chat.primary, models, acp, 'primary');

    const probeModel = (() => {
      if (chat.probe.model) return requireObserverModel(models, chat.probe.model, 'probe');
      if (primary.kind === 'llm') return primary.endpoint;
      throw new Error(`Chat ${chatId}: probe.model is required when primary uses ACP`);
    })();
    const sendGuard: SendGuardConfig | undefined = chat.sendGuard
      ? {
          model: requireObserverModel(models, chat.sendGuard.model, 'sendGuard'),
          maxRejectionsPerTurn: chat.sendGuard.maxRejectionsPerTurn,
        }
      : undefined;
    const imageToText = chat.imageToText
      ? {
          model: requireLlmModel(models, chat.imageToText.model, 'imageToText'),
          maxConcurrency: chat.imageToText.maxConcurrency,
        }
      : undefined;
    const imageGen = resolveImageGenModels(chatId, chat.tools.imageGen, models);

    if (imageToText?.model.images?.maxCount === 0) {
      throw new Error(
        `Chat ${chatId}: imageToText.model "${chat.imageToText!.model}" cannot have images.maxCount=0`,
      );
    }

    const webTools = resolveWebTools(chatId, chat.tools.web, parsed.web);
    const subagents = resolveSubagentsConfig(chat.subagents, primary, models, acp);

    const cappedRoles: string[] = [];
    const primaryMaxImages = primary.endpoint.images?.maxCount;
    if (primaryMaxImages !== undefined) cappedRoles.push(`primary (images.maxCount=${primaryMaxImages})`);
    if (probeModel.images?.maxCount !== undefined) cappedRoles.push(`probe (images.maxCount=${probeModel.images.maxCount})`);
    if (sendGuard?.model.images?.maxCount !== undefined)
      cappedRoles.push(`sendGuard (images.maxCount=${sendGuard.model.images.maxCount})`);
    if (subagents) {
      const subagentMaxImages = subagents.backend.endpoint.images?.maxCount;
      if (subagentMaxImages !== undefined) cappedRoles.push(`subagents.backend (images.maxCount=${subagentMaxImages})`);
      for (const preset of subagents.presets.values()) {
        const presetMaxImages = preset.backend.endpoint.images?.maxCount;
        if (presetMaxImages !== undefined) cappedRoles.push(`subagents.presets.${preset.name} (images.maxCount=${presetMaxImages})`);
      }
    }
    if (cappedRoles.length > 0 && !imageToText) {
      throw new Error(
        `Chat ${chatId}: imageToText must be configured when referenced endpoints set images.maxCount (${cappedRoles.join(', ')})`,
      );
    }

    chats.set(chatId, {
      primary,
      systemFiles: chat.systemFiles.map(path => ({
        filename: basename(path),
        content: readFileSync(path, 'utf-8').trim(),
      })),
      sendTypingAction: chat.sendTypingAction,
      blockedUserIds: new Set(chat.blockedUserIds),
      operatorUserIds: new Set(chat.operatorUserIds),
      debounce: chat.debounce,
      compaction: chat.compaction,
      probe: { model: probeModel },
      ...(sendGuard ? { sendGuard } : {}),
      ...(imageToText ? { imageToText } : {}),
      ...(imageGen ? { imageGen } : {}),
      maxAnimationFrames: chat.maxAnimationFrames,
      ...(chat.linkPreview ? { linkPreview: chat.linkPreview } : {}),
      ...(subagents ? { subagents } : {}),
      tools: {
        banSpammer: chat.tools.banSpammer,
        ...webTools,
      },
    });
  }

  let resolvedStickerSummaryModel = parsed.stickerPacks.summaryModel
    ? requireLlmModel(models, parsed.stickerPacks.summaryModel, 'stickerPacks.summaryModel')
    : undefined;
  if (!resolvedStickerSummaryModel) {
    for (const chatCfg of chats.values()) {
      if (chatCfg.imageToText) {
        resolvedStickerSummaryModel = chatCfg.imageToText.model;
        break;
      }
    }
  }
  if (resolvedStickerSummaryModel?.images?.maxCount === 0)
    throw new Error('stickerPacks.summaryModel cannot have images.maxCount=0');

  return {
    models,
    acp,
    telegram: parsed.telegram,
    database: parsed.database,
    runtime: parsed.runtime,
    memory: parsed.memory,
    stickerPacks: {
      ...(resolvedStickerSummaryModel ? { summaryModel: resolvedStickerSummaryModel } : {}),
      windowLimit: parsed.stickerPacks.windowLimit,
      syncIntervalMs: parsed.stickerPacks.syncIntervalMs,
      maxAnimationFrames: parsed.stickerPacks.maxAnimationFrames,
    },
    chats,
  };
};

export const loadConfig = (): AppConfig => {
  const configPath = process.env.CONFIG_PATH ?? 'config.yaml';
  loadOptionalEnvFile(resolve(dirname(resolve(configPath)), '.env'));
  const raw = readFileSync(configPath, 'utf-8');
  return parseConfig(parseYaml(raw), process.env);
};
