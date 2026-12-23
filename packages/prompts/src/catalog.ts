import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { el, formatTimestamp, renderXmlText } from '@cahciua/context';
import type { XmlChild } from '@cahciua/context';
import type {
  DecisionQuestion,
  ImageDetail,
  ImageMeta,
  OutgoingSendDraft,
  RunningCodeCellSummary,
  SubagentSummary,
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
  /** Primary agent model identifier. */
  readonly model: string;
  readonly botUserId: string;
  readonly botUsername?: string;
  readonly systemFiles: readonly SystemPromptFile[];
  readonly hasSubagents: boolean;
  readonly hasModeration?: boolean;
}

export type PrimaryTurnTrigger =
  | { readonly kind: 'probe'; readonly encourageSticker?: boolean; readonly encourageEcho?: boolean }
  | { readonly kind: 'direct' }
  | { readonly kind: 'restart' };

export interface PrimaryVolatileTailParams {
  readonly model: string;
  readonly nowMs: number;
  readonly utcOffsetMin: number;
  readonly activeTasks: readonly RunningCodeCellSummary[];
  readonly activeSubagents: readonly SubagentSummary[];
  readonly trigger?: PrimaryTurnTrigger;
}

export interface PrimaryCompactionSystemPromptParams {
  readonly model: string;
  readonly botUserId: string;
  readonly botUsername?: string;
}

export interface PrimaryLiveCompactionPromptParams {
  readonly model: string;
  readonly anchor?: CompactionAnchor;
}

export interface PrimaryColdCompactionPromptParams {
  readonly model: string;
}

export type ObserverPromptMode = 'llm' | 'decisions';

export interface ProbeSystemPromptParams {
  readonly platform: string;
  readonly chatId: string;
  /** Primary agent model identifier. */
  readonly model: string;
  /** Probe model identifier. */
  readonly probeModel: string;
  readonly botUserId: string;
  readonly botUsername?: string;
  readonly systemFiles: readonly SystemPromptFile[];
  readonly hasModeration?: boolean;
  readonly mode?: ObserverPromptMode;
}

export interface ProbeVolatileTailParams {
  readonly model: string;
  readonly probeModel: string;
  readonly nowMs: number;
  readonly utcOffsetMin: number;
  readonly activeTasks: readonly RunningCodeCellSummary[];
  readonly activeSubagents: readonly SubagentSummary[];
  readonly mode?: ObserverPromptMode;
}

export interface ProbeDecisionQuestionsPromptParams {
  readonly model: string;
  readonly probeModel: string;
  readonly botUsername?: string;
  readonly hasModeration?: boolean;
}

export interface SendGuardSystemPromptParams {
  readonly platform: string;
  readonly chatId: string;
  /** Primary agent model identifier whose outgoing message is being reviewed. */
  readonly model: string;
  /** Outbound send-guard model identifier. */
  readonly guardModel: string;
  readonly botUserId: string;
  readonly botUsername?: string;
  readonly systemFiles: readonly SystemPromptFile[];
  readonly hasModeration?: boolean;
  readonly mode?: ObserverPromptMode;
}

export interface SendGuardVolatileTailParams {
  readonly model: string;
  readonly guardModel: string;
  readonly nowMs: number;
  readonly utcOffsetMin: number;
  readonly activeTasks: readonly RunningCodeCellSummary[];
  readonly activeSubagents: readonly SubagentSummary[];
  readonly draft: OutgoingSendDraft;
  readonly mode?: ObserverPromptMode;
}

export interface SendGuardDecisionQuestionsPromptParams {
  readonly model: string;
  readonly guardModel: string;
  readonly botUsername?: string;
  readonly hasModeration?: boolean;
}

export interface SubagentSystemPromptParams {
  readonly agentPath: string;
  readonly parentPath: string;
  readonly depth: number;
  readonly maxDepth: number;
  readonly model: string;
}

export interface SubagentVolatileTailParams {
  readonly model: string;
  readonly nowMs: number;
  readonly utcOffsetMin: number;
  readonly activeTasks: readonly RunningCodeCellSummary[];
  readonly activeSubagents: readonly SubagentSummary[];
}

export interface ImageToTextSystemPromptParams {
  readonly model: string;
  readonly detail?: ImageDetail;
  readonly meta?: ImageMeta;
}

export interface StickerPackSummarySystemPromptParams {
  readonly model: string;
  readonly packId: string;
  readonly title: string;
  readonly stickerCount: number;
  readonly animatedCount: number;
}

/** First kept verbatim message metadata used to anchor primary live cache-friendly compaction. */
export interface CompactionAnchor {
  readonly messageId: string;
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
const compactionSystemTemplate = compileTemplate('compaction-system.vto.md');
const compactionLateBindingTemplate = compileTemplate('compaction-late-binding.vto.md');
const imageToTextSystemTemplate = compileTemplate('image-to-text-system.vto.md');
const stickerPackSummaryTemplate = compileTemplate('sticker-pack-summary.vto.md');
const spamModerationTemplate = compileTemplate('spam-moderation.vto.md');
const probeDecisionsTemplate = compileTemplate('probe-decisions.vto.xml');
const sendGuardDecisionsTemplate = compileTemplate('send-guard-decisions.vto.xml');

const VENTO_FILE_PATTERN = /\.vto(?:\.[^./]+)?$/i;

/**
 * Renders any `.vto` / `.vto.*` systemFiles through Vento with the caller's
 * template data (`mode`, `model`, and role-specific `probeModel`/`guardModel`),
 * while leaving plain Markdown files untouched so literal `{{ ... }}` cannot break.
 */
const renderSystemFiles = async (
  files: readonly SystemPromptFile[],
  data: Record<string, unknown>,
): Promise<SystemPromptFile[]> =>
  await Promise.all(files.map(async file => {
    if (!VENTO_FILE_PATTERN.test(file.filename)) return file;
    const compiled = promptEnv.compile(file.content, file.filename);
    const rendered = (await compiled(data)).content.trim();
    return { filename: file.filename, content: rendered };
  }));

export type SpamModerationPromptMode =
  | 'primary'
  | 'probe'
  | 'probe_decisions'
  | 'send_guard'
  | 'send_guard_decisions';

export interface SpamModerationPromptParams {
  readonly mode: SpamModerationPromptMode;
  readonly model: string;
  readonly probeModel?: string;
  readonly guardModel?: string;
}

export const renderSpamModerationPrompt = (params: SpamModerationPromptParams): Promise<string> =>
  spamModerationTemplate({
    mode: params.mode,
    model: params.model,
    ...(params.probeModel !== undefined ? { probeModel: params.probeModel } : {}),
    ...(params.guardModel !== undefined ? { guardModel: params.guardModel } : {}),
  });

const renderChatSystemPrompt = async (params: {
  readonly mode: SpamModerationPromptMode;
  readonly platform: string;
  readonly chatId: string;
  readonly model: string;
  readonly probeModel?: string;
  readonly guardModel?: string;
  readonly botUserId: string;
  readonly botUsername?: string;
  readonly systemFiles: readonly SystemPromptFile[];
  readonly hasSubagents: boolean;
  readonly hasModeration?: boolean;
}): Promise<string> => {
  const moderationPrompt = params.hasModeration
    ? await renderSpamModerationPrompt({
      mode: params.mode,
      model: params.model,
      ...(params.probeModel !== undefined ? { probeModel: params.probeModel } : {}),
      ...(params.guardModel !== undefined ? { guardModel: params.guardModel } : {}),
    })
    : undefined;
  const templateData = {
    mode: params.mode,
    platform: params.platform,
    chatId: params.chatId,
    model: params.model,
    ...(params.probeModel !== undefined ? { probeModel: params.probeModel } : {}),
    ...(params.guardModel !== undefined ? { guardModel: params.guardModel } : {}),
    botUserId: params.botUserId,
    botUsername: params.botUsername,
  };
  const systemFiles = await renderSystemFiles(params.systemFiles, templateData);
  return await systemTemplate({
    ...templateData,
    systemFiles,
    hasSubagents: params.hasSubagents,
    moderationPrompt,
  });
};

export const renderPrimarySystemPrompt = (params: PrimarySystemPromptParams): Promise<string> =>
  renderChatSystemPrompt({ ...params, mode: 'primary' });

export const renderPrimaryVolatileTail = (params: PrimaryVolatileTailParams): Promise<string> =>
  lateBindingTemplate({
    mode: 'primary',
    model: params.model,
    timeNow: formatTimestamp(Math.floor(params.nowMs / 1000), params.utcOffsetMin),
    nowMs: params.nowMs,
    activeTasks: params.activeTasks,
    activeSubagents: params.activeSubagents,
    trigger: params.trigger,
  });

export const renderPrimaryCompactionSystemPrompt = (
  params: PrimaryCompactionSystemPromptParams,
): Promise<string> =>
  compactionSystemTemplate({
    model: params.model,
    botUserId: params.botUserId,
    ...(params.botUsername !== undefined ? { botUsername: params.botUsername } : {}),
  });

export const renderPrimaryLiveCompactionPrompt = (
  params: PrimaryLiveCompactionPromptParams,
): Promise<string> =>
  compactionLateBindingTemplate({ mode: 'live', model: params.model, anchor: params.anchor });

export const renderPrimaryColdCompactionPrompt = (
  params: PrimaryColdCompactionPromptParams,
): Promise<string> =>
  compactionLateBindingTemplate({ mode: 'cold', model: params.model });

export const renderCandidateOutgoingMessageXml = (draft: OutgoingSendDraft): string => {
  const children: XmlChild[] = [draft.text];
  if (draft.attachments) {
    for (const att of draft.attachments) {
      const name = att.fileName ?? att.path?.split('/').pop();
      children.push(el('attachment', {
        type: att.type,
        ...(name ? { name } : {}),
      }));
    }
  }
  if (draft.animation) {
    children.push(el('animation', {
      'source-message-id': draft.animation.sourceMessageId,
    }));
  }

  return renderXmlText(el(
    'candidate-outgoing-message',
    {
      ...(draft.replyToMessageId ? { 'reply-to': draft.replyToMessageId } : {}),
      ...(draft.editingMessageId ? { 'edit-message-id': draft.editingMessageId } : {}),
      ...(draft.stillWorking ? { 'still-working': 'true' } : {}),
    },
    children,
  ));
};

export const renderProbeSystemPrompt = (params: ProbeSystemPromptParams): Promise<string> =>
  renderChatSystemPrompt({
    ...params,
    mode: params.mode === 'decisions' ? 'probe_decisions' : 'probe',
    hasSubagents: false,
  });

export const renderProbeVolatileTail = (params: ProbeVolatileTailParams): Promise<string> =>
  lateBindingTemplate({
    mode: params.mode === 'decisions' ? 'probe_decisions' : 'probe',
    model: params.model,
    probeModel: params.probeModel,
    timeNow: formatTimestamp(Math.floor(params.nowMs / 1000), params.utcOffsetMin),
    nowMs: params.nowMs,
    activeTasks: params.activeTasks,
    activeSubagents: params.activeSubagents,
  });

export const renderProbeDecisionQuestions = async (
  params: ProbeDecisionQuestionsPromptParams,
): Promise<DecisionQuestion[]> => {
  const xml = await probeDecisionsTemplate({
    model: params.model,
    probeModel: params.probeModel,
    ...(params.botUsername ? { botUsername: params.botUsername } : {}),
    hasModeration: params.hasModeration ?? false,
  });
  return parseDecisionQuestionsXml(xml);
};

export const renderSendGuardSystemPrompt = (params: SendGuardSystemPromptParams): Promise<string> =>
  renderChatSystemPrompt({
    ...params,
    mode: params.mode === 'decisions' ? 'send_guard_decisions' : 'send_guard',
    hasSubagents: false,
  });

export const renderSendGuardVolatileTail = (params: SendGuardVolatileTailParams): Promise<string> =>
  lateBindingTemplate({
    mode: params.mode === 'decisions' ? 'send_guard_decisions' : 'send_guard',
    model: params.model,
    guardModel: params.guardModel,
    timeNow: formatTimestamp(Math.floor(params.nowMs / 1000), params.utcOffsetMin),
    nowMs: params.nowMs,
    activeTasks: params.activeTasks,
    activeSubagents: params.activeSubagents,
    candidateMessageXml: renderCandidateOutgoingMessageXml(params.draft),
  });

export const renderSendGuardDecisionQuestions = async (
  params: SendGuardDecisionQuestionsPromptParams,
): Promise<DecisionQuestion[]> => {
  const xml = await sendGuardDecisionsTemplate({
    model: params.model,
    guardModel: params.guardModel,
    ...(params.botUsername ? { botUsername: params.botUsername } : {}),
    hasModeration: params.hasModeration ?? false,
  });
  return parseDecisionQuestionsXml(xml);
};

export const renderSubagentSystemPrompt = (params: SubagentSystemPromptParams): Promise<string> =>
  subagentSystemTemplate({
    agentPath: params.agentPath,
    parentPath: params.parentPath,
    depth: params.depth,
    maxDepth: params.maxDepth,
    remainingDepth: Math.max(0, params.maxDepth - params.depth),
    model: params.model,
  });

export const renderSubagentVolatileTail = (params: SubagentVolatileTailParams): Promise<string> =>
  lateBindingTemplate({
    mode: 'subagent',
    model: params.model,
    timeNow: formatTimestamp(Math.floor(params.nowMs / 1000), params.utcOffsetMin),
    nowMs: params.nowMs,
    activeTasks: params.activeTasks,
    activeSubagents: params.activeSubagents,
  });

export const renderImageToTextSystemPrompt = (params: ImageToTextSystemPromptParams): Promise<string> =>
  imageToTextSystemTemplate({
    model: params.model,
    detail: params.detail,
    meta: params.meta,
  });

export const renderStickerPackSummarySystemPrompt = (
  params: StickerPackSummarySystemPromptParams,
): Promise<string> =>
  stickerPackSummaryTemplate({
    model: params.model,
    packId: params.packId,
    title: params.title,
    stickerCount: params.stickerCount,
    animatedCount: params.animatedCount,
  });

const SUBAGENT_COMPACTION_BODY = [
  'Output ONLY a concise, high-detail plain-text progress summary preserving:',
  '1. Original task assignment, constraints, and all messages from parent, children, and peers.',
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
