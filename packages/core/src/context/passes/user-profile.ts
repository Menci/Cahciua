import type {
  ChatUser,
  ContextPass,
  ContextPassSegment,
} from '@cahciua/contracts';

import {
  diffProfileAvatar,
  diffScalarFields,
  formatTimestamp,
  nonEmpty,
  renderProfileSegment,
  resolveProfileAvatar,
} from '../format';
import type { ContextBuildParams } from '../format';
import type { XmlAttrs } from '../xml';

const USER_AVATAR_CAPTION = 'User profile avatar';

type UserProfilePassDeps = Pick<
  ContextBuildParams,
  'botUserId' | 'contactNames' | 'blockedUserIds' | 'lookupAvatar'
>;

const resolveOriginalName = (user: ChatUser): string =>
  nonEmpty(user.displayName) ?? nonEmpty(user.username) ?? user.id;

const renderUserProfileSegment = (params: {
  user: ChatUser;
  receivedAtMs: number;
  timestampSec: number;
  utcOffsetMin: number;
  deps: UserProfilePassDeps;
}): ContextPassSegment => {
  const { user, deps } = params;
  const originalName = resolveOriginalName(user);
  const rawContactName = deps.contactNames?.get(user.id);
  const contactName = rawContactName && rawContactName !== originalName ? rawContactName : undefined;
  const attrs: XmlAttrs = {
    uid: user.id,
    name: originalName,
    'contact-name': contactName,
    username: nonEmpty(user.username),
    rank: user.rank,
    role: user.role,
    t: formatTimestamp(params.timestampSec, params.utcOffsetMin),
  };

  const avatar = user.avatarPhotoId
    ? resolveProfileAvatar({
        fileId: `user-avatar:${user.id}:${user.avatarPhotoId}`,
        photoId: user.avatarPhotoId,
        caption: USER_AVATAR_CAPTION,
        lookupAvatar: deps.lookupAvatar,
      })
    : null;

  return renderProfileSegment({
    tag: 'user-profile',
    attrs,
    receivedAtMs: params.receivedAtMs,
    avatar,
  });
};

const renderUserUpdatedSegment = (params: {
  prev: ChatUser;
  current: ChatUser;
  receivedAtMs: number;
  timestampSec: number;
  utcOffsetMin: number;
  deps: UserProfilePassDeps;
}): ContextPassSegment | null => {
  const { prev, current, deps } = params;
  const fieldDiff = diffScalarFields([
    { key: 'name', prev: resolveOriginalName(prev), next: resolveOriginalName(current) },
    { key: 'username', prev: nonEmpty(prev.username), next: nonEmpty(current.username) },
    { key: 'rank', prev: prev.rank, next: current.rank },
    { key: 'role', prev: prev.role, next: current.role },
  ]);

  const { avatar, avatarRemoved } = diffProfileAvatar({
    fileIdPrefix: `user-avatar:${current.id}`,
    prevPhotoId: prev.avatarPhotoId,
    nextPhotoId: current.avatarPhotoId,
    caption: USER_AVATAR_CAPTION,
    lookupAvatar: deps.lookupAvatar,
  });

  if (!fieldDiff.changed && !avatar && !avatarRemoved)
    return null;

  const attrs: XmlAttrs = {
    type: 'user_updated',
    uid: current.id,
    t: formatTimestamp(params.timestampSec, params.utcOffsetMin),
    ...fieldDiff.attrs,
    ...(avatarRemoved ? { avatar: 'removed' } : {}),
  };

  return renderProfileSegment({
    tag: 'event',
    attrs,
    receivedAtMs: params.receivedAtMs,
    avatar,
  });
};

export const createUserProfilePass = (deps: UserProfilePassDeps): ContextPass => ({
  name: 'user-profile',
  beforeEvent(stored, state, emit) {
    if (!emit || stored.event.payload.type !== 'message') return [];
    const payload = stored.event.payload;
    if (!payload.sender) return [];
    const sender = payload.sender;
    if (deps.botUserId && sender.id === deps.botUserId) return [];
    if (deps.blockedUserIds?.has(sender.id)) return [];

    const prev = state.seenUsers.get(sender.id);
    if (!prev) {
      return [
        renderUserProfileSegment({
          user: sender,
          receivedAtMs: stored.event.receivedAtMs,
          timestampSec: stored.event.timestampSec,
          utcOffsetMin: stored.event.utcOffsetMin,
          deps,
        }),
      ];
    }

    const updated = renderUserUpdatedSegment({
      prev,
      current: sender,
      receivedAtMs: stored.event.receivedAtMs,
      timestampSec: stored.event.timestampSec,
      utcOffsetMin: stored.event.utcOffsetMin,
      deps,
    });
    return updated ? [updated] : [];
  },
});
