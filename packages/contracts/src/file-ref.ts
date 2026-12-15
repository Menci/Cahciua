/**
 * Unified `file-id` grammar shared by `context/` rendering and media/download tools:
 *
 * - `<messageId>:<index>`
 * - `<messageId>:lp:<index>`
 * - `user-avatar:<userId>:<photoId>`
 * - `chat-avatar:<chatId>:<photoId>`
 * - `custom-emoji:<customEmojiId>`
 */
export type FileRef =
  | { readonly kind: 'attachment'; readonly messageId: string; readonly index: number }
  | { readonly kind: 'link_preview'; readonly messageId: string; readonly index: number }
  | { readonly kind: 'user_avatar'; readonly userId: string; readonly photoId: string }
  | { readonly kind: 'chat_avatar'; readonly chatId: string; readonly photoId: string }
  | { readonly kind: 'custom_emoji'; readonly customEmojiId: string };

const NON_NEGATIVE_INT_PATTERN = /^\d+$/;

const parseIndex = (raw: string): number | null => {
  if (!NON_NEGATIVE_INT_PATTERN.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : null;
};

export const formatFileRef = (ref: FileRef): string => {
  switch (ref.kind) {
  case 'attachment':
    return `${ref.messageId}:${ref.index}`;
  case 'link_preview':
    return `${ref.messageId}:lp:${ref.index}`;
  case 'user_avatar':
    return `user-avatar:${ref.userId}:${ref.photoId}`;
  case 'chat_avatar':
    return `chat-avatar:${ref.chatId}:${ref.photoId}`;
  case 'custom_emoji':
    return `custom-emoji:${ref.customEmojiId}`;
  }
};

export const parseFileRef = (raw: string): FileRef | null => {
  if (raw.startsWith('user-avatar:')) {
    const rest = raw.slice('user-avatar:'.length);
    const sep = rest.indexOf(':');
    if (sep <= 0 || sep === rest.length - 1) return null;
    const userId = rest.slice(0, sep);
    const photoId = rest.slice(sep + 1);
    if (photoId.includes(':')) return null;
    return { kind: 'user_avatar', userId, photoId };
  }

  if (raw.startsWith('chat-avatar:')) {
    const rest = raw.slice('chat-avatar:'.length);
    const sep = rest.indexOf(':');
    if (sep <= 0 || sep === rest.length - 1) return null;
    const chatId = rest.slice(0, sep);
    const photoId = rest.slice(sep + 1);
    if (photoId.includes(':')) return null;
    return { kind: 'chat_avatar', chatId, photoId };
  }

  if (raw.startsWith('custom-emoji:')) {
    const customEmojiId = raw.slice('custom-emoji:'.length);
    if (customEmojiId.length === 0 || customEmojiId.includes(':')) return null;
    return { kind: 'custom_emoji', customEmojiId };
  }

  const parts = raw.split(':');
  if (parts.length === 3 && parts[1] === 'lp') {
    const messageId = parts[0]!;
    const index = parseIndex(parts[2]!);
    if (messageId.length === 0 || index === null) return null;
    return { kind: 'link_preview', messageId, index };
  }

  if (parts.length === 2) {
    const messageId = parts[0]!;
    const index = parseIndex(parts[1]!);
    if (messageId.length === 0 || index === null) return null;
    return { kind: 'attachment', messageId, index };
  }

  return null;
};
