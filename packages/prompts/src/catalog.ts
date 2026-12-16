import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { el, formatTimestamp, renderXmlText } from '@cahciua/context';
import type { XmlChild } from '@cahciua/context';
import type {
  ActiveSubagentInfo,
  DecisionQuestion,
  ImageDetail,
  ImageMeta,
  OutgoingSendDraft,
  RunningBackgroundTaskSummary,
} from '@cahciua/contracts';
import vento from 'ventojs';
import autoTrim from 'ventojs/plugins/auto_trim.js';

import { parseDecisionQuestionsXml } from './decision-questions';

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

export type ObserverPromptMode = 'llm' | 'decisions';

export interface ProbeSystemPromptParams {
  readonly platform: string;
  readonly chatId: string;
  readonly botUserId: string;
  readonly botUsername?: string;
  readonly systemFiles: readonly SystemPromptFile[];
  readonly hasModeration?: boolean;
  readonly mode?: ObserverPromptMode;
}

export interface ProbeVolatileTailParams {
  readonly nowMs: number;
  readonly utcOffsetMin: number;
  readonly activeTasks: readonly RunningBackgroundTaskSummary[];
  readonly activeSubagents: readonly ActiveSubagentInfo[];
  readonly mode?: ObserverPromptMode;
}

export interface SendGuardSystemPromptParams {
  readonly platform: string;
  readonly chatId: string;
  readonly botUserId: string;
  readonly botUsername?: string;
  readonly systemFiles: readonly SystemPromptFile[];
  readonly hasModeration?: boolean;
  readonly mode?: ObserverPromptMode;
}

export interface SendGuardVolatileTailParams {
  readonly nowMs: number;
  readonly utcOffsetMin: number;
  readonly activeTasks: readonly RunningBackgroundTaskSummary[];
  readonly activeSubagents: readonly ActiveSubagentInfo[];
  readonly draft: OutgoingSendDraft;
  readonly mode?: ObserverPromptMode;
}

export interface DecisionQuestionsPromptParams {
  readonly hasModeration?: boolean;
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

export interface StickerPackSummarySystemPromptParams {
  readonly packId: string;
  readonly title: string;
  readonly stickerCount: number;
  readonly animatedCount: number;
}

/** First kept verbatim message metadata used to anchor primary live cache-friendly compaction. */
export interface CompactionAnchor {
  readonly messageId?: string;
  readonly timestampIso: string;
  readonly senderName?: string;
  readonly snippet: string;
}

export interface SubagentCompactionPrompts {
  readonly systemPrompt: string;
  readonly livePrompt: string;
  readonly coldPrompt: string;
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
const stickerPackSummaryTemplate = compileTemplate('sticker-pack-summary.vto.md');
const spamModerationTemplate = compileTemplate('spam-moderation.vto.md');
const probeDecisionsTemplate = compileTemplate('probe-decisions.vto.xml');
const sendGuardDecisionsTemplate = compileTemplate('send-guard-decisions.vto.xml');

export const PRIMARY_COMPACTION_SYSTEM_PROMPT = readFileSync(
  resolve(promptsDir, 'compaction-system.vto.md'),
  'utf-8',
).trim();

export type SpamModerationPromptMode =
  | 'primary'
  | 'probe'
  | 'probe_decisions'
  | 'send_guard'
  | 'send_guard_decisions';

export const renderSpamModerationPrompt = (mode: SpamModerationPromptMode): Promise<string> =>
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
  compactionLateBindingTemplate({ mode: 'live', anchor });

export const renderPrimaryColdCompactionPrompt = (): Promise<string> =>
  compactionLateBindingTemplate({ mode: 'cold' });

export const renderCandidateOutgoingMessageXml = (draft: OutgoingSendDraft): string => {
  const children: XmlChild[] = [];
  if (draft.text !== undefined && draft.text.length > 0)
    children.push(draft.text);
  if (draft.attachments) {
    for (const att of draft.attachments) {
      const name = att.fileName ?? att.path.split('/').pop();
      children.push(el('attachment', {
        type: att.type,
        ...(name ? { name } : {}),
      }));
    }
  }
  if (draft.sticker) {
    if (draft.sticker.kind === 'pack') {
      children.push(el('sticker', {
        'pack': draft.sticker.title,
        'pack-id': draft.sticker.packId,
        'index': String(draft.sticker.index),
        ...(draft.sticker.emoji ? { emoji: draft.sticker.emoji } : {}),
      }));
    } else {
      children.push(el(draft.sticker.attachmentType, {
        'source-message-id': draft.sticker.sourceMessageId,
        ...(draft.sticker.pack ? { pack: draft.sticker.pack } : {}),
        ...(draft.sticker.packId ? { 'pack-id': draft.sticker.packId } : {}),
        ...(draft.sticker.emoji ? { emoji: draft.sticker.emoji } : {}),
      }));
    }
  }

  return renderXmlText(el(
    'candidate-outgoing-message',
    {
      ...(draft.replyToMessageId ? { 'reply-to': draft.replyToMessageId } : {}),
      ...(draft.stillWorking ? { 'still-working': 'true' } : {}),
    },
    children,
  ));
};

export const renderProbeSystemPrompt = async (params: ProbeSystemPromptParams): Promise<string> => {
  const templateMode = params.mode === 'decisions' ? 'probe_decisions' : 'probe';
  const moderationPrompt = params.hasModeration ? await renderSpamModerationPrompt(templateMode) : undefined;
  return await systemTemplate({
    mode: templateMode,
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
    mode: params.mode === 'decisions' ? 'probe_decisions' : 'probe',
    timeNow: formatTimestamp(Math.floor(params.nowMs / 1000), params.utcOffsetMin),
    nowMs: params.nowMs,
    activeTasks: params.activeTasks,
    activeSubagents: params.activeSubagents,
  });

export const renderProbeDecisionQuestions = async (
  params: DecisionQuestionsPromptParams = {},
): Promise<DecisionQuestion[]> => {
  const xml = await probeDecisionsTemplate({ hasModeration: params.hasModeration ?? false });
  return parseDecisionQuestionsXml(xml);
};

export const renderSendGuardSystemPrompt = async (params: SendGuardSystemPromptParams): Promise<string> => {
  const templateMode = params.mode === 'decisions' ? 'send_guard_decisions' : 'send_guard';
  const moderationPrompt = params.hasModeration ? await renderSpamModerationPrompt(templateMode) : undefined;
  return await systemTemplate({
    mode: templateMode,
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

export const renderSendGuardVolatileTail = (params: SendGuardVolatileTailParams): Promise<string> =>
  lateBindingTemplate({
    mode: params.mode === 'decisions' ? 'send_guard_decisions' : 'send_guard',
    timeNow: formatTimestamp(Math.floor(params.nowMs / 1000), params.utcOffsetMin),
    nowMs: params.nowMs,
    activeTasks: params.activeTasks,
    activeSubagents: params.activeSubagents,
    candidateMessageXml: renderCandidateOutgoingMessageXml(params.draft),
  });

export const renderSendGuardDecisionQuestions = async (
  params: DecisionQuestionsPromptParams = {},
): Promise<DecisionQuestion[]> => {
  const xml = await sendGuardDecisionsTemplate({ hasModeration: params.hasModeration ?? false });
  return parseDecisionQuestionsXml(xml);
};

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

export const renderStickerPackSummarySystemPrompt = (
  params: StickerPackSummarySystemPromptParams,
): Promise<string> =>
  stickerPackSummaryTemplate({
    packId: params.packId,
    title: params.title,
    stickerCount: params.stickerCount,
    animatedCount: params.animatedCount,
  });

const SUBAGENT_COMPACTION_BODY = [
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
  livePrompt: `[CONTEXT COMPACTION MODE] Suspend normal task execution and DO NOT call any tools.\n${SUBAGENT_COMPACTION_BODY}`,
  coldPrompt: `Summarize the subagent timeline above.\n${SUBAGENT_COMPACTION_BODY}`,
};
