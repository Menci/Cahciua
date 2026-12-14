import type { ChatLinkPreview } from '@cahciua/contracts';

export const createAttachmentDownloader = (deps: {
  chatId: string;
  loadMessageAttachments: (messageId: string) => unknown[] | undefined;
  downloadMessageMedia: (messageId: string) => Promise<Buffer | undefined>;
  loadMessageLinkPreviews: (messageId: string) => ChatLinkPreview[] | undefined;
  downloadWebPagePhoto: (messageId: string) => Promise<Buffer | undefined>;
  downloadPreviewImage: (imageUrl: string, referer?: string) => Promise<Buffer>;
  downloadUserAvatar?: (userId: string, photoId: string) => Promise<Buffer | undefined>;
  downloadChatAvatar?: (photoId: string) => Promise<Buffer | undefined>;
}): (fileId: string) => Promise<Buffer> =>
  async (fileId: string): Promise<Buffer> => {
    if (fileId.startsWith('chat-avatar:')) {
      const chatAvatarMatch = /^chat-avatar:([^:]+):([^:]+)$/.exec(fileId);
      if (!chatAvatarMatch)
        throw new Error(`Invalid chat avatar file_id "${fileId}". Expected "chat-avatar:chatId:photoId".`);
      const targetChatId = chatAvatarMatch[1]!;
      const photoId = chatAvatarMatch[2]!;
      if (targetChatId !== deps.chatId)
        throw new Error(`Chat avatar ${fileId} does not belong to chat ${deps.chatId}.`);
      if (!deps.downloadChatAvatar)
        throw new Error(`Chat avatar downloads are not supported for ${fileId}.`);
      const buffer = await deps.downloadChatAvatar(photoId);
      if (!buffer)
        throw new Error(`Failed to download chat avatar for ${fileId}.`);
      return buffer;
    }

    if (fileId.startsWith('user-avatar:')) {
      const userAvatarMatch = /^user-avatar:([^:]+):([^:]+)$/.exec(fileId);
      if (!userAvatarMatch)
        throw new Error(`Invalid user avatar file_id "${fileId}". Expected "user-avatar:userId:photoId".`);
      const userId = userAvatarMatch[1]!;
      const photoId = userAvatarMatch[2]!;
      if (!deps.downloadUserAvatar)
        throw new Error(`User avatar downloads are not supported for ${fileId}.`);
      const buffer = await deps.downloadUserAvatar(userId, photoId);
      if (!buffer)
        throw new Error(`Failed to download user avatar for ${fileId}.`);
      return buffer;
    }

    const lpMatch = /^([^:]+):lp:(\d+)$/.exec(fileId);
    if (lpMatch) {
      const messageId = lpMatch[1]!;
      const previewIndex = parseInt(lpMatch[2]!, 10);
      const previews = deps.loadMessageLinkPreviews(messageId);
      const preview = previews?.[previewIndex];
      if (!preview?.image)
        throw new Error(`No link preview image found for ${fileId}.`);
      if (preview.image.fromPlatformWebPage) {
        const buffer = await deps.downloadWebPagePhoto(messageId);
        if (!buffer) throw new Error(`Failed to download platform web page preview photo for ${fileId}.`);
        return buffer;
      }
      if (preview.image.imageUrl)
        return await deps.downloadPreviewImage(preview.image.imageUrl, preview.resolvedUrl ?? preview.url);
      throw new Error(`Link preview image for ${fileId} has no downloadable source.`);
    }

    const attachmentMatch = /^([^:]+):(\d+)$/.exec(fileId);
    if (!attachmentMatch) {
      throw new Error(
        `Invalid file_id format "${fileId}". Expected "messageId:index", "messageId:lp:index", "user-avatar:userId:photoId", or "chat-avatar:chatId:photoId".`,
      );
    }

    const messageId = attachmentMatch[1]!;
    const attachmentIndex = parseInt(attachmentMatch[2]!, 10);

    const attachments = deps.loadMessageAttachments(messageId);
    if (!attachments || attachments.length === 0)
      throw new Error(`No attachments found for message ${messageId}.`);
    if (attachments.length !== 1 || attachmentIndex !== 0)
      throw new Error('Messages must expose exactly one downloadable attachment at index 0.');

    const buffer = await deps.downloadMessageMedia(messageId);
    if (!buffer)
      throw new Error(`Failed to download attachment for message ${messageId}.`);

    return buffer;
  };
