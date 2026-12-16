import { DEFAULT_MEMORY_LIMITS, formatFileRef } from '@cahciua/contracts';
import type {
  ChatPinnedMessage,
  ChatReactionChange,
  ChatReactionKey,
  ContentPart,
  MediaBlobLookup,
  MediaBlobPersister,
  MemoryLimits,
  PromptEnvelope,
  StoredChatEvent,
  ToolCallResultPart,
  WindowStickerPacksSnapshot,
} from '@cahciua/contracts';

import {
  extractPlainText,
  formatForwardOrigin,
  formatSender,
  formatTimestamp,
  resolveOriginalName,
  richTextToXml,
  truncateXmlPreview,
} from './rich-text';
import { renderWindowStickerPacksXml } from './sticker-packs';
import { reduceChatEvents } from './timeline';
import type {
  ReactionGroup,
  ReduceChatEventsOptions,
  TimelineItem,
  TimelineResult,
} from './timeline-types';
import {
  nonEmpty,
  renderAttachmentXml,
  renderAvatarXml,
  renderCustomEmojiXml,
  renderLinkPreviewXml,
} from './visual';
import type { CustomEmojiLookup } from './visual';
import { el, frag, renderXmlParts } from './xml';
import type { XmlAttrs, XmlChild, XmlElement } from './xml';

export { formatTimestamp } from './rich-text';
export { renderVisualXml } from './visual';
export type { CustomEmojiLookup, VisualMedia, VisualRef } from './visual';

/** Converts executed multimodal tool content into durable `ToolCallResultPart`s for event logs. */
export const contentToToolResultParts = (
  content: readonly ContentPart[],
  persistMediaBlob: MediaBlobPersister,
): ToolCallResultPart[] =>
  content.map(part =>
    part.kind === 'text'
      ? { type: 'text', text: part.text }
      : {
          type: 'image',
          thumbnailHash: persistMediaBlob(part.data),
          ...(part.detail ? { detail: part.detail } : {}),
          ...(part.meta ? { meta: part.meta } : {}),
        });

const renderReactionBody = (reaction: ChatReactionKey, lookupCustomEmoji: CustomEmojiLookup): XmlChild =>
  reaction.kind === 'emoji'
    ? reaction.emoji
    : renderCustomEmojiXml(reaction.customEmoji, lookupCustomEmoji);

const renderReactionsBlock = (
  reactions: readonly ReactionGroup[],
  lookupCustomEmoji: CustomEmojiLookup,
  contactNames?: ReadonlyMap<string, string>,
): XmlElement =>
  el('reactions', null, reactions.map(group => {
    const from = group.actors.length > 0
      ? group.actors.map(a => formatSender(a, contactNames)).join(', ')
      : undefined;
    const count = group.anonymousCount > 0 ? group.actors.length + group.anonymousCount : undefined;
    return el('reaction', { from, count }, renderReactionBody(group.reaction, lookupCustomEmoji));
  }), { block: true });

const renderMemoryXml = (content: string, maxChars: number): XmlElement =>
  el('memory', { chars: content.length, 'max-chars': maxChars }, content, { block: true });

const renderPinnedMessageXml = (
  pinned: ChatPinnedMessage,
  quoteInline: boolean,
  utcOffsetMin: number,
  contactNames?: ReadonlyMap<string, string>,
): XmlElement => {
  if (!quoteInline) return el('pinned-message', { id: pinned.messageId });
  const body = nonEmpty(pinned.plainText) ?? '[non-text message]';
  return el('pinned-message', {
    id: pinned.messageId,
    sender: pinned.sender ? formatSender(pinned.sender, contactNames) : undefined,
    t: pinned.timestampSec != null ? formatTimestamp(pinned.timestampSec, utcOffsetMin) : undefined,
  }, body);
};

const renderToolCallParts = (
  name: string,
  args: string,
  timestamp: string,
  lookupMediaBlob: MediaBlobLookup,
  result?: readonly ToolCallResultPart[],
): ContentPart[] => {
  const openTag = `[Tool Call: ${name} @ ${timestamp}]`;
  const closeTag = `[/Tool Call: ${name} @ ${timestamp}]`;
  if (result === undefined) {
    return [{
      kind: 'text',
      text: `${openTag}\nArgs: ${args}\nResult: [interrupted — execution status unknown]\n${closeTag}`,
    }];
  }

  const parts: ContentPart[] = [{ kind: 'text', text: `${openTag}\nArgs: ${args}\nResult:\n` }];
  for (const item of result) {
    if (item.type === 'text') {
      const prev = parts.at(-1);
      if (prev?.kind === 'text')
        parts[parts.length - 1] = { kind: 'text', text: prev.text + item.text };
      else
        parts.push({ kind: 'text', text: item.text });
    } else {
      const data = lookupMediaBlob(item.thumbnailHash);
      if (data) {
        parts.push({
          kind: 'image',
          data,
          mimeType: 'image/webp',
          ...(item.detail ? { detail: item.detail } : {}),
          ...(item.meta ? { meta: item.meta } : {}),
        });
      } else {
        const prev = parts.at(-1);
        if (prev?.kind === 'text')
          parts[parts.length - 1] = { kind: 'text', text: `${prev.text}[image unavailable]` };
        else
          parts.push({ kind: 'text', text: '[image unavailable]' });
      }
    }
  }
  const prev = parts.at(-1);
  if (prev?.kind === 'text')
    parts[parts.length - 1] = { kind: 'text', text: `${prev.text}\n${closeTag}` };
  else
    parts.push({ kind: 'text', text: `\n${closeTag}` });

  return parts;
};

const appendSeparator = (target: ContentPart[], sep: string): void => {
  if (target.length === 0 || sep.length === 0) return;
  const prev = target.at(-1);
  if (prev?.kind === 'text')
    target[target.length - 1] = { kind: 'text', text: prev.text + sep };
  else
    target.push({ kind: 'text', text: sep });
};

const appendParts = (target: ContentPart[], incoming: readonly ContentPart[]): void => {
  for (const part of incoming) {
    const prev = target.at(-1);
    if (part.kind === 'text' && prev?.kind === 'text')
      target[target.length - 1] = { kind: 'text', text: prev.text + part.text };
    else
      target.push(part);
  }
};

const renderTimelineItem = (
  item: TimelineItem,
  options: {
    readonly chatId: string;
    readonly lookupCustomEmoji: CustomEmojiLookup;
    readonly lookupMediaBlob: MediaBlobLookup;
    readonly contactNames?: ReadonlyMap<string, string>;
    readonly memoryLimits?: MemoryLimits;
  },
): ContentPart[] => {
  const { chatId, lookupCustomEmoji, lookupMediaBlob, contactNames } = options;
  const memoryLimits = options.memoryLimits ?? DEFAULT_MEMORY_LIMITS;

  switch (item.kind) {
  case 'message_suppressed':
    return renderXmlParts(el('message', {
      id: item.messageId,
      sender: item.sender ? formatSender(item.sender, contactNames) : undefined,
      t: formatTimestamp(item.timestampSec, item.utcOffsetMin),
      ...(item.reason === 'blocked' ? { blocked: true } : { deleted: true }),
    }));

  case 'message': {
    const attrs: XmlAttrs = {
      id: item.messageId,
      sender: item.sender ? formatSender(item.sender, contactNames) : undefined,
      myself: item.isSelfSent ? true : undefined,
      t: formatTimestamp(item.timestampSec, item.utcOffsetMin),
      edited: item.edited ? formatTimestamp(item.edited.timestampSec, item.edited.utcOffsetMin) : undefined,
      'forwarded-from': item.forwardInfo ? formatForwardOrigin(item.forwardInfo, contactNames) : undefined,
      album: nonEmpty(item.mediaGroupId),
    };

    const children: XmlChild[] = [];
    if (item.replyToMessageId) {
      const hasQuote = Boolean(item.replyQuote && item.replyQuote.length > 0);
      let replyChildren: XmlChild[];
      if (hasQuote) {
        replyChildren = truncateXmlPreview(richTextToXml(item.replyQuote!, lookupCustomEmoji));
      } else if (item.replyTo === undefined) {
        replyChildren = ['[original message not found in history]'];
      } else if (!item.replyTo.content || item.replyTo.content.length === 0) {
        replyChildren = ['[non-text message]'];
      } else {
        replyChildren = truncateXmlPreview(richTextToXml(item.replyTo.content, lookupCustomEmoji));
      }
      if (replyChildren.length === 0)
        replyChildren = ['[non-text message]'];
      children.push(el('in-reply-to', {
        id: item.replyToMessageId,
        sender: item.replyTo?.sender ? formatSender(item.replyTo.sender, contactNames) : undefined,
        myself: item.replyTo?.isSelfSent ? true : undefined,
        quoted: hasQuote ? true : undefined,
      }, replyChildren));
    } else if (item.externalReply) {
      const hasQuote = Boolean(item.externalReply.quote && item.externalReply.quote.length > 0);
      let replyChildren: XmlChild[] = hasQuote
        ? truncateXmlPreview(richTextToXml(item.externalReply.quote!, lookupCustomEmoji))
        : ['[external message text unavailable]'];
      if (replyChildren.length === 0)
        replyChildren = ['[external message text unavailable]'];
      children.push(el('in-reply-to', {
        external: true,
        sender: formatForwardOrigin(item.externalReply.origin, contactNames),
        media: nonEmpty(item.externalReply.mediaType),
      }, replyChildren));
    }

    const bodyNodes = richTextToXml(item.content, lookupCustomEmoji);
    if (bodyNodes.length > 0) children.push(frag(bodyNodes));

    const caption = nonEmpty(extractPlainText(item.content));
    for (let i = 0; i < item.attachments.length; i++)
      children.push(renderAttachmentXml(item.attachments[i]!, item.messageId, i, lookupMediaBlob, caption));
    for (const lp of item.linkPreviews)
      children.push(renderLinkPreviewXml(lp, item.messageId, lookupMediaBlob));
    if (item.reactions.length > 0)
      children.push(renderReactionsBlock(item.reactions, lookupCustomEmoji, contactNames));

    return renderXmlParts(el('message', attrs, children, { block: true }));
  }

  case 'message_edit': {
    const children: XmlChild[] = [];
    const bodyNodes = richTextToXml(item.content, lookupCustomEmoji);
    if (bodyNodes.length > 0) children.push(frag(bodyNodes));

    const caption = nonEmpty(extractPlainText(item.content));
    for (let i = 0; i < item.attachments.length; i++)
      children.push(renderAttachmentXml(item.attachments[i]!, item.messageId, i, lookupMediaBlob, caption));
    for (const lp of item.linkPreviews)
      children.push(renderLinkPreviewXml(lp, item.messageId, lookupMediaBlob));

    return renderXmlParts(el('message-edited', {
      id: item.messageId,
      sender: item.sender ? formatSender(item.sender, contactNames) : undefined,
      t: formatTimestamp(item.timestampSec, item.utcOffsetMin),
    }, children, { block: true }));
  }

  case 'message_delete': {
    const t = formatTimestamp(item.timestampSec, item.utcOffsetMin);
    const parts: ContentPart[] = [];
    for (let i = 0; i < item.messageIds.length; i++) {
      if (i > 0) appendSeparator(parts, '\n');
      appendParts(parts, renderXmlParts(el('message-deleted', { id: item.messageIds[i]!, t })));
    }
    return parts;
  }

  case 'reaction_update': {
    const renderChange = (tag: 'added' | 'removed', change: ChatReactionChange): XmlElement =>
      el(tag, {
        from: change.actor ? formatSender(change.actor, contactNames) : undefined,
        count: change.count,
      }, renderReactionBody(change.reaction, lookupCustomEmoji));
    return renderXmlParts(el('reaction-updated', {
      'message-id': item.messageId,
      t: formatTimestamp(item.timestampSec, item.utcOffsetMin),
    }, [
      ...item.added.map(c => renderChange('added', c)),
      ...item.removed.map(c => renderChange('removed', c)),
    ], { block: true }));
  }

  case 'link_preview_update':
    return renderXmlParts(el('link-preview-added', {
      'message-id': item.messageId,
      t: formatTimestamp(item.timestampSec, item.utcOffsetMin),
    }, item.linkPreviews.map(lp => renderLinkPreviewXml(lp, item.messageId, lookupMediaBlob)), { block: true }));

  case 'chat_profile_initial': {
    const children: XmlChild[] = [];
    if (item.avatarPhotoId) {
      children.push(renderAvatarXml({
        fileId: formatFileRef({ kind: 'chat_avatar', chatId, photoId: item.avatarPhotoId }),
        avatar: item.avatar ?? null,
        subject: item.title,
      }));
    }
    if (item.pinnedMessage)
      children.push(renderPinnedMessageXml(item.pinnedMessage, true, 0, contactNames));
    if (item.memory)
      children.push(renderMemoryXml(item.memory, memoryLimits.maxChatChars));
    return renderXmlParts(el('chat-profile', { title: nonEmpty(item.title) }, children, { block: true }));
  }

  case 'chat_profile_updated': {
    const attrs: XmlAttrs = {
      actor: item.actor ? formatSender(item.actor, contactNames) : undefined,
      t: formatTimestamp(item.timestampSec, item.utcOffsetMin),
      'from-title': item.titleChange?.from,
      'to-title': item.titleChange?.to,
    };
    const children: XmlChild[] = [];
    if (item.avatarChange?.kind === 'set') {
      children.push(renderAvatarXml({
        fileId: formatFileRef({ kind: 'chat_avatar', chatId, photoId: item.avatarChange.photoId }),
        avatar: item.avatarChange.avatar,
        subject: item.titleChange?.to,
      }));
    } else if (item.avatarChange?.kind === 'cleared') {
      children.push(el('avatar', { removed: true }));
    }
    if (item.pinnedChange?.kind === 'pinned') {
      children.push(renderPinnedMessageXml(
        item.pinnedChange.message,
        item.pinnedChange.quoteInline,
        item.utcOffsetMin,
        contactNames,
      ));
    } else if (item.pinnedChange?.kind === 'unpinned') {
      children.push(el('pinned-message', { removed: true }));
    }
    return renderXmlParts(el('chat-updated', attrs, children, { block: true }));
  }

  case 'user_profile_initial': {
    const originalName = resolveOriginalName(item.user);
    const rawContactName = contactNames?.get(item.user.id);
    const contactName = rawContactName && rawContactName !== originalName ? rawContactName : undefined;
    const children: XmlChild[] = [];
    if (item.user.avatarPhotoId) {
      children.push(renderAvatarXml({
        fileId: formatFileRef({ kind: 'user_avatar', userId: item.user.id, photoId: item.user.avatarPhotoId }),
        avatar: item.avatar ?? null,
        subject: originalName,
      }));
    }
    if (item.memory)
      children.push(renderMemoryXml(item.memory, memoryLimits.maxUserChars));
    return renderXmlParts(el('user-profile', {
      uid: item.user.id,
      name: originalName,
      'contact-name': contactName,
      username: nonEmpty(item.user.username),
      tag: nonEmpty(item.user.tag),
      role: item.user.role,
      t: formatTimestamp(item.timestampSec, item.utcOffsetMin),
    }, children, { block: true }));
  }

  case 'user_profile_updated': {
    const attrs: XmlAttrs = {
      uid: item.user.id,
      t: formatTimestamp(item.timestampSec, item.utcOffsetMin),
    };
    const diffField = (key: string, prev?: string, next?: string): void => {
      if (prev === next) return;
      if (prev !== undefined) attrs[`from-${key}`] = prev;
      if (next !== undefined) attrs[`to-${key}`] = next;
    };
    diffField('name', resolveOriginalName(item.previous), resolveOriginalName(item.user));
    diffField('username', nonEmpty(item.previous.username), nonEmpty(item.user.username));
    diffField('tag', nonEmpty(item.previous.tag), nonEmpty(item.user.tag));
    diffField('role', item.previous.role, item.user.role);

    const children: XmlChild[] = [];
    if (item.avatarChange?.kind === 'set') {
      children.push(renderAvatarXml({
        fileId: formatFileRef({ kind: 'user_avatar', userId: item.user.id, photoId: item.avatarChange.photoId }),
        avatar: item.avatarChange.avatar,
        subject: resolveOriginalName(item.user),
      }));
    } else if (item.avatarChange?.kind === 'cleared') {
      children.push(el('avatar', { removed: true }));
    }
    if (item.memoryChange?.kind === 'set') {
      children.push(renderMemoryXml(item.memoryChange.content, memoryLimits.maxUserChars));
    } else if (item.memoryChange?.kind === 'cleared') {
      children.push(el('memory', { removed: true }));
    }
    return renderXmlParts(el('user-updated', attrs, children, { block: true }));
  }

  case 'members_joined':
    return renderXmlParts(el('members-joined', {
      actor: item.actor ? formatSender(item.actor, contactNames) : undefined,
      members: item.members.map(m => formatSender(m, contactNames)).join(', '),
      t: formatTimestamp(item.timestampSec, item.utcOffsetMin),
    }));

  case 'member_left':
    return renderXmlParts(el('member-left', {
      actor: item.actor ? formatSender(item.actor, contactNames) : undefined,
      member: formatSender(item.member, contactNames),
      t: formatTimestamp(item.timestampSec, item.utcOffsetMin),
    }));

  case 'task_completed':
    return renderXmlParts(el('task-completed', {
      'task-id': item.taskId,
      'task-type': item.taskType,
      'output-id': item.outputId,
      t: formatTimestamp(item.timestampSec, item.utcOffsetMin),
    }, [
      item.intention ? el('intention', null, item.intention) : null,
      el('final-summary', null, item.finalSummary),
    ], { block: true }));

  case 'agent_message':
    return renderXmlParts(el('agent-message', {
      from: item.fromAgentId,
      type: item.messageType,
      final: item.final,
      t: formatTimestamp(item.timestampSec, item.utcOffsetMin),
    }, item.content, { block: true }));

  case 'sticker_pack_updated':
    if (('deleted' in item && item.deleted) || ('removed' in item && item.removed)) {
      return renderXmlParts(el('sticker-pack-updated', {
        id: item.packId,
        title: item.title,
        changes: nonEmpty(item.changes),
        group: item.group ? true : undefined,
        deleted: 'deleted' in item && item.deleted ? true : undefined,
        removed: 'removed' in item && item.removed ? true : undefined,
        t: formatTimestamp(item.timestampSec, item.utcOffsetMin),
      }, null, { block: false }));
    }
    return renderXmlParts(el('sticker-pack-updated', {
      id: item.packId,
      title: item.title,
      stickers: item.stickerCount,
      animated: item.animatedCount,
      pages: item.pageCount,
      changes: nonEmpty(item.changes),
      group: item.group ? true : undefined,
      t: formatTimestamp(item.timestampSec, item.utcOffsetMin),
    }, item.summary, { block: true }));

  case 'tool_call':
    return renderToolCallParts(
      item.name,
      item.args,
      formatTimestamp(item.timestampSec, item.utcOffsetMin),
      lookupMediaBlob,
      item.result,
    );

  case 'subagent_inbox':
    return renderXmlParts(el('mailbox-message', {
      id: item.eventId,
      from: 'main',
      to: item.subagentId,
      type: item.payload.type,
      t: formatTimestamp(item.timestampSec, item.utcOffsetMin),
    }, item.payload.message ?? '', { block: true }));

  case 'subagent_assistant':
    return [{ kind: 'text', text: item.text }];
  }
};

export interface RenderPromptOptions {
  readonly chatId: string;
  readonly lookupCustomEmoji: CustomEmojiLookup;
  readonly lookupMediaBlob: MediaBlobLookup;
  readonly contactNames?: ReadonlyMap<string, string>;
  readonly memoryLimits?: MemoryLimits;
  readonly summary?: string;
  readonly header?: string;
  readonly stickerPacks?: WindowStickerPacksSnapshot;
  readonly volatileTail?: string;
}

export type RenderOldMessagesOptions = Pick<
  ReduceChatEventsOptions,
  'botUserId' | 'blockedUserIds' | 'lookupMessageSnapshot' | 'lookupMessageLinkPreviews'
> & {
  readonly chatId: string;
  readonly lookupCustomEmoji: CustomEmojiLookup;
  readonly lookupMediaBlob: MediaBlobLookup;
  readonly contactNames?: ReadonlyMap<string, string>;
};

/**
 * Renders a `TimelineResult` directly into a `PromptEnvelope` using compositional
 * semantic containers + `<image>` primitives, reactions inside `<reaction>`,
 * flattened top-level event tags, explicit error fallbacks, and unescaped
 * `[Tool Call: name @ ts]...[/Tool Call: ...]` blocks.
 */
export const renderTimelinePrompt = (
  timeline: TimelineResult,
  options: RenderPromptOptions,
): PromptEnvelope => {
  const groupsMap = new Map<number, ContentPart[]>();
  const ensureGroup = (groupId: number): ContentPart[] => {
    let group = groupsMap.get(groupId);
    if (!group) {
      group = [];
      groupsMap.set(groupId, group);
    }
    return group;
  };

  if (options.header && options.header.trim().length > 0) {
    const g0 = ensureGroup(0);
    appendParts(g0, [{ kind: 'text', text: options.header.trim() }]);
  }
  if (options.summary && options.summary.trim().length > 0) {
    const g0 = ensureGroup(0);
    if (g0.length > 0) appendSeparator(g0, '\n\n');
    appendParts(g0, [{ kind: 'text', text: `[Conversation summary]\n${options.summary.trim()}` }]);
  }
  if (options.stickerPacks) {
    const packsNode = renderWindowStickerPacksXml(options.stickerPacks);
    if (packsNode) {
      const g0 = ensureGroup(0);
      if (g0.length > 0) appendSeparator(g0, '\n\n');
      appendParts(g0, renderXmlParts(packsNode));
    }
  }

  for (const item of timeline.items) {
    const rendered = renderTimelineItem(item, options);
    if (rendered.length === 0) continue;
    const group = ensureGroup(item.cacheGroup);
    if (group.length > 0) appendSeparator(group, '\n');
    appendParts(group, rendered);
  }

  const stableGroups: ContentPart[][] = [...groupsMap.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, parts]) => parts)
    .filter(parts => parts.length > 0);

  return {
    stableGroups,
    ...(options.volatileTail && options.volatileTail.trim().length > 0
      ? { volatileTail: [{ kind: 'text', text: options.volatileTail.trim() }] }
      : {}),
  };
};

/** Renders archived messages for `read_old_messages` without profile/avatar emission or secondary image budgeting. */
export const renderOldMessages = (
  events: readonly StoredChatEvent[],
  options: RenderOldMessagesOptions,
): ContentPart[] => {
  const timeline = reduceChatEvents(events, {
    botUserId: options.botUserId,
    blockedUserIds: options.blockedUserIds,
    includeProfiles: false,
    lookupMessageSnapshot: options.lookupMessageSnapshot,
    lookupMessageLinkPreviews: options.lookupMessageLinkPreviews,
  });

  const out: ContentPart[] = [];
  for (const item of timeline.items) {
    const rendered = renderTimelineItem(item, options);
    if (rendered.length === 0) continue;
    if (out.length > 0) appendSeparator(out, '\n');
    appendParts(out, rendered);
  }
  return out;
};
