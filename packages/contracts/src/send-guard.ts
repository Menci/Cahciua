import type { SendMessageAttachment } from './platform';

export interface OutgoingAnimationDraft {
  readonly sourceMessageId: string;
  readonly pack?: string;
  readonly packId?: string;
  readonly emoji?: string;
}

/** Candidate text-bearing outbound message passed to `SendMessageGuard.review` before delivery. */
export interface OutgoingSendDraft {
  readonly text: string;
  readonly replyToMessageId?: string;
  readonly attachments?: readonly SendMessageAttachment[];
  readonly animation?: OutgoingAnimationDraft;
  readonly stillWorking?: boolean;
}

export type SendMessageGuardVerdict =
  | { readonly allow: true }
  | { readonly allow: false; readonly reason: string; readonly suggestion?: string };

/** Pre-send review hook invoked by `send_message` for text-bearing outgoing messages before dispatching to the platform. */
export interface SendMessageGuard {
  readonly review: (draft: OutgoingSendDraft, signal?: AbortSignal) => Promise<SendMessageGuardVerdict>;
}
