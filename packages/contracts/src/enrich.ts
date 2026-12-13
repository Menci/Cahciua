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
  | { kind: 'pending'; webPageId: string; url?: string; waitForUpdate: (signal: AbortSignal) => Promise<NativeWebPageData | null> }
  | { kind: 'empty'; url?: string };

export interface InboundEnrichTarget {
  readonly chatId: string;
  readonly messageId: string;
  readonly content: readonly RichTextNode[];
  readonly plainText: string;
  readonly attachments: readonly InboundMediaAttachment[];
  readonly customEmojis: readonly CustomEmojiItem[];
  readonly downloadMedia: () => Promise<Buffer | undefined>;
  readonly nativeWebPage?: NativeWebPageHint;
  attachmentEnrichments: InboundAttachmentEnrichment[];
  linkPreviews: ChatLinkPreview[];
}

export interface InboundEnrichStage {
  readonly name: string;
  /**
   * - `required`: errors propagate so callers can retry without silently
   *   dropping mandatory transforms (e.g. media-to-text).
   * - `best-effort`: bounded by `timeoutMs`; timeouts or errors are logged and
   *   partial output is kept so slow external dependencies never stall ingress.
   */
  readonly mode: 'required' | 'best-effort';
  readonly timeoutMs?: number;
  enrich: (target: InboundEnrichTarget, signal: AbortSignal) => Promise<void>;
}

export interface InboundEnrichmentPipeline {
  /** Runs required stages (errors propagate for retry). */
  enrichRequired: (target: InboundEnrichTarget, signal?: AbortSignal) => Promise<void>;
  /** Runs best-effort stages with per-stage timeout budgets (never throws on stage failure). */
  enrichBestEffort: (target: InboundEnrichTarget, signal?: AbortSignal) => Promise<void>;
  /** Processes a late native web-page update (e.g. Telegram UpdateChannelWebPage) for async patch emission. */
  enrichLateWebPage?: (params: {
    chatId: string;
    messageId: string;
    page: NativeWebPageData;
  }) => Promise<ChatLinkPreview | null>;
}
