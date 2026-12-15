import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { ActiveSubagentInfo } from '@cahciua/contracts';
import vento from 'ventojs';
import autoTrim from 'ventojs/plugins/auto_trim.js';

import type { ActiveTaskInfo } from './background-task';

const findRepoRoot = (): string => {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    if (existsSync(resolve(dir, 'prompts'))) return dir;
    dir = resolve(dir, '..');
  }
  return process.cwd();
};

const repoRoot = findRepoRoot();
const promptEnv = vento({ autoescape: false });
promptEnv.use(autoTrim());

const compilePrompt = (file: string) => {
  const path = resolve(repoRoot, 'prompts', file);
  return promptEnv.compile(readFileSync(path, 'utf-8'), path);
};

const systemPromptTemplate = compilePrompt('system.vto.md');
const lateBindingTemplate = compilePrompt('late-binding.vto.md');
const compactionSystemTemplate = compilePrompt('compaction-system.vto.md');
const compactionUserTemplate = compilePrompt('compaction-late-binding.vto.md');
const subagentSystemTemplate = compilePrompt('subagent-system.vto.md');
const spamModerationTemplate = compilePrompt('spam-moderation.vto.md');

interface SystemPromptParams {
  modelName: string;
  currentChannel?: string;
  chatId: string;
  systemFiles?: { filename: string; content: string }[];
  hasModeration?: boolean;
}

const renderSystemPrompt = async (params: SystemPromptParams, mode: 'primary' | 'probe'): Promise<string> => {
  const moderationPrompt = params.hasModeration
    ? (await spamModerationTemplate({ mode })).content.trim()
    : undefined;
  return (await systemPromptTemplate({
    mode,
    modelName: params.modelName,
    currentChannel: params.currentChannel ?? 'telegram',
    chatId: params.chatId,
    systemFiles: (params.systemFiles ?? []).map(file => ({
      filename: file.filename,
      content: file.content.trim(),
    })),
    moderationPrompt,
  })).content.trim();
};

export const renderPrimarySystemPrompt = async (params: SystemPromptParams): Promise<string> =>
  await renderSystemPrompt(params, 'primary');

export const renderProbeSystemPrompt = async (params: SystemPromptParams): Promise<string> =>
  await renderSystemPrompt(params, 'probe');

export const renderPrimaryLateBindingPrompt = async (params: {
  timeNow: string;
  nowMs?: number;
  replySuggested: boolean;
  interruptReason?: 'new_messages' | 'restart';
  activeBackgroundTasks: ActiveTaskInfo[];
  activeSubagents: ActiveSubagentInfo[];
  probeReason?: string;
}): Promise<string> =>
  (await lateBindingTemplate({ ...params, mode: 'primary' })).content.trim();

export const renderProbeLateBindingPrompt = async (params: {
  timeNow: string;
  nowMs?: number;
  activeBackgroundTasks: ActiveTaskInfo[];
  activeSubagents: ActiveSubagentInfo[];
}): Promise<string> =>
  (await lateBindingTemplate({ ...params, mode: 'probe' })).content.trim();

export const renderSubagentSystemPrompt = async (params: {
  subagentId: string;
  modelName: string;
  preset?: string;
}): Promise<string> =>
  (await subagentSystemTemplate(params)).content.trim();

export const renderCompactionSystemPrompt = async (): Promise<string> =>
  (await compactionSystemTemplate({})).content.trim();

export const renderCompactionUserInstruction = async (): Promise<string> =>
  (await compactionUserTemplate({})).content.trim();
