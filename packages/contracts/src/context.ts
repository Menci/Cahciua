import type { ChatUser, RichTextNode, StoredChatEvent } from './events';

export type ContextPiece =
  | { type: 'text'; text: string }
  | { type: 'image'; data: Buffer; mimeType: string };

export interface ContextSegment {
  receivedAtMs: number;
  content: ContextPiece[];
}

export interface MessageSnapshot {
  sender?: ChatUser;
  content: RichTextNode[];
  plainText: string;
}

export interface ContextWindowState {
  readonly seenUsers: Map<string, ChatUser>;
  readonly messageSnapshots: Map<string, MessageSnapshot>;
  chatTitle?: string;
}

/** Pure per-window extension hook for derived context events. */
export interface ContextPass {
  beforeEvent: (
    stored: StoredChatEvent,
    state: ContextWindowState,
    emit: boolean,
  ) => ContextSegment[];
}
