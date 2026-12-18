import type { BotCommandDefinition, ChatUser } from '@cahciua/contracts';

/** Single source of truth for supported slash commands (parsed and registered with the platform). */
export const CHAT_SLASH_COMMANDS = [
  { command: 'status', description: 'Show bot status, session, and active tasks' },
  { command: 'online', description: 'Resume automatic responses' },
  { command: 'offline', description: 'Pause automatic responses (only respond to @mentions and replies)' },
  { command: 'compact', description: 'Compact conversation context now' },
  { command: 'clear', description: 'Clear context and stop running tasks/subagents' },
] as const satisfies readonly BotCommandDefinition[];

export type ChatSlashCommand = (typeof CHAT_SLASH_COMMANDS)[number]['command'];

const COMMAND_PATTERN = new RegExp(
  `^\\/(${CHAT_SLASH_COMMANDS.map(c => c.command).join('|')})(?:@([A-Za-z0-9_]+))?(?:\\s.*)?$`,
  'i',
);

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

/** Admin/creator or configured privileged operator UID gate required before executing slash commands. */
export const isAuthorizedOperator = (
  sender: ChatUser | undefined,
  operatorUserIds?: ReadonlySet<string>,
): boolean =>
  sender?.role === 'creator'
  || sender?.role === 'admin'
  || (sender !== undefined && operatorUserIds?.has(sender.id) === true);
