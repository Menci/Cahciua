import type { ChatLinkPreview, RichTextNode } from './events';
import type { CustomEmojiItem, InboundAttachmentEnrichment, InboundMediaAttachment } from './media';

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
  readonly nativeWebPage?: NativeWebPageHint;
  linkPreviews: ChatLinkPreview[];
}

export interface InboundEnrichmentPipeline {
  /** Errors propagate so callers can retry mandatory transforms (e.g. media-to-text). */
  enrichRequired: (target: InboundRequiredEnrichTarget, signal?: AbortSignal) => Promise<void>;
  /** Thrown errors outside parent cancellation are logged and swallowed, keeping partial output on `target`. */
  enrichBestEffort: (target: InboundBestEffortEnrichTarget, signal?: AbortSignal) => Promise<void>;
  /** Builds a preview from a native web-page update arriving after initial ingress, for emitting a `message_enrich` event. */
  enrichLateWebPage: (params: {
    chatId: string;
    page: NativeWebPageData;
    signal?: AbortSignal;
  }) => Promise<ChatLinkPreview | null>;
}
