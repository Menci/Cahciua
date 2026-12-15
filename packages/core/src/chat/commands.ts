import type { ChatUser } from '@cahciua/contracts';

export type ChatSlashCommand = 'compact' | 'clear' | 'offline' | 'online' | 'status';

const COMMAND_PATTERN = /^\/(compact|clear|offline|online|status)(?:@([A-Za-z0-9_]+))?(?:\s.*)?$/i;

export const parseChatSlashCommand = (
  text: string,
  botUsername?: string,
): ChatSlashCommand | null => {
  const trimmed = text.trim();
  const match = COMMAND_PATTERN.exec(trimmed);
  if (!match) return null;

  const command = match[1]!.toLowerCase() as ChatSlashCommand;
  const targetUsername = match[2];
  if (targetUsername !== undefined) {
    if (botUsername?.toLowerCase() !== targetUsername.toLowerCase())
      return null;
  }
  return command;
};

/** Admin/creator gate required before executing slash commands (including destructive `/clear`). */
export const isAuthorizedOperator = (sender?: ChatUser): boolean =>
  sender?.role === 'creator' || sender?.role === 'admin';
