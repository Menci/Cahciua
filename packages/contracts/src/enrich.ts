import type { ChatLinkPreview, RichTextNode } from './events';
import type { CustomEmojiItem, InboundAttachmentEnrichment, InboundMediaAttachment } from './media';

/**
 * Signals a permanent enrichment failure (e.g. oversized/corrupt media,
 * deleted source, missing custom emoji, or non-retriable 4xx rejection);
 * callers stop retrying and degrade gracefully.
 */
export class NonRetriableEnrichmentError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'NonRetriableEnrichmentError';
  }
}

export const isNonRetriableEnrichmentError = (error: unknown): error is NonRetriableEnrichmentError =>
  error instanceof NonRetriableEnrichmentError;

export interface NativeWebPageData {
  url: string;
  displayUrl?: string;
  siteName?: string;
  title?: string;
  description?: string;
  author?: string;
  downloadPhoto?: () => Promise<Buffer | undefined>;
}

export type NativeWebPageHint =
  | { kind: 'ready'; page: NativeWebPageData }
  | { kind: 'pending'; url?: string; waitForUpdate: (signal: AbortSignal) => Promise<NativeWebPageData | null> };

export interface InboundAvatarHint {
  readonly photoId: string;
  readonly kind: 'user' | 'chat';
  readonly download: (signal: AbortSignal) => Promise<Buffer | undefined>;
}

export interface InboundRequiredEnrichTarget {
  readonly chatId: string;
  readonly messageId: string;
  readonly plainText: string;
  readonly attachments: readonly InboundMediaAttachment[];
  readonly customEmojis: readonly CustomEmojiItem[];
  readonly downloadMedia: (signal?: AbortSignal) => Promise<Buffer | undefined>;
  attachmentEnrichments: InboundAttachmentEnrichment[];
}

export interface InboundBestEffortEnrichTarget {
  readonly chatId: string;
  readonly messageId: string;
  readonly content: readonly RichTextNode[];
  readonly avatar?: InboundAvatarHint;
  readonly nativeWebPage?: NativeWebPageHint;
  linkPreviews: ChatLinkPreview[];
  /** Avatar enrichment outcome: `true` when ready to render for this chat, `false` when unavailable, failed, or timed out. */
  avatarReady?: boolean;
}

export interface InboundEnrichmentPipeline {
  /** Retriable errors propagate so callers can retry mandatory transforms (e.g. media-to-text); permanent failures degrade per-item or throw `NonRetriableEnrichmentError` to stop retries. */
  enrichRequired: (target: InboundRequiredEnrichTarget, signal?: AbortSignal) => Promise<void>;
  /** Thrown errors outside parent cancellation are logged and swallowed, keeping partial output on `target`. */
  enrichBestEffort: (target: InboundBestEffortEnrichTarget, signal?: AbortSignal) => Promise<void>;
  /** Enriches a standalone user or chat avatar under the avatar stage's timeout/concurrency budget. */
  enrichAvatar: (params: {
    chatId: string;
    avatar: InboundAvatarHint;
    signal?: AbortSignal;
  }) => Promise<boolean>;
  /** Builds a preview from a native web-page update arriving after initial ingress, for emitting a `message_enrich` event. */
  enrichLateWebPage: (params: {
    chatId: string;
    page: NativeWebPageData;
    signal?: AbortSignal;
  }) => Promise<ChatLinkPreview | null>;
}
