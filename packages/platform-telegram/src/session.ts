import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import { StringSession } from 'teleproto/sessions';

const DEFAULT_SESSION_PATH = 'data/session';
const DEFAULT_BOT_SESSION_PATH = 'data/bot-session';

export interface TelegramSessionPaths {
  userbotSessionPath?: string;
  botSessionPath?: string;
}

const resolveUserbotSessionPath = (paths: TelegramSessionPaths): string =>
  resolve(paths.userbotSessionPath ?? DEFAULT_SESSION_PATH);

export const resolveBotSessionPath = (paths: TelegramSessionPaths): string =>
  resolve(paths.botSessionPath ?? DEFAULT_BOT_SESSION_PATH);

export const loadUserbotSession = (paths: TelegramSessionPaths): StringSession => {
  const path = resolveUserbotSessionPath(paths);
  try {
    return new StringSession(readFileSync(path, 'utf-8').trim());
  } catch (error) {
    if (typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new Error(`Userbot session not found at ${path}; run \`pnpm login\` first`, { cause: error });
    throw error;
  }
};

export const saveUserbotSession = (paths: TelegramSessionPaths, session: StringSession): void => {
  const path = resolveUserbotSessionPath(paths);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, session.save(), { mode: 0o600 });
};
