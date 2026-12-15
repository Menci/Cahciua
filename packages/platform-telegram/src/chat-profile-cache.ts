import { chatPinnedMessagesEqual } from '@cahciua/contracts';
import type { ChatPinnedMessage, ChatProfile } from '@cahciua/contracts';

export const chatProfilesEqual = (
  a: ChatProfile | undefined,
  b: ChatProfile | undefined,
): boolean => {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.title === b.title
    && a.avatarPhotoId === b.avatarPhotoId
    && a.groupStickerPackId === b.groupStickerPackId
    && chatPinnedMessagesEqual(a.pinnedMessage, b.pinnedMessage);
};

export const isChatProfileEmpty = (profile: ChatProfile): boolean =>
  profile.title === undefined
  && profile.avatarPhotoId === undefined
  && profile.groupStickerPackId === undefined
  && profile.pinnedMessage === undefined;

export const withChatTitle = (prev: ChatProfile | undefined, title: string): ChatProfile => {
  const next: ChatProfile = { ...prev };
  if (title !== '')
    next.title = title;
  else
    delete next.title;
  return next;
};

export const withChatAvatar = (
  prev: ChatProfile | undefined,
  avatarPhotoId: string | undefined,
): ChatProfile => {
  const next: ChatProfile = { ...prev };
  if (avatarPhotoId !== undefined)
    next.avatarPhotoId = avatarPhotoId;
  else
    delete next.avatarPhotoId;
  return next;
};

export const withChatPinnedMessage = (
  prev: ChatProfile | undefined,
  pinnedMessage: ChatPinnedMessage | undefined,
): ChatProfile => {
  const next: ChatProfile = { ...prev };
  if (pinnedMessage !== undefined)
    next.pinnedMessage = pinnedMessage;
  else
    delete next.pinnedMessage;
  return next;
};

export const withChatGroupStickerPack = (
  prev: ChatProfile | undefined,
  groupStickerPackId: string | undefined,
): ChatProfile => {
  const next: ChatProfile = { ...prev };
  if (groupStickerPackId !== undefined)
    next.groupStickerPackId = groupStickerPackId;
  else
    delete next.groupStickerPackId;
  return next;
};

export const createChatProfileCache = () => {
  const byChat = new Map<string, ChatProfile>();

  const get = (chatId: string): ChatProfile | undefined => byChat.get(chatId);

  const set = (chatId: string, profile: ChatProfile): ChatProfile => {
    byChat.set(chatId, profile);
    return profile;
  };

  const seedIfAbsent = (chatId: string, profile: ChatProfile | undefined): ChatProfile | undefined => {
    const existing = byChat.get(chatId);
    if (existing) return existing;
    if (!profile) return undefined;
    return set(chatId, profile);
  };

  return {
    get,
    set,
    seedIfAbsent,
  };
};
