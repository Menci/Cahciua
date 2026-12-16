import { chatPinnedMessagesEqual } from '@cahciua/contracts';
import type { ChatEventPayload, ChatProfile, ChatUser, ProfileAvatar } from '@cahciua/contracts';

import type {
  AvatarChange,
  MemoryChange,
  PinnedMessageChange,
  TimelineBase,
  TimelineItem,
} from './timeline-types';

const normalizeOptionalText = (value?: string): string | undefined =>
  value !== undefined && value !== '' ? value : undefined;

const userFieldsEqual = (a: ChatUser, b: ChatUser): boolean =>
  a.displayName === b.displayName
  && (a.contactName ?? '') === (b.contactName ?? '')
  && (a.username ?? '') === (b.username ?? '')
  && (a.tag ?? '') === (b.tag ?? '')
  && a.role === b.role
  && a.avatarPhotoId === b.avatarPhotoId;

const hasChatProfileContent = (profile: ChatProfile): boolean =>
  normalizeOptionalText(profile.title) !== undefined
  || profile.avatarPhotoId !== undefined
  || profile.pinnedMessage !== undefined;

export interface ProfileTrackerDeps {
  readonly enabled: boolean;
  readonly initialChatProfile?: ChatProfile;
  readonly initialChatMemory?: string;
  readonly lookupAvatar?: (photoId: string) => ProfileAvatar | null;
  readonly lookupUserMemory?: (revisionId: number) => string | null;
}

/** Tracks per-user first-seen/diff emissions and chat-profile initial/change emissions. */
export const createProfileTracker = (deps: ProfileTrackerDeps) => {
  const seenUsers = new Map<string, ChatUser>();
  let currentChatProfile: ChatProfile | undefined;

  const resolveAvatar = (photoId: string): ProfileAvatar | null =>
    deps.lookupAvatar ? deps.lookupAvatar(photoId) : null;

  const resolveUserMemory = (revisionId?: number): string => {
    if (revisionId === undefined || !deps.lookupUserMemory) return '';
    return deps.lookupUserMemory(revisionId) ?? '';
  };

  const buildInitialChatProfileItem = (): TimelineItem | undefined => {
    if (!deps.enabled) return undefined;
    const p = deps.initialChatProfile;
    const memory = normalizeOptionalText(deps.initialChatMemory);
    if ((!p || !hasChatProfileContent(p)) && memory === undefined)
      return undefined;
    currentChatProfile = p ?? {};
    return {
      kind: 'chat_profile_initial',
      cacheGroup: 0,
      ...(p?.title ? { title: p.title } : {}),
      ...(p?.avatarPhotoId ? { avatarPhotoId: p.avatarPhotoId, avatar: resolveAvatar(p.avatarPhotoId) } : {}),
      ...(p?.pinnedMessage ? { pinnedMessage: p.pinnedMessage } : {}),
      ...(memory ? { memory } : {}),
    };
  };

  const trackUserOnMessage = (sender: ChatUser | undefined, base: TimelineBase): TimelineItem | undefined => {
    if (!deps.enabled || !sender) return undefined;
    const prev = seenUsers.get(sender.id);
    seenUsers.set(sender.id, sender);

    if (!prev) {
      const memory = resolveUserMemory(sender.memoryRevisionId);
      return {
        ...base,
        kind: 'user_profile_initial',
        user: sender,
        ...(sender.avatarPhotoId ? { avatar: resolveAvatar(sender.avatarPhotoId) } : {}),
        ...(memory ? { memory } : {}),
      };
    }

    const prevMemory = resolveUserMemory(prev.memoryRevisionId);
    const nextMemory = resolveUserMemory(sender.memoryRevisionId);
    const memoryChanged = prevMemory !== nextMemory;

    if (userFieldsEqual(prev, sender) && !memoryChanged) return undefined;

    let avatarChange: AvatarChange | undefined;
    if (prev.avatarPhotoId !== sender.avatarPhotoId) {
      avatarChange = sender.avatarPhotoId
        ? { kind: 'set', photoId: sender.avatarPhotoId, avatar: resolveAvatar(sender.avatarPhotoId) }
        : { kind: 'cleared' };
    }
    const memoryChange: MemoryChange | undefined = memoryChanged
      ? (nextMemory ? { kind: 'set', content: nextMemory } : { kind: 'cleared' })
      : undefined;
    return {
      ...base,
      kind: 'user_profile_updated',
      previous: prev,
      user: sender,
      ...(avatarChange ? { avatarChange } : {}),
      ...(memoryChange ? { memoryChange } : {}),
    };
  };

  const trackChatProfile = (
    payload: Extract<ChatEventPayload, { type: 'chat_profile' }>,
    base: TimelineBase,
    hasVisibleMessage: (messageId: string) => boolean,
  ): TimelineItem | undefined => {
    if (!deps.enabled) return undefined;
    const prev = currentChatProfile;
    currentChatProfile = payload.profile;

    if (!prev) {
      if (!hasChatProfileContent(payload.profile)) return undefined;
      return {
        kind: 'chat_profile_initial',
        cacheGroup: base.cacheGroup,
        ...(payload.profile.title ? { title: payload.profile.title } : {}),
        ...(payload.profile.avatarPhotoId
          ? { avatarPhotoId: payload.profile.avatarPhotoId, avatar: resolveAvatar(payload.profile.avatarPhotoId) }
          : {}),
        ...(payload.profile.pinnedMessage ? { pinnedMessage: payload.profile.pinnedMessage } : {}),
      };
    }

    const prevTitle = normalizeOptionalText(prev.title);
    const nextTitle = normalizeOptionalText(payload.profile.title);
    const titleChange = prevTitle !== nextTitle ? { from: prevTitle, to: nextTitle } : undefined;

    let avatarChange: AvatarChange | undefined;
    if (prev.avatarPhotoId !== payload.profile.avatarPhotoId) {
      avatarChange = payload.profile.avatarPhotoId
        ? { kind: 'set', photoId: payload.profile.avatarPhotoId, avatar: resolveAvatar(payload.profile.avatarPhotoId) }
        : { kind: 'cleared' };
    }

    let pinnedChange: PinnedMessageChange | undefined;
    if (!chatPinnedMessagesEqual(prev.pinnedMessage, payload.profile.pinnedMessage)) {
      pinnedChange = payload.profile.pinnedMessage
        ? {
            kind: 'pinned',
            message: payload.profile.pinnedMessage,
            // Strictly backward-looking: omit inline text only if the message was actually shown earlier in this window.
            quoteInline: !hasVisibleMessage(payload.profile.pinnedMessage.messageId),
          }
        : { kind: 'unpinned' };
    }

    if (!titleChange && !avatarChange && !pinnedChange) return undefined;
    return {
      ...base,
      kind: 'chat_profile_updated',
      ...(payload.actor ? { actor: payload.actor } : {}),
      ...(titleChange ? { titleChange } : {}),
      ...(avatarChange ? { avatarChange } : {}),
      ...(pinnedChange ? { pinnedChange } : {}),
    };
  };

  return {
    buildInitialChatProfileItem,
    trackUserOnMessage,
    trackChatProfile,
  };
};
