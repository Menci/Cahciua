/**
 * Unified `file-id` grammar shared across `@cahciua/context` rendering and `@cahciua/tools`:
 *
 * - `<messageId>:<index>`
 * - `<messageId>:lp:<index>`
 * - `user-avatar:<userId>:<photoId>`
 * - `chat-avatar:<chatId>:<photoId>`
 * - `custom-emoji:<customEmojiId>`
 * - `sticker:<packId>:<index>` (1-based sticker index within pack)
 * - `sticker-pack:<packId>:p<page>` (1-based contact-sheet page)
 * - `generated:<id>` (chat-scoped generated image)
 */
export type FileRef =
  | { readonly kind: 'attachment'; readonly messageId: string; readonly index: number }
  | { readonly kind: 'link_preview'; readonly messageId: string; readonly index: number }
  | { readonly kind: 'user_avatar'; readonly userId: string; readonly photoId: string }
  | { readonly kind: 'chat_avatar'; readonly chatId: string; readonly photoId: string }
  | { readonly kind: 'custom_emoji'; readonly customEmojiId: string }
  | { readonly kind: 'sticker_pack_item'; readonly packId: string; readonly index: number }
  | { readonly kind: 'sticker_pack_sheet'; readonly packId: string; readonly page: number }
  | { readonly kind: 'generated_image'; readonly id: number };

const NON_NEGATIVE_INT_PATTERN = /^\d+$/;

const parseIndex = (raw: string): number | null => {
  if (!NON_NEGATIVE_INT_PATTERN.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : null;
};

const parsePositiveIndex = (raw: string): number | null => {
  const parsed = parseIndex(raw);
  return parsed !== null && parsed >= 1 ? parsed : null;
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
  case 'sticker_pack_item':
    return `sticker:${ref.packId}:${ref.index}`;
  case 'sticker_pack_sheet':
    return `sticker-pack:${ref.packId}:p${ref.page}`;
  case 'generated_image':
    return `generated:${ref.id}`;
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

  if (raw.startsWith('sticker:')) {
    const rest = raw.slice('sticker:'.length);
    const sep = rest.indexOf(':');
    if (sep <= 0) return null;
    const packId = rest.slice(0, sep);
    const index = parsePositiveIndex(rest.slice(sep + 1));
    if (index === null) return null;
    return { kind: 'sticker_pack_item', packId, index };
  }

  if (raw.startsWith('sticker-pack:')) {
    const rest = raw.slice('sticker-pack:'.length);
    const sep = rest.indexOf(':p');
    if (sep <= 0) return null;
    const packId = rest.slice(0, sep);
    if (packId.includes(':')) return null;
    const page = parsePositiveIndex(rest.slice(sep + 2));
    if (page === null) return null;
    return { kind: 'sticker_pack_sheet', packId, page };
  }

  if (raw.startsWith('generated:')) {
    const id = parsePositiveIndex(raw.slice('generated:'.length));
    if (id === null) return null;
    return { kind: 'generated_image', id };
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
