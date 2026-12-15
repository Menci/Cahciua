import type { ChatProfile, ChatUser, RichTextNode, StoredChatEvent } from './events';

export type ContextPiece =
  | { type: 'text'; text: string }
  | { type: 'image'; data: Buffer; mimeType: string; detail?: 'low' | 'high' };

export interface ContextSegment {
  receivedAtMs: number;
  content: ContextPiece[];
  readonly cacheGroup?: number;
}

export interface ContextImageSlot {
  buffer: Buffer;
  caption?: string;
}

export interface ContextSegmentImageBudget {
  readonly slots: readonly ContextImageSlot[];
  render: (downgradedAlts: ReadonlyMap<number, string>) => ContextPiece[];
}

export interface ContextPassSegment extends ContextSegment {
  readonly imageBudget?: ContextSegmentImageBudget;
}

export interface MessageSnapshot {
  sender?: ChatUser;
  content: RichTextNode[];
  plainText: string;
}

export interface ContextWindowState {
  readonly seenUsers: Map<string, ChatUser>;
  readonly messageSnapshots: Map<string, MessageSnapshot>;
  readonly passState: Map<string, unknown>;
  chatProfile?: ChatProfile;
}

/**
 * Per-window extension hook for derived context segments.
 *
 * Passes must be deterministic over the event stream, per-window `state`, and
 * immutable lookups so repeated projections keep already-observed prefixes
 * byte-identical and incremental replays rebuild matching state.
 */
export interface ContextPass {
  readonly name: string;
  onWindowStart?: (
    state: ContextWindowState,
    emit: boolean,
  ) => ContextPassSegment[];
  beforeEvent?: (
    stored: StoredChatEvent,
    state: ContextWindowState,
    emit: boolean,
  ) => ContextPassSegment[];
  afterEvent?: (
    stored: StoredChatEvent,
    state: ContextWindowState,
    emit: boolean,
  ) => ContextPassSegment[];
}
