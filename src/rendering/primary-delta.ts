import sharp from 'sharp';

import {
  escapeXml,
  formatSender,
  formatTimestamp,
  renderAttachment,
  renderContent,
  renderMessage,
  renderRuntimeEvent,
  renderSystemEvent,
} from './index';
import type { RenderedContentPiece, RenderParams } from './types';
import { contentToPlainText } from '../adaptation';
import type { CanonicalAttachment, CanonicalUser, ContentNode } from '../adaptation/types';
import type { PipelineEvent } from '../projection/reduce';
import type { ICMessage, ICRuntimeEvent, ICSystemEvent } from '../projection/types';

export interface SequencedPipelineEvent {
  id: number;
  event: PipelineEvent;
}

export interface PrimaryWatermark {
  lastFedEventId: number;
  lastFedEventMs: number;
}

export interface PrimaryDeltaResult {
  pieces: RenderedContentPiece[];
  nextWatermark: PrimaryWatermark;
  hasExternalEvents: boolean;
}

interface DeltaMessageEdited {
  type: 'message_edited';
  messageId: string;
  sender?: CanonicalUser;
  receivedAtMs: number;
  timestampSec: number;
  utcOffsetMin: number;
  content: ContentNode[];
  attachments: CanonicalAttachment[];
}

interface DeltaMessageDeleted {
  type: 'message_deleted';
  messageId: string;
  receivedAtMs: number;
  timestampSec: number;
  utcOffsetMin: number;
}

type DeltaNode = ICMessage | ICSystemEvent | ICRuntimeEvent | DeltaMessageEdited | DeltaMessageDeleted;

interface MessageSnapshot {
  sender?: CanonicalUser;
  content: ContentNode[];
}

const REPLY_PREVIEW_MAX = 100;

const truncatePreview = (text: string): string => {
  if (text.length <= REPLY_PREVIEW_MAX) return text;
  let sliced = text.slice(0, REPLY_PREVIEW_MAX);
  if (sliced.length > 0 && (sliced.charCodeAt(sliced.length - 1) & 0xFC00) === 0xD800)
    sliced = sliced.slice(0, -1);
  return `${sliced}…`;
};

const isBeforeOrAtWatermark = (item: SequencedPipelineEvent, after: PrimaryWatermark): boolean => {
  if (after.lastFedEventId > 0) return item.id <= after.lastFedEventId;
  if (after.lastFedEventMs > 0) return item.event.receivedAtMs <= after.lastFedEventMs;
  return false;
};

const renderEditedDelta = (node: DeltaMessageEdited, params: RenderParams): RenderedContentPiece[] => {
  const attrs = [`id="${escapeXml(node.messageId)}"`];
  if (node.sender) attrs.push(`sender="${escapeXml(formatSender(node.sender, params.contactNames))}"`);
  attrs.push(`t="${formatTimestamp(node.timestampSec, node.utcOffsetMin)}"`);

  const parts: string[] = [];
  const body = renderContent(node.content);
  if (body) parts.push(body);
  for (let i = 0; i < node.attachments.length; i++)
    parts.push(renderAttachment(node.attachments[i]!, node.messageId, i));

  const pieces: RenderedContentPiece[] = [
    { type: 'text', text: `<message-edited ${attrs.join(' ')}>\n${parts.join('\n')}\n</message-edited>` },
  ];
  for (const att of node.attachments) {
    if (!att.altText && att.thumbnailWebp)
      pieces.push({ type: 'image', image: sharp(Buffer.from(att.thumbnailWebp, 'base64')) });
  }
  return pieces;
};

const renderDeletedDelta = (node: DeltaMessageDeleted): string =>
  `<message-deleted id="${escapeXml(node.messageId)}" t="${formatTimestamp(node.timestampSec, node.utcOffsetMin)}"/>`;

/**
 * Render an append-only primary context delta strictly after `after`.
 *
 * Events targeting messages created AFTER the last primary call fold in-place
 * into the uncommitted message node before emission. Edits and deletes targeting
 * messages already committed into the primary session prefix emit explicit
 * `<message-edited>` and `<message-deleted>` delta elements so the earlier
 * session prefix stays byte-immutable for both Builtin LLM KV cache and ACP.
 */
export const renderPrimaryDelta = (
  events: readonly SequencedPipelineEvent[],
  after: PrimaryWatermark,
  params: RenderParams = {},
): PrimaryDeltaResult => {
  const knownUsers = new Map<string, CanonicalUser>();
  const snapshots = new Map<string, MessageSnapshot>();
  const selfSentMessageIds = new Set<string>();
  let chatTitle: string | undefined;

  const tail: SequencedPipelineEvent[] = [];

  for (const item of events) {
    const { event } = item;
    if (isBeforeOrAtWatermark(item, after)) {
      if (event.type === 'message') {
        if (event.isSelfSent) selfSentMessageIds.add(event.messageId);
        if (event.sender) knownUsers.set(event.sender.id, event.sender);
        snapshots.set(event.messageId, { sender: event.sender, content: event.content });
      } else if (event.type === 'edit') {
        if (event.sender) knownUsers.set(event.sender.id, event.sender);
        const existing = snapshots.get(event.messageId);
        snapshots.set(event.messageId, {
          sender: event.sender ?? existing?.sender,
          content: event.content,
        });
      } else if (event.type === 'service' && event.action.action === 'chat_renamed') {
        chatTitle = event.action.newTitle;
      }
      continue;
    }

    if (params.compactCursorMs != null && event.receivedAtMs < params.compactCursorMs)
      continue;

    tail.push(item);
  }

  if (tail.length === 0) {
    return { pieces: [], nextWatermark: after, hasExternalEvents: false };
  }

  const deltaNodes: DeltaNode[] = [];
  const uncommittedMessages = new Map<string, ICMessage>();
  const uncommittedEdits = new Map<string, DeltaMessageEdited>();
  const uncommittedDeletes = new Set<string>();
  let hasExternalEvents = false;

  for (const { event } of tail) {
    if (event.type === 'message') {
      if (event.isSelfSent) {
        selfSentMessageIds.add(event.messageId);
        snapshots.set(event.messageId, { sender: event.sender, content: event.content });
        if (event.sender) knownUsers.set(event.sender.id, event.sender);
        continue;
      }
      if (selfSentMessageIds.has(event.messageId)) {
        // Authoritative userbot echo of the bot's own send_message: update snapshot
        // for later reply-preview lookups without duplicating into primary's feed.
        snapshots.set(event.messageId, { sender: event.sender, content: event.content });
        if (event.sender) knownUsers.set(event.sender.id, event.sender);
        continue;
      }

      const existingUncommitted = uncommittedMessages.get(event.messageId);
      if (existingUncommitted) {
        existingUncommitted.sender = event.sender;
        existingUncommitted.timestampSec = event.timestampSec;
        existingUncommitted.utcOffsetMin = event.utcOffsetMin;
        existingUncommitted.content = event.content;
        existingUncommitted.attachments = event.attachments;
        existingUncommitted.replyToMessageId = event.replyToMessageId;
        existingUncommitted.replyQuoteContent = event.replyQuoteContent;
        existingUncommitted.externalReply = event.externalReply;
        existingUncommitted.forwardInfo = event.forwardInfo;
        snapshots.set(event.messageId, { sender: event.sender, content: event.content });
        continue;
      }

      if (event.sender) {
        const previous = knownUsers.get(event.sender.id);
        if (previous && (
          previous.displayName !== event.sender.displayName
          || previous.username !== event.sender.username
        )) {
          deltaNodes.push({
            type: 'system_event',
            kind: 'user_renamed',
            receivedAtMs: event.receivedAtMs,
            timestampSec: event.timestampSec,
            utcOffsetMin: event.utcOffsetMin,
            userId: event.sender.id,
            oldUser: previous,
            newUser: event.sender,
          });
        }
        knownUsers.set(event.sender.id, event.sender);
      }

      const message: ICMessage = {
        type: 'message',
        messageId: event.messageId,
        sender: event.sender,
        receivedAtMs: event.receivedAtMs,
        timestampSec: event.timestampSec,
        utcOffsetMin: event.utcOffsetMin,
        content: event.content,
        attachments: event.attachments,
      };
      if (event.replyToMessageId) {
        message.replyToMessageId = event.replyToMessageId;
        if (event.replyQuoteContent && event.replyQuoteContent.length > 0)
          message.replyQuoteContent = event.replyQuoteContent;
        const target = snapshots.get(event.replyToMessageId);
        if (target) {
          message.replyToSender = target.sender;
          const plain = contentToPlainText(target.content);
          if (plain) message.replyToPreview = truncatePreview(plain);
          if (target.content.length > 0) message.replyToContent = target.content;
        }
      } else if (event.externalReply) {
        message.externalReply = event.externalReply;
      }
      if (event.forwardInfo) message.forwardInfo = event.forwardInfo;

      deltaNodes.push(message);
      uncommittedMessages.set(event.messageId, message);
      snapshots.set(event.messageId, { sender: event.sender, content: event.content });

      const isMyself = !!(params.botUserId && event.sender?.id === params.botUserId);
      const isBlocked = !!(event.sender?.id && params.blockedUserIds?.has(event.sender.id));
      if (!isMyself && !isBlocked) hasExternalEvents = true;
      continue;
    }

    if (event.type === 'edit') {
      const sender = event.sender ?? snapshots.get(event.messageId)?.sender;
      if (event.sender) knownUsers.set(event.sender.id, event.sender);
      snapshots.set(event.messageId, { sender, content: event.content });

      const uncommitted = uncommittedMessages.get(event.messageId);
      if (uncommitted) {
        uncommitted.content = event.content;
        uncommitted.attachments = event.attachments;
        uncommitted.editedAtSec = event.timestampSec;
        uncommitted.editUtcOffsetMin = event.utcOffsetMin;
        continue;
      }

      if (sender?.id && params.blockedUserIds?.has(sender.id)) continue;

      const existingEdit = uncommittedEdits.get(event.messageId);
      if (existingEdit) {
        existingEdit.sender = sender;
        existingEdit.receivedAtMs = event.receivedAtMs;
        existingEdit.timestampSec = event.timestampSec;
        existingEdit.utcOffsetMin = event.utcOffsetMin;
        existingEdit.content = event.content;
        existingEdit.attachments = event.attachments;
      } else {
        const editNode: DeltaMessageEdited = {
          type: 'message_edited',
          messageId: event.messageId,
          sender,
          receivedAtMs: event.receivedAtMs,
          timestampSec: event.timestampSec,
          utcOffsetMin: event.utcOffsetMin,
          content: event.content,
          attachments: event.attachments,
        };
        deltaNodes.push(editNode);
        uncommittedEdits.set(event.messageId, editNode);
      }
      continue;
    }

    if (event.type === 'delete') {
      for (const messageId of event.messageIds) {
        const uncommitted = uncommittedMessages.get(messageId);
        if (uncommitted) {
          uncommitted.deleted = true;
          continue;
        }
        const pendingEdit = uncommittedEdits.get(messageId);
        if (pendingEdit) {
          const idx = deltaNodes.indexOf(pendingEdit);
          if (idx !== -1) deltaNodes.splice(idx, 1);
          uncommittedEdits.delete(messageId);
        }
        if (!uncommittedDeletes.has(messageId)) {
          uncommittedDeletes.add(messageId);
          deltaNodes.push({
            type: 'message_deleted',
            messageId,
            receivedAtMs: event.receivedAtMs,
            timestampSec: event.timestampSec,
            utcOffsetMin: event.utcOffsetMin,
          });
        }
      }
      continue;
    }

    if (event.type === 'service') {
      const base = {
        type: 'system_event' as const,
        receivedAtMs: event.receivedAtMs,
        timestampSec: event.timestampSec,
        utcOffsetMin: event.utcOffsetMin,
        actor: event.actor,
      };
      const { action } = event;
      switch (action.action) {
      case 'members_joined':
        deltaNodes.push({ ...base, kind: 'members_joined', members: action.members });
        break;
      case 'member_left':
        deltaNodes.push({ ...base, kind: 'member_left', member: action.member });
        break;
      case 'chat_renamed': {
        const oldTitle = chatTitle ?? null;
        deltaNodes.push({ ...base, kind: 'chat_renamed', oldTitle, newTitle: action.newTitle });
        chatTitle = action.newTitle;
        break;
      }
      case 'chat_photo_changed':
        deltaNodes.push({ ...base, kind: 'chat_photo_changed' });
        break;
      case 'chat_photo_deleted':
        deltaNodes.push({ ...base, kind: 'chat_photo_deleted' });
        break;
      case 'message_pinned': {
        const target = snapshots.get(action.messageId);
        const plain = target ? contentToPlainText(target.content) : '';
        deltaNodes.push({
          ...base,
          kind: 'message_pinned',
          messageId: action.messageId,
          ...(plain ? { preview: truncatePreview(plain) } : {}),
        });
        break;
      }
      }
      continue;
    }

    deltaNodes.push({
      type: 'runtime_event',
      kind: event.kind,
      receivedAtMs: event.receivedAtMs,
      timestampSec: event.timestampSec,
      utcOffsetMin: event.utcOffsetMin,
      taskId: event.taskId,
      taskType: event.taskType,
      intention: event.intention,
      finalSummary: event.finalSummary,
      hasFullOutput: event.hasFullOutput,
    });
    hasExternalEvents = true;
  }

  const pieces: RenderedContentPiece[] = [];
  for (const node of deltaNodes) {
    if (node.type === 'message') {
      pieces.push(...renderMessage(node, params).content);
    } else if (node.type === 'system_event') {
      pieces.push({ type: 'text', text: renderSystemEvent(node, params.contactNames) });
    } else if (node.type === 'runtime_event') {
      pieces.push({ type: 'text', text: renderRuntimeEvent(node) });
    } else if (node.type === 'message_edited') {
      pieces.push(...renderEditedDelta(node, params));
    } else {
      pieces.push({ type: 'text', text: renderDeletedDelta(node) });
    }
  }

  const last = tail[tail.length - 1]!;
  return {
    pieces,
    nextWatermark: {
      lastFedEventId: Math.max(after.lastFedEventId, last.id),
      lastFedEventMs: Math.max(after.lastFedEventMs, last.event.receivedAtMs),
    },
    hasExternalEvents,
  };
};
