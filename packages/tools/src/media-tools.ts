import type { ToolDefinition } from '@cahciua/agent';
import { renderVisualXml, renderXmlParts } from '@cahciua/context';
import type { CustomEmojiLookup } from '@cahciua/context';
import { parseFileRef } from '@cahciua/contracts';
import type {
  ChatAttachment,
  ChatPlatform,
  EventStore,
  GeneratedImageStore,
  ImageDetail,
  ImageFrameStrip,
  ImageMeta,
  MediaBlobLookup,
  PreviewImageDownloader,
  RuntimeConfig,
  StickerPackControl,
} from '@cahciua/contracts';
import { deduplicateFramesWithTimestamps, extractFrames, resizeImageToWebp, stitchFrameStrip } from '@cahciua/media';
import { ExecaError, execa } from 'execa';
import * as v from 'valibot';

import { createWorkspaceFileReader } from './runtime-file';

const DOWNLOAD_MAX_TIMEOUT_MS = 5 * 60 * 1_000;
const WRITE_TIMEOUT_MS = 60_000;
const READ_IMAGE_LOW_EDGE = 512;
const READ_IMAGE_HIGH_EDGE = 1024;
const READ_STRIP_HIGH_FRAME_EDGE = 384;
const READ_STRIP_LOW_FRAME_EDGE = 200;

export interface MediaToolsDeps {
  readonly chatId: string;
  readonly platform: ChatPlatform;
  readonly eventStore: EventStore;
  readonly runtime: RuntimeConfig;
  readonly lookupCustomEmoji: CustomEmojiLookup;
  readonly lookupMediaBlob: MediaBlobLookup;
  readonly downloadPreviewImage?: PreviewImageDownloader;
  readonly generatedImages?: GeneratedImageStore;
  readonly stickerPacks?: StickerPackControl;
}

export interface DownloadedVisual {
  readonly buffer: Buffer;
  readonly meta: ImageMeta;
  readonly mimeType?: string;
  readonly fileName?: string;
  readonly isAnimatedFormat?: {
    readonly type: 'animation' | 'sticker';
    readonly isAnimatedSticker?: boolean;
    readonly isVideoSticker?: boolean;
    readonly mimeType?: string;
    readonly duration?: number;
  };
}

export const mimeTypeToExtension = (mimeType: string | undefined): string => {
  const lower = mimeType?.toLowerCase();
  if (lower === 'image/jpeg' || lower === 'image/jpg') return 'jpg';
  if (lower === 'image/webp') return 'webp';
  if (lower === 'image/gif') return 'gif';
  if (lower === 'application/x-tgsticker') return 'tgs';
  if (lower === 'video/webm') return 'webm';
  return 'png';
};

export const extractStaticImageBuffer = async (
  downloaded: DownloadedVisual,
  signal?: AbortSignal,
): Promise<Buffer> => {
  if (!downloaded.isAnimatedFormat) return downloaded.buffer;
  const extracted = await extractFrames(downloaded.buffer, downloaded.isAnimatedFormat, 3, signal);
  const middle = extracted.frames[Math.floor(extracted.frames.length / 2)];
  if (!middle)
    throw new Error('Failed to extract a still frame from animated media.');
  return middle;
};

const isAnimatedAttachment = (att: ChatAttachment): boolean =>
  att.type === 'animation'
  || (att.type === 'sticker' && (
    att.mimeType === 'application/x-tgsticker'
    || att.mimeType === 'video/webm'
    || Boolean(att.frameTimestamps && att.frameTimestamps.length > 1)
  ));

export const downloadByFileId = async (
  deps: MediaToolsDeps,
  fileId: string,
  signal?: AbortSignal,
): Promise<DownloadedVisual> => {
  const ref = parseFileRef(fileId);
  if (!ref)
    throw new Error(`Invalid file_id "${fileId}". Expected "<msgId>:<idx>", "<msgId>:lp:<idx>", "generated:<id>", "sticker:<pack_id>:<idx>", "user-avatar:<uid>:<photoId>", "chat-avatar:<chatId>:<photoId>", or "custom-emoji:<id>".`);

  switch (ref.kind) {
  case 'attachment': {
    const attachments = deps.eventStore.loadMessageAttachments(ref.messageId);
    const att = attachments?.[ref.index];
    if (!att) throw new Error(`No attachment found for "${fileId}".`);
    const buffer = await deps.platform.downloadMessageMedia(deps.chatId, ref.messageId, ref.index);
    if (!buffer) throw new Error(`Attachment "${fileId}" is no longer available to download.`);

    const meta: ImageMeta = att.type === 'sticker'
      ? {
          kind: 'sticker',
          ...(att.stickerSetName ? { pack: att.stickerSetName } : {}),
          ...(att.stickerSetShortName ? { packId: att.stickerSetShortName } : {}),
          ...(att.emoji ? { emoji: att.emoji } : {}),
        }
      : att.type === 'animation'
        ? { kind: 'animation' }
        : { kind: 'photo' };

    const animated = isAnimatedAttachment(att)
      ? {
          type: att.type as 'animation' | 'sticker',
          isAnimatedSticker: att.mimeType === 'application/x-tgsticker',
          isVideoSticker: att.mimeType === 'video/webm',
          mimeType: att.mimeType,
          duration: att.duration,
        }
      : undefined;

    return {
      buffer,
      meta,
      ...(att.mimeType ? { mimeType: att.mimeType } : {}),
      ...(att.fileName ? { fileName: att.fileName } : {}),
      ...(animated ? { isAnimatedFormat: animated } : {}),
    };
  }

  case 'link_preview': {
    const previews = deps.eventStore.loadMessageLinkPreviews(ref.messageId);
    const lp = previews?.[ref.index];
    if (!lp?.image) throw new Error(`No link preview image found for "${fileId}".`);

    let buffer: Buffer | undefined;
    if (lp.image.fromPlatformWebPage && deps.platform.downloadWebPagePhoto) {
      buffer = await deps.platform.downloadWebPagePhoto(deps.chatId, ref.messageId);
    } else if (lp.image.imageUrl && deps.downloadPreviewImage) {
      buffer = await deps.downloadPreviewImage(lp.image.imageUrl, lp.resolvedUrl ?? lp.url, signal);
    } else if (lp.image.thumbnailHash) {
      buffer = deps.lookupMediaBlob(lp.image.thumbnailHash) ?? undefined;
    }
    if (!buffer) throw new Error(`Link preview image "${fileId}" is unavailable.`);

    return { buffer, meta: { kind: 'link_preview' } };
  }

  case 'user_avatar': {
    if (!deps.platform.downloadUserAvatar)
      throw new Error('Platform does not support downloading user avatars.');
    const buffer = await deps.platform.downloadUserAvatar(ref.userId, ref.photoId);
    if (!buffer) throw new Error(`User avatar "${fileId}" is unavailable.`);
    return { buffer, meta: { kind: 'avatar' } };
  }

  case 'chat_avatar': {
    if (ref.chatId !== deps.chatId)
      throw new Error(`Chat avatar "${fileId}" does not belong to this chat.`);
    if (!deps.platform.downloadChatAvatar)
      throw new Error('Platform does not support downloading chat avatars.');
    const buffer = await deps.platform.downloadChatAvatar(ref.chatId, ref.photoId);
    if (!buffer) throw new Error(`Chat avatar "${fileId}" is unavailable.`);
    return { buffer, meta: { kind: 'avatar' } };
  }

  case 'custom_emoji': {
    if (!deps.platform.getCustomEmojiInfo)
      throw new Error('Platform does not support downloading custom emojis.');
    const [info] = await deps.platform.getCustomEmojiInfo([ref.customEmojiId]);
    if (!info) throw new Error(`Custom emoji "${fileId}" was not found.`);
    const buffer = await info.download(signal);
    const cached = deps.lookupCustomEmoji(ref.customEmojiId);
    return {
      buffer,
      meta: {
        kind: 'custom_emoji',
        ...(cached?.pack ? { pack: cached.pack } : {}),
        ...(cached?.packId ? { packId: cached.packId } : {}),
      },
      ...(info.format !== 'static'
        ? {
            isAnimatedFormat: {
              type: 'sticker' as const,
              isAnimatedSticker: info.format === 'animated',
              isVideoSticker: info.format === 'video',
            },
          }
        : {}),
    };
  }

  case 'generated_image': {
    if (!deps.generatedImages)
      throw new Error(`Generated image "${fileId}" is unavailable in this context.`);
    const stored = deps.generatedImages.load(ref.id);
    if (!stored)
      throw new Error(`Generated image "${fileId}" was not found in this chat.`);
    const ext = mimeTypeToExtension(stored.mimeType);
    return {
      buffer: stored.data,
      meta: { kind: 'photo' },
      mimeType: stored.mimeType,
      fileName: `generated-${stored.id}.${ext}`,
    };
  }

  case 'sticker_pack_sheet':
    throw new Error(`Use \`view_sticker_pack(pack_id="${ref.packId}", page=${ref.page})\` to inspect sticker pack contact sheets.`);

  case 'sticker_pack_item': {
    if (!deps.stickerPacks || !deps.platform.downloadPackSticker)
      throw new Error(`Use \`view_sticker_pack(pack_id="${ref.packId}")\` to inspect pack stickers or \`send_message(sticker="${fileId}")\` to send.`);
    const resolved = await deps.stickerPacks.resolvePackSticker(ref.packId, ref.index, signal);
    const buffer = await deps.platform.downloadPackSticker(resolved.packId, resolved.sticker.documentId, signal);
    if (!buffer)
      throw new Error(`Sticker "${fileId}" could not be downloaded from pack "${resolved.packId}".`);
    const mimeType = resolved.sticker.format === 'animated'
      ? 'application/x-tgsticker'
      : resolved.sticker.format === 'video'
        ? 'video/webm'
        : 'image/webp';
    return {
      buffer,
      meta: {
        kind: 'sticker',
        pack: resolved.title,
        packId: resolved.packId,
        ...(resolved.sticker.emoji ? { emoji: resolved.sticker.emoji } : {}),
      },
      mimeType,
      fileName: `${resolved.packId}-${resolved.sticker.index}.${mimeTypeToExtension(mimeType)}`,
      ...(resolved.sticker.format !== 'static'
        ? {
            isAnimatedFormat: {
              type: 'sticker' as const,
              isAnimatedSticker: resolved.sticker.format === 'animated',
              isVideoSticker: resolved.sticker.format === 'video',
              mimeType,
              ...(resolved.sticker.durationSec !== undefined ? { duration: resolved.sticker.durationSec } : {}),
            },
          }
        : {}),
    };
  }
  }
};

const DownloadFileSchema = v.object({
  file_id: v.pipe(
    v.string(),
    v.minLength(1),
    v.description('The `file-id` of an `<attachment>` or `<image>` element (including `generated:<id>`, link previews, avatars, custom emojis, and pack stickers).'),
  ),
  path: v.pipe(
    v.string(),
    v.minLength(1),
    v.description('Destination file path in the workspace.'),
  ),
});

export const createDownloadFileTool = (deps: MediaToolsDeps): ToolDefinition => ({
  name: 'download_file',
  description: 'Download a file attachment or media item from the chat into the workspace.',
  schema: DownloadFileSchema,
  meta: {
    concurrency: 'parallel',
    recordEvent: true,
    truncateOutput: false,
  },
  execute: async (input, ctx) => {
    const { file_id, path } = input as v.InferOutput<typeof DownloadFileSchema>;
    const signal = ctx.signal
      ? AbortSignal.any([ctx.signal, AbortSignal.timeout(DOWNLOAD_MAX_TIMEOUT_MS)])
      : AbortSignal.timeout(DOWNLOAD_MAX_TIMEOUT_MS);
    const { buffer } = await downloadByFileId(deps, file_id, signal);

    if (buffer.length > deps.runtime.writeFileSizeLimit) {
      return {
        content: JSON.stringify({
          error: `File too large: ${buffer.length} bytes exceeds limit of ${deps.runtime.writeFileSizeLimit} bytes.`,
        }),
      };
    }

    const writeCmd = deps.runtime.writeFile;
    try {
      await execa(writeCmd[0]!, [...writeCmd.slice(1), path], {
        input: buffer,
        timeout: WRITE_TIMEOUT_MS,
        maxBuffer: 1024,
        cancelSignal: signal,
      });
    } catch (error) {
      const stderr = error instanceof ExecaError && typeof error.stderr === 'string' ? error.stderr : '';
      const detail = stderr !== '' ? stderr : (error instanceof Error ? error.message : String(error));
      throw new Error(`Failed to write file: ${detail}`, { cause: error });
    }

    return { content: JSON.stringify({ ok: true, path, size: buffer.length }) };
  },
});

const ReadImageSchema = v.object({
  file_id: v.optional(v.pipe(
    v.string(),
    v.minLength(1),
    v.description('The `file-id` of an in-chat image, `generated:<id>`, sticker, animation, avatar, link preview image, or custom emoji.'),
  )),
  path: v.optional(v.pipe(
    v.string(),
    v.minLength(1),
    v.description('Workspace path of a local image file to inspect.'),
  )),
  detail: v.optional(v.pipe(
    v.picklist(['low', 'high']),
    v.description('Resolution detail (`high` = 1024px, default `high`).'),
  )),
});

export const createReadImageTool = (deps: MediaToolsDeps): ToolDefinition => {
  const readWorkspaceFile = createWorkspaceFileReader(deps.runtime);

  return {
    name: 'read_image',
    description: 'Inspect an image, sticker, animation, avatar, or local image file at full context resolution.',
    schema: ReadImageSchema,
    meta: { concurrency: 'parallel', recordEvent: true, truncateOutput: false },
    execute: async (input, ctx) => {
      const { file_id, path, detail: rawDetail } = input as v.InferOutput<typeof ReadImageSchema>;
      if ((file_id === undefined && path === undefined) || (file_id !== undefined && path !== undefined))
        return { content: JSON.stringify({ error: 'Provide exactly one of `file_id` or `path`.' }) };

      const detail: ImageDetail = rawDetail ?? 'high';
      const maxEdge = detail === 'high' ? READ_IMAGE_HIGH_EDGE : READ_IMAGE_LOW_EDGE;

      let downloaded: DownloadedVisual;
      if (file_id !== undefined) {
        downloaded = await downloadByFileId(deps, file_id, ctx.signal);
      } else {
        const buffer = await readWorkspaceFile(path!, ctx.signal);
        downloaded = { buffer, meta: { kind: 'photo' } };
      }

      let webpBuffer: Buffer;
      let width: number | undefined;
      let height: number | undefined;
      let finalMeta: ImageMeta = downloaded.meta;

      if (downloaded.isAnimatedFormat) {
        const extracted = await extractFrames(downloaded.buffer, downloaded.isAnimatedFormat, 5, ctx.signal);
        const unique = deduplicateFramesWithTimestamps(extracted.frames, extracted.frameTimestamps);
        const strip = await stitchFrameStrip(unique.frames, {
          frameMaxEdge: detail === 'high' ? READ_STRIP_HIGH_FRAME_EDGE : READ_STRIP_LOW_FRAME_EDGE,
        });
        webpBuffer = strip.data;
        width = strip.width;
        height = strip.height;
        const frameStrip: ImageFrameStrip | undefined = unique.frames.length > 1 && unique.frameTimestamps
          ? {
              timestampsSec: unique.frameTimestamps,
              ...(downloaded.isAnimatedFormat.duration !== undefined
                ? { durationSec: downloaded.isAnimatedFormat.duration }
                : {}),
            }
          : undefined;
        if (frameStrip && (finalMeta.kind === 'sticker' || finalMeta.kind === 'animation' || finalMeta.kind === 'custom_emoji'))
          finalMeta = { ...finalMeta, strip: frameStrip };
      } else {
        const resized = await resizeImageToWebp(downloaded.buffer, { maxEdge, quality: 85 });
        width = resized.width;
        height = resized.height;
        webpBuffer = resized.data;
      }

      const size = width != null && height != null ? `${width}x${height}` : undefined;
      const visualEl = renderVisualXml({
        ref: file_id !== undefined
          ? { fileId: file_id, ...(size ? { size } : {}), detail }
          : { path: path!, ...(size ? { size } : {}), detail },
        status: 'image',
        data: webpBuffer,
        mimeType: 'image/webp',
        meta: finalMeta,
      });

      return { content: renderXmlParts(visualEl) };
    },
  };
};
