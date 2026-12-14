import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { ActiveSubagentInfo } from '@cahciua/contracts';
import { renderMarkdownString } from '@velin-dev/core-vue';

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
const basePath = resolve(repoRoot, 'package.json');
const loadPrompt = (file: string): string =>
  readFileSync(resolve(repoRoot, 'prompts', file), 'utf-8');

const cleanVelinOutput = (raw: string): string =>
  raw
    .replace(/<!--\[-->/g, '')
    .replace(/<!--]-->/g, '')
    .replace(/<!--v-if-->/g, '')
    .replace(/​/g, '\n')
    .replace(/\\\n/g, '\n')
    .replace(/\\`/g, '`')
    .replace(/\\_/g, '_')
    .replace(/\\\[/g, '[')
    .replace(/\\#/g, '#')
    .replace(/^\\- /gm, '- ')
    .replace(/^[^\S\n]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

const systemPromptTemplate = loadPrompt('system.velin.md');
const lateBindingTemplate = loadPrompt('late-binding.velin.md');
const compactionSystemTemplate = loadPrompt('compaction-system.velin.md');
const compactionUserTemplate = loadPrompt('compaction-late-binding.velin.md');
const subagentSystemTemplate = loadPrompt('subagent-system.velin.md');

interface SystemPromptParams {
  modelName: string;
  currentChannel?: string;
  chatId: string;
  systemFiles?: { filename: string; content: string }[];
}

const renderSystemPrompt = async (params: SystemPromptParams, mode: 'primary' | 'probe'): Promise<string> => {
  const files = params.systemFiles ?? [];
  const nonce = randomBytes(8).toString('hex');
  // Velin renders interpolated props through HTML -> Turndown, which collapses
  // newlines and escapes Markdown/XML syntax; splice raw Markdown files verbatim
  // after Velin finishes.
  const placeholderFiles = files.map((file, index) => ({
    filename: file.filename,
    content: `CAHCIUASYSFILE${nonce}IDX${index}END`,
  }));
  let rendered = cleanVelinOutput(
    (await renderMarkdownString(
      systemPromptTemplate,
      { ...params, systemFiles: placeholderFiles, mode },
      basePath,
    )).rendered,
  );
  for (let i = 0; i < files.length; i++)
    rendered = rendered.replace(`CAHCIUASYSFILE${nonce}IDX${i}END`, () => files[i]!.content.trim());
  return rendered;
};

export const renderPrimarySystemPrompt = async (params: SystemPromptParams): Promise<string> =>
  await renderSystemPrompt(params, 'primary');

export const renderProbeSystemPrompt = async (params: SystemPromptParams): Promise<string> =>
  await renderSystemPrompt(params, 'probe');

export const renderPrimaryLateBindingPrompt = async (params: {
  timeNow: string;
  nowMs?: number;
  mustSendMessage: boolean;
  interruptReason?: 'new_messages' | 'restart';
  activeBackgroundTasks: ActiveTaskInfo[];
  activeSubagents: ActiveSubagentInfo[];
  probeReason?: string;
}): Promise<string> =>
  cleanVelinOutput((await renderMarkdownString(lateBindingTemplate, { ...params, mode: 'primary' }, basePath)).rendered);

export const renderProbeLateBindingPrompt = async (params: {
  timeNow: string;
  nowMs?: number;
  activeBackgroundTasks: ActiveTaskInfo[];
  activeSubagents: ActiveSubagentInfo[];
}): Promise<string> =>
  cleanVelinOutput((await renderMarkdownString(lateBindingTemplate, { ...params, mode: 'probe' }, basePath)).rendered);

export const renderSubagentSystemPrompt = async (params: {
  subagentId: string;
  modelName: string;
  preset?: string;
}): Promise<string> =>
  cleanVelinOutput((await renderMarkdownString(subagentSystemTemplate, params, basePath)).rendered);

export const renderCompactionSystemPrompt = async (): Promise<string> =>
  cleanVelinOutput((await renderMarkdownString(compactionSystemTemplate, {}, basePath)).rendered);

export const renderCompactionUserInstruction = async (): Promise<string> =>
  cleanVelinOutput((await renderMarkdownString(compactionUserTemplate, {}, basePath)).rendered);
