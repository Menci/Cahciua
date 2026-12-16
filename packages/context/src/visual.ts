import { formatFileRef } from '@cahciua/contracts';
import type {
  ChatAttachment,
  ChatCustomEmoji,
  ChatLinkPreview,
  CustomEmojiAsset,
  ImageDetail,
  ImageFrameStrip,
  ImageMeta,
  MediaBlobLookup,
} from '@cahciua/contracts';

import type { TimelineLinkPreview } from './timeline-types';
import { el } from './xml';
import type { XmlAttrs, XmlChild, XmlElement } from './xml';

/** Lookup for locally cached custom emoji thumbnails / frame strips (symmetric with `lookupAvatar`). */
export type CustomEmojiLookup = (customEmojiId: string) => CustomEmojiAsset | null;

export type VisualRef =
  | { readonly fileId: string; readonly size?: string; readonly detail?: ImageDetail }
  | { readonly path: string; readonly size?: string; readonly detail?: ImageDetail };

export type VisualMedia =
  | {
    readonly ref: VisualRef;
    readonly status: 'image';
    readonly data: Buffer;
    readonly mimeType: string;
    readonly meta: ImageMeta;
  }
  | {
    readonly ref: VisualRef;
    readonly status: 'error';
    readonly error: string;
    readonly meta: ImageMeta;
  };

const LINK_PREVIEW_TITLE_MAX_CHARS = 150;
const LINK_PREVIEW_DESC_MAX_CHARS = 350;
const graphemeSegmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });

export const nonEmpty = (value?: string): string | undefined =>
  value !== undefined && value !== '' ? value : undefined;

export const safePrefix = (text: string, maxLen: number): string => {
  const end = Math.floor(maxLen);
  if (end <= 0) return '';
  if (text.length <= end) return text;
  return text.slice(0, graphemeSegmenter.segment(text).containing(end)!.index);
};

const truncatePlain = (text: string, max: number): string =>
  text.length <= max ? text : `${safePrefix(text, max)}…`;

const formatSize = (width?: number, height?: number): string | undefined =>
  width != null && height != null ? `${width}x${height}` : undefined;

const formatFrameTimestamps = (timestamps?: readonly number[]): string | undefined =>
  timestamps && timestamps.length > 1
    ? timestamps.map(t => `${t.toFixed(1)}s`).join(', ')
    : undefined;

const formatDuration = (durationSec?: number): string | undefined =>
  durationSec !== undefined && durationSec > 0
    ? `${Number.isInteger(durationSec) ? durationSec : durationSec.toFixed(1)}s`
    : undefined;

/**
 * Single closed visual-media XML builder shared by timeline rendering,
 * `read_old_messages`, and `read_image`. Builds the semantic container
 * (`<sticker>`, `<animation>`, `<custom-emoji>`, `<avatar>`, or bare `<image>`)
 * together with the inner `ImageContentPart` carrying typed `ImageMeta` (or
 * explicit `[...]` error text when unavailable).
 */
export const renderVisualXml = (media: VisualMedia): XmlElement => {
  const strip: ImageFrameStrip | undefined = 'strip' in media.meta ? media.meta.strip : undefined;
  const imgAttrs: XmlAttrs = {
    ...('fileId' in media.ref ? { 'file-id': media.ref.fileId } : { path: media.ref.path }),
    size: media.ref.size,
    detail: media.ref.detail,
    duration: formatDuration(strip?.durationSec),
    frames: formatFrameTimestamps(strip?.timestampsSec),
  };

  const imgChild: XmlChild = media.status === 'image'
    ? {
        kind: 'image',
        data: media.data,
        mimeType: media.mimeType,
        ...(media.ref.detail ? { detail: media.ref.detail } : {}),
        meta: media.meta,
      }
    : `[${media.error}]`;

  const imgElement = el('image', imgAttrs, imgChild);

  switch (media.meta.kind) {
  case 'photo':
  case 'link_preview':
    return imgElement;
  case 'sticker':
    return el('sticker', {
      pack: nonEmpty(media.meta.pack),
      'pack-id': nonEmpty(media.meta.packId),
      emoji: nonEmpty(media.meta.emoji),
    }, imgElement);
  case 'animation':
    return el('animation', null, imgElement);
  case 'custom_emoji':
    return el('custom-emoji', {
      pack: nonEmpty(media.meta.pack),
      'pack-id': nonEmpty(media.meta.packId),
      emoji: nonEmpty(media.meta.emoji),
    }, imgElement);
  case 'avatar':
    return el('avatar', null, imgElement);
  case 'sticker_pack':
    return el('sticker-pack', {
      id: media.meta.packId,
      title: media.meta.title,
      page: media.meta.page,
      pages: media.meta.pageCount,
      stickers: media.meta.stickerNumbers.map(n => `#${n}`).join(', '),
    }, imgElement, { block: true });
  }
};

export const renderCustomEmojiXml = (
  emoji: ChatCustomEmoji,
  lookupCustomEmoji: CustomEmojiLookup,
): XmlElement => {
  const fileId = formatFileRef({ kind: 'custom_emoji', customEmojiId: emoji.id });
  const asset = lookupCustomEmoji(emoji.id);
  const pack = nonEmpty(emoji.pack) ?? (asset ? nonEmpty(asset.pack) : undefined);
  const packId = nonEmpty(emoji.packId) ?? (asset ? nonEmpty(asset.packId) : undefined);

  if (asset?.status === 'ready') {
    const strip: ImageFrameStrip | undefined = asset.frameTimestamps && asset.frameTimestamps.length > 1
      ? {
          timestampsSec: asset.frameTimestamps,
          ...(asset.durationSec !== undefined ? { durationSec: asset.durationSec } : {}),
        }
      : undefined;
    return renderVisualXml({
      ref: { fileId, size: formatSize(asset.width, asset.height) },
      status: 'image',
      data: Buffer.from(asset.thumbnailWebp, 'base64'),
      mimeType: 'image/webp',
      meta: {
        kind: 'custom_emoji',
        ...(pack ? { pack } : {}),
        ...(packId ? { packId } : {}),
        ...(nonEmpty(emoji.fallback) ? { emoji: emoji.fallback } : {}),
        ...(strip ? { strip } : {}),
      },
    });
  }

  return renderVisualXml({
    ref: { fileId },
    status: 'error',
    error: asset?.status === 'error' ? `image unavailable: ${asset.error}` : 'image unavailable',
    meta: {
      kind: 'custom_emoji',
      ...(pack ? { pack } : {}),
      ...(packId ? { packId } : {}),
      ...(nonEmpty(emoji.fallback) ? { emoji: emoji.fallback } : {}),
    },
  });
};

export const renderAttachmentXml = (
  att: ChatAttachment,
  messageId: string,
  index: number,
  lookupMediaBlob: MediaBlobLookup,
  caption?: string,
): XmlElement => {
  const fileId = formatFileRef({ kind: 'attachment', messageId, index });
  const size = formatSize(att.width, att.height);
  const strip: ImageFrameStrip | undefined = att.frameTimestamps && att.frameTimestamps.length > 1
    ? {
        timestampsSec: att.frameTimestamps,
        ...(att.duration !== undefined ? { durationSec: att.duration } : {}),
      }
    : att.duration !== undefined && att.type === 'animation'
      ? { timestampsSec: [], durationSec: att.duration }
      : undefined;

  if (att.type === 'photo' || att.type === 'sticker' || att.type === 'animation') {
    const meta: ImageMeta = att.type === 'photo'
      ? { kind: 'photo', ...(caption ? { caption } : {}) }
      : att.type === 'sticker'
        ? {
            kind: 'sticker',
            ...(nonEmpty(att.stickerSetName) ? { pack: att.stickerSetName } : {}),
            ...(nonEmpty(att.stickerSetShortName) ? { packId: att.stickerSetShortName } : {}),
            ...(nonEmpty(att.emoji) ? { emoji: att.emoji } : {}),
            ...(strip ? { strip } : {}),
            ...(caption ? { caption } : {}),
          }
        : {
            kind: 'animation',
            ...(strip ? { strip } : {}),
            ...(caption ? { caption } : {}),
          };

    const blob = att.thumbnailHash ? lookupMediaBlob(att.thumbnailHash) : null;
    if (blob) {
      return renderVisualXml({
        ref: { fileId, size },
        status: 'image',
        data: blob,
        mimeType: 'image/webp',
        meta,
      });
    }

    const prefix = att.type === 'animation' ? 'frames unavailable' : 'thumbnail unavailable';
    return renderVisualXml({
      ref: { fileId, size },
      status: 'error',
      error: att.mediaError ? `${prefix}: ${att.mediaError}` : prefix,
      meta,
    });
  }

  // Opaque non-visual media/files (`video`, `video_note`, `audio`, `voice`, `document`):
  // bytes are not inlined into context; the agent can fetch them on demand via `download_file`.
  return el('attachment', {
    type: att.type,
    name: nonEmpty(att.fileName),
    mime: nonEmpty(att.mimeType),
    size,
    duration: formatDuration(att.duration),
    'file-id': fileId,
  });
};

export const renderLinkPreviewXml = (
  entry: TimelineLinkPreview,
  messageId: string,
  lookupMediaBlob: MediaBlobLookup,
): XmlElement => {
  const lp: ChatLinkPreview = entry.preview;
  const rawTitle = nonEmpty(lp.title);
  const title = rawTitle ? truncatePlain(rawTitle, LINK_PREVIEW_TITLE_MAX_CHARS) : undefined;
  const rawDesc = nonEmpty(lp.description);
  const desc = rawDesc ? truncatePlain(rawDesc, LINK_PREVIEW_DESC_MAX_CHARS) : undefined;
  const rawAuthor = nonEmpty(lp.author);
  const author = rawAuthor && !title?.includes(rawAuthor) ? rawAuthor : undefined;

  let imageNode: XmlElement | undefined;
  if (lp.image) {
    const fileId = formatFileRef({ kind: 'link_preview', messageId, index: entry.index });
    const size = formatSize(lp.image.width, lp.image.height);
    const meta: ImageMeta = {
      kind: 'link_preview',
      ...(title ? { title } : {}),
      ...(desc ? { description: desc } : {}),
    };
    const blob = lp.image.thumbnailHash ? lookupMediaBlob(lp.image.thumbnailHash) : null;
    imageNode = blob
      ? renderVisualXml({
          ref: { fileId, size },
          status: 'image',
          data: blob,
          mimeType: 'image/webp',
          meta,
        })
      : renderVisualXml({
          ref: { fileId, size },
          status: 'error',
          error: lp.image.mediaError ? `thumbnail unavailable: ${lp.image.mediaError}` : 'thumbnail unavailable',
          meta,
        });
  }

  const attrs: XmlAttrs = {
    url: lp.url,
    'resolved-url': nonEmpty(lp.resolvedUrl),
    site: nonEmpty(lp.siteName),
    author,
    title,
  };

  if (imageNode)
    return el('link-preview', attrs, [desc, imageNode], { block: true });
  return el('link-preview', attrs, desc);
};

export const renderAvatarXml = (params: {
  fileId: string;
  avatar: { thumbnailWebp: string; width: number; height: number } | null;
  subject?: string;
}): XmlElement =>
  params.avatar
    ? renderVisualXml({
        ref: { fileId: params.fileId, size: formatSize(params.avatar.width, params.avatar.height) },
        status: 'image',
        data: Buffer.from(params.avatar.thumbnailWebp, 'base64'),
        mimeType: 'image/webp',
        meta: { kind: 'avatar', ...(params.subject ? { subject: params.subject } : {}) },
      })
    : renderVisualXml({
        ref: { fileId: params.fileId },
        status: 'error',
        error: 'avatar unavailable',
        meta: { kind: 'avatar', ...(params.subject ? { subject: params.subject } : {}) },
      });
