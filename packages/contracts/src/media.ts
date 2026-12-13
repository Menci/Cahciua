import { createHash } from 'node:crypto';

import type { ChatAttachmentType } from './events';

export interface MediaDescription {
  hash: string;
  altText: string;
  stickerSetName?: string;
}

export interface CustomEmojiMedia {
  customEmojiId: string;
  format: 'static' | 'animated' | 'video';
  download: () => Promise<Buffer>;
}

export interface CustomEmojiItem {
  customEmojiId: string;
  fallbackEmoji: string;
  stickerSetName?: string;
}

export interface InboundMediaAttachment {
  readonly type: ChatAttachmentType;
  readonly mimeType?: string;
  readonly duration?: number;
  readonly emoji?: string;
  readonly isAnimatedSticker?: boolean;
  readonly isVideoSticker?: boolean;
  readonly stickerSetName?: string;
  readonly thumbnailWebp?: string;
  readonly animationHash?: string;
}

export interface InboundAttachmentEnrichment {
  thumbnailWebp?: string;
  animationHash?: string;
}

export interface MediaDescriber {
  enrichInboundMedia: (params: {
    chatId: string;
    attachments: readonly InboundMediaAttachment[];
    customEmojis: readonly CustomEmojiItem[];
    caption: string;
    downloadMedia: () => Promise<Buffer | undefined>;
  }) => Promise<InboundAttachmentEnrichment[]>;
  enrichImageBuffer: (params: {
    chatId: string;
    buffer: Buffer;
    caption?: string;
  }) => Promise<{ thumbnailWebp: string; width: number; height: number }>;
}

export const emojiCacheKey = (customEmojiId: string): string => `emoji:${customEmojiId}`;

export const imageCacheKey = (thumbnailWebp: string | Buffer): string =>
  createHash('sha256')
    .update(typeof thumbnailWebp === 'string' ? Buffer.from(thumbnailWebp, 'base64') : thumbnailWebp)
    .digest('hex');
