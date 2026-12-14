import { createHash } from 'node:crypto';

import type { ChatAttachmentType } from './events';

export interface MediaDescription {
  hash: string;
  altText: string;
  stickerSetName?: string;
}

export interface ProfileAvatar {
  photoId: string;
  thumbnailWebp: string;
  width: number;
  height: number;
}

export interface CustomEmojiMedia {
  customEmojiId: string;
  format: 'static' | 'animated' | 'video';
  download: (signal?: AbortSignal) => Promise<Buffer>;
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

export type ImageDescriber = (params: {
  buffer: Buffer;
  caption?: string;
  detail?: 'low' | 'high';
  signal?: AbortSignal;
}) => Promise<string>;

export interface MediaDescriber {
  enrichInboundMedia: (params: {
    chatId: string;
    attachments: readonly InboundMediaAttachment[];
    customEmojis: readonly CustomEmojiItem[];
    caption: string;
    downloadMedia: (signal?: AbortSignal) => Promise<Buffer | undefined>;
    signal?: AbortSignal;
  }) => Promise<InboundAttachmentEnrichment[]>;
  describeImage: (params: {
    chatId: string;
    buffer: Buffer;
    caption?: string;
    detail?: 'low' | 'high';
    signal?: AbortSignal;
  }) => Promise<string>;
}

export const emojiCacheKey = (customEmojiId: string): string => `emoji:${customEmojiId}`;

export const imageCacheKey = (image: string | Buffer): string =>
  createHash('sha256')
    .update(typeof image === 'string' ? Buffer.from(image, 'base64') : image)
    .digest('hex');
