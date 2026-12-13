export type {
  BanOutcome,
  BanSpammerResult,
  DeletionOutcome,
  ModerationRejection,
} from '@cahciua/contracts';

export interface ModerationTarget {
  userId: string;
  status: 'member' | 'left' | 'banned' | 'protected';
  inputUser: unknown;
}

export interface ModerationApi {
  resolveAccessHash(chatId: string, userId: string): Promise<string | undefined>;
  inspectMembers(chatId: string, target: { userId: string; accessHash: string }): Promise<{
    canModerate: boolean;
    status: ModerationTarget['status'];
    inputUser: unknown;
  }>;
  inspectMessage(chatId: string, messageId: number): Promise<{ date: number } | undefined>;
  ban(chatId: string, target: ModerationTarget): Promise<void>;
  deleteMessage(chatId: string, messageId: number): Promise<void>;
}
