import type { ChatLinkPreview } from '@cahciua/contracts';

export const createAttachmentDownloader = (deps: {
  chatId: string;
  loadMessageAttachments: (chatId: string, messageId: string) => unknown[] | undefined;
  downloadMessageMedia: (chatId: string, messageId: string) => Promise<Buffer | undefined>;
  loadMessageLinkPreviews?: (chatId: string, messageId: string) => ChatLinkPreview[] | undefined;
  downloadWebPagePhoto?: (chatId: string, messageId: string) => Promise<Buffer | undefined>;
  downloadPreviewImage?: (imageUrl: string, referer?: string) => Promise<Buffer>;
}): (fileId: string) => Promise<Buffer> =>
  async (fileId: string): Promise<Buffer> => {
    const lpMatch = /^([^:]+):lp:(\d+)$/.exec(fileId);
    if (lpMatch) {
      const messageId = lpMatch[1]!;
      const previewIndex = parseInt(lpMatch[2]!, 10);
      const previews = deps.loadMessageLinkPreviews?.(deps.chatId, messageId);
      const preview = previews?.[previewIndex];
      if (!preview?.image)
        throw new Error(`No link preview image found for ${fileId}.`);
      if (preview.image.fromPlatformWebPage) {
        const buffer = await deps.downloadWebPagePhoto?.(deps.chatId, messageId);
        if (!buffer) throw new Error(`Failed to download Telegram web page preview photo for ${fileId}.`);
        return buffer;
      }
      if (preview.image.imageUrl && deps.downloadPreviewImage)
        return await deps.downloadPreviewImage(preview.image.imageUrl, preview.resolvedUrl ?? preview.url);
      throw new Error(`Link preview image for ${fileId} has no downloadable source.`);
    }

    const colonIdx = fileId.lastIndexOf(':');
    if (colonIdx < 0) throw new Error('Invalid file_id format. Expected "messageId:index".');

    const messageId = fileId.slice(0, colonIdx);
    const attachmentIndex = parseInt(fileId.slice(colonIdx + 1), 10);
    if (!messageId || isNaN(attachmentIndex) || attachmentIndex < 0)
      throw new Error('Invalid file_id: messageId or index is not valid.');

    const attachments = deps.loadMessageAttachments(deps.chatId, messageId);
    if (!attachments || attachments.length === 0)
      throw new Error(`No attachments found for message ${messageId}.`);
    if (attachments.length !== 1 || attachmentIndex !== 0)
      throw new Error('Telegram messages must expose exactly one downloadable attachment at index 0');

    const buffer = await deps.downloadMessageMedia(deps.chatId, messageId);
    if (!buffer)
      throw new Error('Failed to download file from Telegram.');

    return buffer;
  };
