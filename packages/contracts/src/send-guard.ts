import type { SendMessageAttachment } from './platform';

export type OutgoingStickerDraft =
  | {
    readonly kind: 'pack';
    readonly packId: string;
    readonly title: string;
    readonly index: number;
    readonly emoji?: string;
  }
  | {
    readonly kind: 'message';
    readonly sourceMessageId: string;
    readonly attachmentType: 'sticker' | 'animation';
    readonly pack?: string;
    readonly packId?: string;
    readonly emoji?: string;
  };

/** Candidate outbound message passed to `SendMessageGuard.review` before delivery. */
export interface OutgoingSendDraft {
  readonly text?: string;
  readonly replyToMessageId?: string;
  readonly attachments?: readonly SendMessageAttachment[];
  readonly sticker?: OutgoingStickerDraft;
  readonly stillWorking?: boolean;
}

export type SendMessageGuardVerdict =
  | { readonly allow: true }
  | { readonly allow: false; readonly reason: string; readonly suggestion?: string };

/** Pre-send review hook invoked by `send_message` before dispatching to the platform. */
export interface SendMessageGuard {
  readonly review: (draft: OutgoingSendDraft, signal?: AbortSignal) => Promise<SendMessageGuardVerdict>;
}
