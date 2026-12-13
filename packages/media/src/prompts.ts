import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { renderMarkdownString } from '@velin-dev/core-vue';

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

const imagePrompt = loadPrompt('image-to-text-system.velin.md');
const animationPrompt = loadPrompt('animation-to-text-system.velin.md');
const stickerPrompt = loadPrompt('sticker-animation-to-text-system.velin.md');
const customEmojiPrompt = loadPrompt('custom-emoji-to-text-system.velin.md');

export const renderImageToTextSystemPrompt = async (params: {
  caption: string;
  detail?: string;
}): Promise<string> => (await renderMarkdownString(imagePrompt, params, basePath)).rendered;

export const renderAnimationToTextSystemPrompt = async (params: {
  caption: string;
  duration?: number;
  frameCount: number;
  frameTimestamps?: string;
}): Promise<string> => (await renderMarkdownString(animationPrompt, params, basePath)).rendered;

export const renderStickerToTextSystemPrompt = async (params: {
  caption: string;
  isStatic: boolean;
  emoji?: string;
  stickerSetName?: string;
  duration?: number;
  frameCount: number;
  frameTimestamps?: string;
}): Promise<string> => (await renderMarkdownString(stickerPrompt, params, basePath)).rendered;

export const renderCustomEmojiToTextSystemPrompt = async (params: {
  fallbackEmoji: string;
  stickerSetName?: string;
  isAnimated: boolean;
  frameCount?: number;
  frameTimestamps?: string;
}): Promise<string> => (await renderMarkdownString(customEmojiPrompt, params, basePath)).rendered;
