import { Api } from 'teleproto';

import type { Attachment } from './types';

export const documentAttribute = <T extends Api.TypeDocumentAttribute>(
  document: Api.Document,
  type: new (...args: never[]) => T,
): T | undefined =>
  document.attributes.find((attribute): attribute is T => attribute instanceof type);

export type DocumentAttachmentType = Exclude<Attachment['type'], 'photo'>;

export const classifyDocument = (
  document: Api.Document,
  flags?: { readonly voice?: boolean; readonly round?: boolean },
): DocumentAttachmentType => {
  if (flags?.voice) return 'voice';
  if (flags?.round) return 'video_note';
  if (documentAttribute(document, Api.DocumentAttributeSticker) || documentAttribute(document, Api.DocumentAttributeCustomEmoji))
    return 'sticker';
  if (documentAttribute(document, Api.DocumentAttributeAnimated))
    return 'animation';
  const audio = documentAttribute(document, Api.DocumentAttributeAudio);
  if (audio) return audio.voice ? 'voice' : 'audio';
  const video = documentAttribute(document, Api.DocumentAttributeVideo);
  if (video) return video.roundMessage ? 'video_note' : 'video';
  return 'document';
};

export const apiPhotoToAttachment = (photo: Api.Photo): Attachment => {
  const sizes = photo.sizes.filter(
    (size): size is Api.PhotoSize | Api.PhotoSizeProgressive =>
      size instanceof Api.PhotoSize || size instanceof Api.PhotoSizeProgressive,
  );
  const largest = sizes.sort((a, b) => b.w * b.h - a.w * a.h)[0];
  return {
    type: 'photo',
    ...(largest ? { width: largest.w, height: largest.h } : {}),
  };
};

export interface DocumentAttachmentOptions {
  readonly voice?: boolean;
  readonly round?: boolean;
  /** Used for `RichMessage` media blocks whose `Document` lacks an explicit attribute (e.g. `TextImage`, `PageBlockVideo`). */
  readonly fallbackType?: Attachment['type'];
  readonly width?: number;
  readonly height?: number;
}

export const apiDocumentToAttachment = (
  document: Api.Document,
  opts?: DocumentAttachmentOptions,
): Attachment => {
  const fileName = documentAttribute(document, Api.DocumentAttributeFilename)?.fileName;
  const mimeType = document.mimeType === '' ? undefined : document.mimeType;
  const base = {
    ...(fileName !== undefined ? { fileName } : {}),
    ...(mimeType !== undefined ? { mimeType } : {}),
  };
  const classified = classifyDocument(document, opts);
  const type: Attachment['type'] = classified === 'document' && opts?.fallbackType !== undefined
    ? opts.fallbackType
    : classified;

  switch (type) {
  case 'photo': {
    const imgSize = documentAttribute(document, Api.DocumentAttributeImageSize);
    const width = imgSize?.w ?? (opts?.width && opts.width > 0 ? opts.width : undefined);
    const height = imgSize?.h ?? (opts?.height && opts.height > 0 ? opts.height : undefined);
    return {
      type: 'photo',
      documentId: String(document.id),
      ...(width !== undefined && height !== undefined ? { width, height } : {}),
      ...base,
    };
  }
  case 'voice': {
    const audio = documentAttribute(document, Api.DocumentAttributeAudio);
    return {
      type,
      ...(audio ? { duration: Math.round(audio.duration) } : {}),
      ...base,
    };
  }
  case 'video_note': {
    const video = documentAttribute(document, Api.DocumentAttributeVideo);
    return {
      type,
      ...(video ? { width: video.w, height: video.h, duration: Math.round(video.duration) } : {}),
      ...base,
    };
  }
  case 'sticker': {
    const sticker = documentAttribute(document, Api.DocumentAttributeSticker);
    const customEmoji = documentAttribute(document, Api.DocumentAttributeCustomEmoji);
    const video = documentAttribute(document, Api.DocumentAttributeVideo);
    const size = video ?? documentAttribute(document, Api.DocumentAttributeImageSize);
    const stickerSet = sticker?.stickerset ?? customEmoji?.stickerset;
    return {
      type,
      documentId: String(document.id),
      ...(size ? { width: size.w, height: size.h } : {}),
      ...(video ? { duration: Math.round(video.duration) } : {}),
      ...(sticker?.alt || customEmoji?.alt ? { emoji: sticker?.alt ?? customEmoji?.alt } : {}),
      isAnimatedSticker: mimeType === 'application/x-tgsticker',
      isVideoSticker: mimeType === 'video/webm',
      ...(stickerSet instanceof Api.InputStickerSetID
        ? { stickerSetId: String(stickerSet.id), stickerSetAccessHash: String(stickerSet.accessHash) }
        : stickerSet instanceof Api.InputStickerSetShortName
          ? { stickerSetShortName: stickerSet.shortName }
          : {}),
      ...base,
    };
  }
  case 'animation': {
    const video = documentAttribute(document, Api.DocumentAttributeVideo);
    return {
      type,
      documentId: String(document.id),
      ...(video ? { width: video.w, height: video.h, duration: Math.round(video.duration) } : {}),
      ...base,
    };
  }
  case 'audio': {
    const audio = documentAttribute(document, Api.DocumentAttributeAudio);
    return {
      type,
      ...(audio ? { duration: Math.round(audio.duration) } : {}),
      ...base,
    };
  }
  case 'video': {
    const video = documentAttribute(document, Api.DocumentAttributeVideo);
    return {
      type,
      ...(video ? { width: video.w, height: video.h, duration: Math.round(video.duration) } : {}),
      ...base,
    };
  }
  case 'document':
    return { type, ...base };
  }
};
