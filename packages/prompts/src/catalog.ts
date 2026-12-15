import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { formatTimestamp } from '@cahciua/context';
import type {
  ActiveSubagentInfo,
  ImageDetail,
  ImageMeta,
  RunningBackgroundTaskSummary,
} from '@cahciua/contracts';
import vento from 'ventojs';
import autoTrim from 'ventojs/plugins/auto_trim.js';

export interface SystemPromptFile {
  readonly filename: string;
  readonly content: string;
}

export interface PrimarySystemPromptParams {
  /** Platform identifier such as `'telegram'`. */
  readonly platform: string;
  readonly chatId: string;
  readonly modelName: string;
  readonly botUserId: string;
  readonly botUsername?: string;
  readonly systemFiles: readonly SystemPromptFile[];
  readonly hasSubagents: boolean;
  readonly hasModeration?: boolean;
  readonly bashDefaultWaitMs?: number;
  readonly messageLinkPrefix?: string;
}

export type PrimaryTurnTrigger =
  | { readonly kind: 'probe'; readonly reason?: string }
  | { readonly kind: 'direct' }
  | { readonly kind: 'restart' };

export interface PrimaryVolatileTailParams {
  readonly nowMs: number;
  readonly utcOffsetMin: number;
  readonly activeTasks: readonly RunningBackgroundTaskSummary[];
  readonly activeSubagents: readonly ActiveSubagentInfo[];
  readonly trigger?: PrimaryTurnTrigger;
}

export interface ProbeSystemPromptParams {
  readonly platform: string;
  readonly chatId: string;
  readonly botUserId: string;
  readonly botUsername?: string;
  readonly systemFiles: readonly SystemPromptFile[];
  readonly hasModeration?: boolean;
}

export interface ProbeVolatileTailParams {
  readonly nowMs: number;
  readonly utcOffsetMin: number;
  readonly activeTasks: readonly RunningBackgroundTaskSummary[];
  readonly activeSubagents: readonly ActiveSubagentInfo[];
}

export interface SubagentSystemPromptParams {
  readonly subagentId: string;
  readonly modelName: string;
  readonly preset?: string;
}

export interface SubagentVolatileTailParams {
  readonly nowMs: number;
  readonly utcOffsetMin: number;
  readonly activeTasks: readonly RunningBackgroundTaskSummary[];
}

export interface ImageToTextSystemPromptParams {
  readonly detail?: ImageDetail;
  readonly meta?: ImageMeta;
}

/** First kept verbatim message metadata used to anchor primary live cache-friendly compaction. */
export interface CompactionAnchor {
  readonly messageId?: string;
  readonly timestampIso: string;
  readonly senderName?: string;
  readonly snippet: string;
}

export interface CompactionPrompts {
  readonly systemPrompt: string;
  readonly fallbackPrompt: string;
}

export interface SubagentCompactionPrompts extends CompactionPrompts {
  readonly livePrompt: string;
}

const findPromptsDir = (): string => {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    const candidate = resolve(dir, 'prompts');
    if (existsSync(resolve(candidate, 'system.vto.md'))) return candidate;
    dir = resolve(dir, '..');
  }
  return resolve(process.cwd(), 'prompts');
};

const promptsDir = findPromptsDir();
const promptEnv = vento({ autoescape: false });
promptEnv.use(autoTrim());

const compileTemplate = (file: string) => {
  const fullPath = resolve(promptsDir, file);
  const compiled = promptEnv.compile(readFileSync(fullPath, 'utf-8'), fullPath);
  return async (data: Record<string, unknown>): Promise<string> =>
    (await compiled(data)).content.trim();
};

const systemTemplate = compileTemplate('system.vto.md');
const lateBindingTemplate = compileTemplate('late-binding.vto.md');
const subagentSystemTemplate = compileTemplate('subagent-system.vto.md');
const compactionLateBindingTemplate = compileTemplate('compaction-late-binding.vto.md');
const imageToTextSystemTemplate = compileTemplate('image-to-text-system.vto.md');
const spamModerationTemplate = compileTemplate('spam-moderation.vto.md');

const compactionSystemStatic = readFileSync(
  resolve(promptsDir, 'compaction-system.vto.md'),
  'utf-8',
).trim();

const compactionFallbackStatic = readFileSync(
  resolve(promptsDir, 'compaction-late-binding.vto.md'),
  'utf-8',
)
  .replace(/\{\{ if anchor \}\}[\s\S]*?\{\{ else \}\}\s*/m, '')
  .replace(/\{\{ \/if \}\}\s*/m, '')
  .trim();

export const renderSpamModerationPrompt = (mode: 'primary' | 'probe'): Promise<string> =>
  spamModerationTemplate({ mode });

export const renderPrimarySystemPrompt = async (params: PrimarySystemPromptParams): Promise<string> => {
  const moderationPrompt = params.hasModeration ? await renderSpamModerationPrompt('primary') : undefined;
  return await systemTemplate({
    mode: 'primary',
    platform: params.platform,
    chatId: params.chatId,
    modelName: params.modelName,
    botUserId: params.botUserId,
    botUsername: params.botUsername,
    systemFiles: params.systemFiles,
    hasSubagents: params.hasSubagents,
    bashDefaultWaitMs: params.bashDefaultWaitMs,
    messageLinkPrefix: params.messageLinkPrefix,
    moderationPrompt,
  });
};

export const renderPrimaryVolatileTail = (params: PrimaryVolatileTailParams): Promise<string> =>
  lateBindingTemplate({
    mode: 'primary',
    timeNow: formatTimestamp(Math.floor(params.nowMs / 1000), params.utcOffsetMin),
    nowMs: params.nowMs,
    activeTasks: params.activeTasks,
    activeSubagents: params.activeSubagents,
    trigger: params.trigger,
  });

export const renderPrimaryLiveCompactionPrompt = (anchor?: CompactionAnchor): Promise<string> =>
  compactionLateBindingTemplate({ anchor });

export const renderProbeSystemPrompt = async (params: ProbeSystemPromptParams): Promise<string> => {
  const moderationPrompt = params.hasModeration ? await renderSpamModerationPrompt('probe') : undefined;
  return await systemTemplate({
    mode: 'probe',
    platform: params.platform,
    chatId: params.chatId,
    modelName: '',
    botUserId: params.botUserId,
    botUsername: params.botUsername,
    systemFiles: params.systemFiles,
    hasSubagents: false,
    moderationPrompt,
  });
};

export const renderProbeVolatileTail = (params: ProbeVolatileTailParams): Promise<string> =>
  lateBindingTemplate({
    mode: 'probe',
    timeNow: formatTimestamp(Math.floor(params.nowMs / 1000), params.utcOffsetMin),
    nowMs: params.nowMs,
    activeTasks: params.activeTasks,
    activeSubagents: params.activeSubagents,
  });

export const renderSubagentSystemPrompt = (params: SubagentSystemPromptParams): Promise<string> =>
  subagentSystemTemplate({
    subagentId: params.subagentId,
    modelName: params.modelName,
    preset: params.preset,
  });

export const renderSubagentVolatileTail = (params: SubagentVolatileTailParams): Promise<string> =>
  lateBindingTemplate({
    mode: 'subagent',
    timeNow: formatTimestamp(Math.floor(params.nowMs / 1000), params.utcOffsetMin),
    nowMs: params.nowMs,
    activeTasks: params.activeTasks,
    activeSubagents: [],
  });

export const renderImageToTextSystemPrompt = (params: ImageToTextSystemPromptParams): Promise<string> =>
  imageToTextSystemTemplate({
    detail: params.detail,
    meta: params.meta,
  });

export const PRIMARY_COMPACTION_PROMPTS: CompactionPrompts = {
  systemPrompt: compactionSystemStatic,
  fallbackPrompt: compactionFallbackStatic,
};

const SUBAGENT_COMPACTION_INSTRUCTION = [
  '[CONTEXT COMPACTION MODE] Suspend normal task execution and DO NOT call any tools.',
  'Output ONLY a concise, high-detail plain-text progress summary preserving:',
  '1. Original mission, constraints, and all instructions from main.',
  '2. Concrete findings, file paths, commands run, tool outputs, and decisions already made.',
  '3. Open work, pending questions, and exact next steps so execution can resume cleanly.',
  'If a previous summary is present, merge it cleanly without losing still-relevant facts.',
].join('\n');

export const SUBAGENT_COMPACTION_PROMPTS: SubagentCompactionPrompts = {
  systemPrompt: [
    'You are a worker-agent session compressor.',
    'Produce a thorough, factual plain-text progress summary of the subagent timeline so work can continue cleanly in a fresh session.',
    'Output plain text only (no XML tags, no JSON, no code fences).',
  ].join('\n'),
  livePrompt: SUBAGENT_COMPACTION_INSTRUCTION,
  fallbackPrompt: SUBAGENT_COMPACTION_INSTRUCTION,
};
