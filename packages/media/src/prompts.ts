import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import vento from 'ventojs';
import autoTrim from 'ventojs/plugins/auto_trim.js';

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

const imagePromptTemplate = compilePrompt('image-to-text-system.vto.md');
const animationPromptTemplate = compilePrompt('animation-to-text-system.vto.md');

type AnimationPromptParams =
  | {
    kind: 'animation';
    caption: string;
    duration?: number;
    frameCount: number;
    frameTimestamps?: string;
  }
  | {
    kind: 'sticker';
    caption: string;
    emoji?: string;
    stickerSetName?: string;
    duration?: number;
    frameCount: number;
    frameTimestamps?: string;
  }
  | {
    kind: 'custom_emoji';
    fallbackEmoji?: string;
    stickerSetName?: string;
    isAnimated: boolean;
    frameCount?: number;
    frameTimestamps?: string;
  };

export const renderImageToTextSystemPrompt = async (params: {
  caption?: string;
  detail?: 'low' | 'high';
}): Promise<string> =>
  (await imagePromptTemplate(params)).content.trim();

export const renderAnimationToTextSystemPrompt = async (
  params: AnimationPromptParams,
): Promise<string> =>
  (await animationPromptTemplate(params)).content.trim();
