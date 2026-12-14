import { chatPinnedMessagesEqual } from '@cahciua/contracts';
import type {
  ChatPinnedMessage,
  ChatProfile,
  ChatUser,
  ContextPass,
  ContextPassSegment,
  MessageSnapshot,
} from '@cahciua/contracts';

import {
  diffProfileAvatar,
  diffScalarFields,
  formatSender,
  formatTimestamp,
  nonEmpty,
  renderProfileSegment,
  resolveProfileAvatar,
} from '../format';
import type { ContextBuildParams } from '../format';
import { el } from '../xml';
import type { XmlAttrs, XmlNode } from '../xml';

const CHAT_AVATAR_CAPTION = 'Chat profile avatar';

type ChatProfilePassDeps = Pick<
  ContextBuildParams,
  'initialChatProfile' | 'contactNames' | 'lookupAvatar'
>;

const renderPinnedMessage = (
  pinned: ChatPinnedMessage,
  inWindow: boolean,
  utcOffsetMin: number,
  contactNames?: Map<string, string>,
): XmlNode => {
  if (inWindow)
    return el('pinned-message', { id: pinned.messageId });
  return el('pinned-message', {
    id: pinned.messageId,
    sender: pinned.sender ? formatSender(pinned.sender, contactNames) : undefined,
    t: pinned.timestampSec != null ? formatTimestamp(pinned.timestampSec, utcOffsetMin) : undefined,
  }, nonEmpty(pinned.plainText));
};

const renderChatProfileSegment = (params: {
  chatId: string;
  profile: ChatProfile;
  receivedAtMs: number;
  timestampSec: number;
  utcOffsetMin: number;
  messageSnapshots: ReadonlyMap<string, MessageSnapshot>;
  deps: ChatProfilePassDeps;
}): ContextPassSegment | null => {
  const title = nonEmpty(params.profile.title);
  const avatarPhotoId = params.profile.avatarPhotoId;
  const avatar = avatarPhotoId
    ? resolveProfileAvatar({
        fileId: `chat-avatar:${params.chatId}:${avatarPhotoId}`,
        photoId: avatarPhotoId,
        caption: CHAT_AVATAR_CAPTION,
        lookupAvatar: params.deps.lookupAvatar,
      })
    : null;
  const pinnedNode = params.profile.pinnedMessage
    ? renderPinnedMessage(
        params.profile.pinnedMessage,
        params.messageSnapshots.has(params.profile.pinnedMessage.messageId),
        params.utcOffsetMin,
        params.deps.contactNames,
      )
    : null;

  if (!title && !avatar && !pinnedNode) return null;

  const attrs: XmlAttrs = {
    title,
    t: formatTimestamp(params.timestampSec, params.utcOffsetMin),
  };

  return renderProfileSegment({
    tag: 'chat-profile',
    attrs,
    receivedAtMs: params.receivedAtMs,
    avatar,
    extraChildren: pinnedNode ? [pinnedNode] : [],
  });
};

const renderChatUpdatedSegment = (params: {
  chatId: string;
  prev: ChatProfile;
  current: ChatProfile;
  actor?: ChatUser;
  receivedAtMs: number;
  timestampSec: number;
  utcOffsetMin: number;
  messageSnapshots: ReadonlyMap<string, MessageSnapshot>;
  deps: ChatProfilePassDeps;
}): ContextPassSegment | null => {
  const titleDiff = diffScalarFields([{
    key: 'title',
    prev: nonEmpty(params.prev.title),
    next: nonEmpty(params.current.title),
  }]);

  const { avatar, avatarRemoved } = diffProfileAvatar({
    fileIdPrefix: `chat-avatar:${params.chatId}`,
    prevPhotoId: params.prev.avatarPhotoId,
    nextPhotoId: params.current.avatarPhotoId,
    caption: CHAT_AVATAR_CAPTION,
    lookupAvatar: params.deps.lookupAvatar,
  });

  const pinnedChanged = !chatPinnedMessagesEqual(params.prev.pinnedMessage, params.current.pinnedMessage);
  const pinnedRemoved = params.prev.pinnedMessage !== undefined && params.current.pinnedMessage === undefined;
  const pinnedNode = pinnedChanged && params.current.pinnedMessage
    ? renderPinnedMessage(
        params.current.pinnedMessage,
        params.messageSnapshots.has(params.current.pinnedMessage.messageId),
        params.utcOffsetMin,
        params.deps.contactNames,
      )
    : null;

  if (!titleDiff.changed && !avatar && !avatarRemoved && !pinnedNode && !pinnedRemoved)
    return null;

  const attrs: XmlAttrs = {
    type: 'chat_updated',
    actor: params.actor ? formatSender(params.actor, params.deps.contactNames) : undefined,
    t: formatTimestamp(params.timestampSec, params.utcOffsetMin),
    ...titleDiff.attrs,
    ...(avatarRemoved ? { avatar: 'removed' } : {}),
    ...(pinnedRemoved ? { pinned: 'removed' } : {}),
  };

  return renderProfileSegment({
    tag: 'event',
    attrs,
    receivedAtMs: params.receivedAtMs,
    avatar,
    extraChildren: pinnedNode ? [pinnedNode] : [],
  });
};

export const createChatProfilePass = (deps: ChatProfilePassDeps): ContextPass => ({
  name: 'chat-profile',
  onWindowStart(state, emit) {
    const initial = deps.initialChatProfile;
    if (!initial) return [];
    state.chatProfile = initial.profile;
    if (!emit) return [];
    const segment = renderChatProfileSegment({
      chatId: initial.chatId,
      profile: initial.profile,
      receivedAtMs: initial.cursorMs,
      timestampSec: Math.floor(initial.cursorMs / 1000),
      utcOffsetMin: initial.utcOffsetMin,
      messageSnapshots: state.messageSnapshots,
      deps,
    });
    return segment ? [segment] : [];
  },
  beforeEvent(stored, state, emit) {
    const payload = stored.event.payload;
    if (payload.type !== 'chat_profile') return [];

    const prev = state.chatProfile;
    state.chatProfile = payload.profile;
    if (!emit) return [];

    const { chatId } = stored.event;
    if (!prev) {
      const segment = renderChatProfileSegment({
        chatId,
        profile: payload.profile,
        receivedAtMs: stored.event.receivedAtMs,
        timestampSec: stored.event.timestampSec,
        utcOffsetMin: stored.event.utcOffsetMin,
        messageSnapshots: state.messageSnapshots,
        deps,
      });
      return segment ? [segment] : [];
    }

    const updated = renderChatUpdatedSegment({
      chatId,
      prev,
      current: payload.profile,
      actor: payload.actor,
      receivedAtMs: stored.event.receivedAtMs,
      timestampSec: stored.event.timestampSec,
      utcOffsetMin: stored.event.utcOffsetMin,
      messageSnapshots: state.messageSnapshots,
      deps,
    });
    return updated ? [updated] : [];
  },
});
