import { createHash } from 'node:crypto';

import type { ImageDetail, ImageMeta } from './content';
import type { ChatAttachmentType, ChatCustomEmoji } from './events';
import type { StickerMediaFormat } from './sticker-packs';

export interface MediaDescription {
  hash: string;
  altText: string;
}

export interface ProfileAvatar {
  photoId: string;
  thumbnailWebp: string;
  width: number;
  height: number;
}

export interface CustomEmojiMedia {
  customEmojiId: string;
  format: StickerMediaFormat;
  download: (signal?: AbortSignal) => Promise<Buffer>;
}

export type CustomEmojiAsset =
  | {
    readonly customEmojiId: string;
    readonly status: 'ready';
    readonly thumbnailWebp: string;
    readonly width: number;
    readonly height: number;
    readonly pack?: string;
    readonly packId?: string;
    readonly durationSec?: number;
    readonly frameTimestamps?: readonly number[];
  }
  | {
    readonly customEmojiId: string;
    readonly status: 'error';
    readonly pack?: string;
    readonly packId?: string;
    readonly error: string;
  };

export interface InboundMediaAttachment {
  readonly type: ChatAttachmentType;
  readonly mimeType?: string;
  readonly duration?: number;
  readonly emoji?: string;
  readonly isAnimatedSticker?: boolean;
  readonly isVideoSticker?: boolean;
  readonly stickerSetName?: string;
  readonly thumbnailHash?: string;
  readonly frameTimestamps?: readonly number[];
  readonly mediaError?: string;
}

export interface InboundAttachmentEnrichment {
  thumbnailHash?: string;
  frameTimestamps?: number[];
  mediaError?: string;
}

/** Content-addressed binary WebP thumbnail lookup by SHA-256 hex digest. */
export type MediaBlobLookup = (hash: string) => Buffer | null;

/** Content-addressed binary WebP thumbnail persister returning its SHA-256 hex digest. */
export type MediaBlobPersister = (dataWebp: Buffer) => string;

export type ImageDescriber = (params: {
  buffer: Buffer;
  detail?: ImageDetail;
  meta?: ImageMeta;
  signal?: AbortSignal;
}) => Promise<string>;

export interface MediaDescriber {
  enrichInboundMedia: (params: {
    chatId: string;
    attachments: readonly InboundMediaAttachment[];
    customEmojis: readonly ChatCustomEmoji[];
    caption: string;
    downloadMedia: (signal?: AbortSignal) => Promise<Buffer | undefined>;
    signal?: AbortSignal;
  }) => Promise<InboundAttachmentEnrichment[]>;
  describeImage: (params: {
    chatId: string;
    buffer: Buffer;
    detail?: ImageDetail;
    meta?: ImageMeta;
    signal?: AbortSignal;
  }) => Promise<string>;
}

export const imageCacheKey = (image: string | Buffer): string =>
  createHash('sha256')
    .update(typeof image === 'string' ? Buffer.from(image, 'base64') : image)
    .digest('hex');
