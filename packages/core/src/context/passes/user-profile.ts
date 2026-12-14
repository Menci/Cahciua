import type {
  ChatUser,
  ContextPass,
  ContextSegment,
} from '@cahciua/contracts';

import { diffProfileAvatar, diffScalarFields, formatTimestamp, nonEmpty, renderProfileAvatar } from '../format';
import type { ContextBuildParams } from '../format';
import { block, renderXml } from '../xml';
import type { XmlAttrs } from '../xml';

type UserProfilePassDeps = Pick<
  ContextBuildParams,
  'botUserId' | 'contactNames' | 'blockedUserIds' | 'lookupAvatar' | 'lookupDescription'
>;

const resolveOriginalName = (user: ChatUser): string =>
  nonEmpty(user.displayName) ?? nonEmpty(user.username) ?? user.id;

const renderUserProfileSegment = (params: {
  user: ChatUser;
  receivedAtMs: number;
  timestampSec: number;
  utcOffsetMin: number;
  deps: UserProfilePassDeps;
}): ContextSegment => {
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

  const renderedAvatar = user.avatarPhotoId
    ? renderProfileAvatar({
        fileId: `user-avatar:${user.id}:${user.avatarPhotoId}`,
        photoId: user.avatarPhotoId,
        lookupAvatar: deps.lookupAvatar,
        lookupDescription: deps.lookupDescription,
      })
    : null;

  return {
    receivedAtMs: params.receivedAtMs,
    content: [
      {
        type: 'text',
        text: renderXml(block('user-profile', attrs, renderedAvatar ? [renderedAvatar.xmlNode] : [])),
      },
      ...(renderedAvatar?.imagePiece ? [renderedAvatar.imagePiece] : []),
    ],
  };
};

const renderUserUpdatedSegment = (params: {
  prev: ChatUser;
  current: ChatUser;
  receivedAtMs: number;
  timestampSec: number;
  utcOffsetMin: number;
  deps: UserProfilePassDeps;
}): ContextSegment | null => {
  const { prev, current, deps } = params;
  const fieldDiff = diffScalarFields([
    { key: 'name', prev: resolveOriginalName(prev), next: resolveOriginalName(current) },
    { key: 'username', prev: nonEmpty(prev.username), next: nonEmpty(current.username) },
    { key: 'rank', prev: prev.rank, next: current.rank },
    { key: 'role', prev: prev.role, next: current.role },
  ]);

  const { renderedAvatar, avatarRemoved } = diffProfileAvatar({
    fileIdPrefix: `user-avatar:${current.id}`,
    prevPhotoId: prev.avatarPhotoId,
    nextPhotoId: current.avatarPhotoId,
    lookupAvatar: deps.lookupAvatar,
    lookupDescription: deps.lookupDescription,
  });

  if (!fieldDiff.changed && !renderedAvatar && !avatarRemoved)
    return null;

  const attrs: XmlAttrs = {
    type: 'user_updated',
    uid: current.id,
    t: formatTimestamp(params.timestampSec, params.utcOffsetMin),
    ...fieldDiff.attrs,
    ...(avatarRemoved ? { avatar: 'removed' } : {}),
  };

  return {
    receivedAtMs: params.receivedAtMs,
    content: [
      {
        type: 'text',
        text: renderXml(block('event', attrs, renderedAvatar ? [renderedAvatar.xmlNode] : [])),
      },
      ...(renderedAvatar?.imagePiece ? [renderedAvatar.imagePiece] : []),
    ],
  };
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
