import type { ChatUser } from '@cahciua/contracts';

export type OperatorCommand = 'compact' | 'offline' | 'online';

const OPERATOR_COMMANDS = new Set<string>(['compact', 'offline', 'online']);

export const parseOperatorCommand = (
  plainText: string,
  botUsername?: string,
): OperatorCommand | null => {
  const match = /^\/([a-zA-Z]+)(?:@([a-zA-Z0-9_]+))?$/.exec(plainText.trim());
  if (!match) return null;
  const cmd = match[1]!.toLowerCase();
  if (!OPERATOR_COMMANDS.has(cmd)) return null;
  const target = match[2];
  if (target !== undefined && botUsername?.toLowerCase() !== target.toLowerCase())
    return null;
  return cmd as OperatorCommand;
};

export const isAuthorizedOperator = (sender: ChatUser | undefined): sender is ChatUser =>
  sender?.role === 'creator' || sender?.role === 'admin';
