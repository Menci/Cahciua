import { mergeCustomEmoji, mergeLinkPreviews, reactionKeyId } from '@cahciua/contracts';
import type {
  ChatAttachment,
  ChatEventPayload,
  ChatExternalReply,
  ChatForwardInfo,
  ChatLinkPreview,
  ChatReactionChange,
  ChatReactionKey,
  ChatUser,
  MessageSnapshot,
  RichTextNode,
} from '@cahciua/contracts';

import type { ReactionGroup, TimelineBase, TimelineItem } from './timeline-types';

interface MutableReactionBucket {
  reaction: ChatReactionKey;
  actors: Map<string, ChatUser>;
  anonymousCount: number;
}

export interface MutableMessageEntry {
  kind: 'message';
  bucket: number;
  emit: boolean;
  receivedAtMs: number;
  timestampSec: number;
  utcOffsetMin: number;
  messageId: string;
  sender?: ChatUser;
  content: RichTextNode[];
  attachments: ChatAttachment[];
  linkPreviews: ChatLinkPreview[];
  reactionBuckets: Map<string, MutableReactionBucket>;
  replyToMessageId?: string;
  replyTo?: {
    readonly sender?: ChatUser;
    readonly content?: readonly RichTextNode[];
    readonly isSelfSent?: boolean;
  };
  replyQuote?: readonly RichTextNode[];
  externalReply?: ChatExternalReply;
  forwardInfo?: ChatForwardInfo;
  mediaGroupId?: string;
  edited?: { readonly timestampSec: number; readonly utcOffsetMin: number };
  deleted?: boolean;
  blocked?: boolean;
  isSelfSent?: boolean;
}

export interface MutableReactionDeltaEntry {
  kind: 'reaction_update';
  bucket: number;
  emit: boolean;
  receivedAtMs: number;
  timestampSec: number;
  utcOffsetMin: number;
  messageId: string;
  addedActors: Map<string, { reaction: ChatReactionKey; actor: ChatUser }>;
  removedActors: Map<string, { reaction: ChatReactionKey; actor: ChatUser }>;
  countDeltas: Map<string, { reaction: ChatReactionKey; delta: number }>;
}

export interface MutableLinkPreviewDeltaEntry {
  kind: 'link_preview_update';
  bucket: number;
  emit: boolean;
  receivedAtMs: number;
  timestampSec: number;
  utcOffsetMin: number;
  messageId: string;
  linkPreviews: Map<number, ChatLinkPreview>;
}

interface ForwardMessageState {
  sender?: ChatUser;
  content: RichTextNode[];
  plainText: string;
  linkPreviews: ChatLinkPreview[];
  visible: boolean;
  blocked: boolean;
  isSelfSent: boolean;
  workingMessage?: MutableMessageEntry;
}

const mergeReactionKey = (existing: ChatReactionKey, incoming: ChatReactionKey): ChatReactionKey => {
  if (existing.kind !== 'custom_emoji' || incoming.kind !== 'custom_emoji') return incoming;
  return { kind: 'custom_emoji', customEmoji: mergeCustomEmoji(existing.customEmoji, incoming.customEmoji) };
};

const applyReactionsToBuckets = (
  buckets: Map<string, MutableReactionBucket>,
  added: readonly ChatReactionChange[],
  removed: readonly ChatReactionChange[],
): void => {
  for (const change of removed) {
    const keyId = reactionKeyId(change.reaction);
    const bucket = buckets.get(keyId);
    if (!bucket) continue;
    if (change.actor) bucket.actors.delete(change.actor.id);
    else bucket.anonymousCount = Math.max(0, bucket.anonymousCount - change.count);
    if (bucket.actors.size === 0 && bucket.anonymousCount === 0)
      buckets.delete(keyId);
  }
  for (const change of added) {
    const keyId = reactionKeyId(change.reaction);
    let bucket = buckets.get(keyId);
    if (!bucket) {
      bucket = { reaction: change.reaction, actors: new Map(), anonymousCount: 0 };
      buckets.set(keyId, bucket);
    } else {
      bucket.reaction = mergeReactionKey(bucket.reaction, change.reaction);
    }
    if (change.actor) bucket.actors.set(change.actor.id, change.actor);
    else bucket.anonymousCount += change.count;
  }
};

const applyReactionsToDelta = (
  delta: MutableReactionDeltaEntry,
  added: readonly ChatReactionChange[],
  removed: readonly ChatReactionChange[],
): void => {
  const applySide = (
    changes: readonly ChatReactionChange[],
    sign: 1 | -1,
    target: Map<string, { reaction: ChatReactionKey; actor: ChatUser }>,
    opposite: Map<string, { reaction: ChatReactionKey; actor: ChatUser }>,
  ): void => {
    for (const change of changes) {
      const keyId = reactionKeyId(change.reaction);
      if (change.actor) {
        const actorKey = `${keyId}::${change.actor.id}`;
        if (opposite.has(actorKey)) opposite.delete(actorKey);
        else target.set(actorKey, { reaction: change.reaction, actor: change.actor });
      } else {
        const cur = delta.countDeltas.get(keyId);
        const next = (cur?.delta ?? 0) + sign * change.count;
        if (next === 0) delta.countDeltas.delete(keyId);
        else delta.countDeltas.set(keyId, { reaction: cur ? mergeReactionKey(cur.reaction, change.reaction) : change.reaction, delta: next });
      }
    }
  };
  applySide(added, 1, delta.addedActors, delta.removedActors);
  applySide(removed, -1, delta.removedActors, delta.addedActors);
};

const bucketsToReactionGroups = (buckets: Map<string, MutableReactionBucket>): ReactionGroup[] =>
  [...buckets.values()].map(b => ({
    reaction: b.reaction,
    actors: [...b.actors.values()],
    anonymousCount: b.anonymousCount,
  }));

export const finalizeMessageEntry = (entry: MutableMessageEntry): TimelineItem => {
  if (entry.deleted || entry.blocked) {
    return {
      kind: 'message_suppressed',
      receivedAtMs: entry.receivedAtMs,
      timestampSec: entry.timestampSec,
      utcOffsetMin: entry.utcOffsetMin,
      cacheGroup: entry.bucket,
      messageId: entry.messageId,
      reason: entry.blocked ? 'blocked' : 'deleted',
      ...(entry.sender ? { sender: entry.sender } : {}),
    };
  }
  return {
    kind: 'message',
    receivedAtMs: entry.receivedAtMs,
    timestampSec: entry.timestampSec,
    utcOffsetMin: entry.utcOffsetMin,
    cacheGroup: entry.bucket,
    messageId: entry.messageId,
    ...(entry.sender ? { sender: entry.sender } : {}),
    content: entry.content,
    attachments: entry.attachments,
    linkPreviews: entry.linkPreviews.map((preview, index) => ({ index, preview })),
    reactions: bucketsToReactionGroups(entry.reactionBuckets),
    ...(entry.replyToMessageId ? { replyToMessageId: entry.replyToMessageId } : {}),
    ...(entry.replyTo ? { replyTo: entry.replyTo } : {}),
    ...(entry.replyQuote ? { replyQuote: entry.replyQuote } : {}),
    ...(entry.externalReply ? { externalReply: entry.externalReply } : {}),
    ...(entry.forwardInfo ? { forwardInfo: entry.forwardInfo } : {}),
    ...(entry.mediaGroupId ? { mediaGroupId: entry.mediaGroupId } : {}),
    ...(entry.edited ? { edited: entry.edited } : {}),
    ...(entry.isSelfSent ? { isSelfSent: true } : {}),
  };
};

export const finalizeReactionDelta = (entry: MutableReactionDeltaEntry): TimelineItem | null => {
  const added: ChatReactionChange[] = [
    ...[...entry.addedActors.values()].map(a => ({ reaction: a.reaction, actor: a.actor })),
    ...[...entry.countDeltas.values()]
      .filter(c => c.delta > 0)
      .map(c => ({ reaction: c.reaction, count: c.delta })),
  ];
  const removed: ChatReactionChange[] = [
    ...[...entry.removedActors.values()].map(r => ({ reaction: r.reaction, actor: r.actor })),
    ...[...entry.countDeltas.values()]
      .filter(c => c.delta < 0)
      .map(c => ({ reaction: c.reaction, count: -c.delta })),
  ];
  if (added.length === 0 && removed.length === 0) return null;
  return {
    kind: 'reaction_update',
    receivedAtMs: entry.receivedAtMs,
    timestampSec: entry.timestampSec,
    utcOffsetMin: entry.utcOffsetMin,
    cacheGroup: entry.bucket,
    messageId: entry.messageId,
    added,
    removed,
  };
};

export const finalizeLinkPreviewDelta = (entry: MutableLinkPreviewDeltaEntry): TimelineItem | null => {
  const linkPreviews = [...entry.linkPreviews.entries()]
    .sort(([a], [b]) => a - b)
    .map(([index, preview]) => ({ index, preview }));
  if (linkPreviews.length === 0) return null;
  return {
    kind: 'link_preview_update',
    receivedAtMs: entry.receivedAtMs,
    timestampSec: entry.timestampSec,
    utcOffsetMin: entry.utcOffsetMin,
    cacheGroup: entry.bucket,
    messageId: entry.messageId,
    linkPreviews,
  };
};

export interface MessageLedgerDeps {
  readonly botUserId: string;
  readonly blockedUserIds?: ReadonlySet<string>;
  readonly excludeSelfGenerated: boolean;
  readonly lookupMessageSnapshot: (messageId: string, beforeEventId?: number) => MessageSnapshot | undefined;
  readonly lookupMessageLinkPreviews: (messageId: string, beforeEventId?: number) => ChatLinkPreview[] | undefined;
}

/**
 * Forward-only causal ledger tracking messages within a timeline window:
 * handles in-bucket folding for edits/deletes/reactions/link-previews,
 * blocked/deleted visibility isolation, and reply-to snapshot resolution.
 */
export const createMessageLedger = (deps: MessageLedgerDeps) => {
  const seen = new Map<string, ForwardMessageState>();
  const openReactionDeltas = new Map<string, MutableReactionDeltaEntry>();
  const openLinkPreviewDeltas = new Map<string, MutableLinkPreviewDeltaEntry>();
  let openBucket = -1;

  const advanceBucket = (nextBucket: number): void => {
    if (nextBucket !== openBucket) {
      openReactionDeltas.clear();
      openLinkPreviewDeltas.clear();
      openBucket = nextBucket;
    }
  };

  const resolveReplyTo = (
    replyToMessageId: string | undefined,
    beforeEventId: number,
  ): {
    readonly sender?: ChatUser;
    readonly content?: readonly RichTextNode[];
    readonly isSelfSent?: boolean;
  } | undefined => {
    if (!replyToMessageId) return undefined;
    const inWindow = seen.get(replyToMessageId);
    if (inWindow) {
      return inWindow.visible
        ? {
            ...(inWindow.sender ? { sender: inWindow.sender } : {}),
            content: [...inWindow.content],
            ...(inWindow.isSelfSent ? { isSelfSent: true } : {}),
          }
        : { content: [] };
    }
    const archived = deps.lookupMessageSnapshot(replyToMessageId, beforeEventId);
    if (!archived) return undefined;
    const archivedBlocked = Boolean(archived.sender?.id && deps.blockedUserIds?.has(archived.sender.id));
    if (archivedBlocked) return { content: [] };
    const archivedSelf = deps.botUserId !== '' && archived.sender?.id === deps.botUserId;
    return {
      ...(archived.sender ? { sender: archived.sender } : {}),
      content: archived.content,
      ...(archivedSelf ? { isSelfSent: true } : {}),
    };
  };

  return {
    advanceBucket,

    hasVisibleMessage: (messageId: string): boolean => Boolean(seen.get(messageId)?.visible),

    recordMessage(params: {
      eventId: number;
      base: TimelineBase;
      inSlice: boolean;
      payload: Extract<ChatEventPayload, { type: 'message' }>;
    }): { entry: MutableMessageEntry; isSelfSent: boolean; isBlocked: boolean; external: boolean } {
      const { eventId, base, inSlice, payload } = params;
      const isSelfSent = Boolean(payload.isSelfSent)
        || (deps.botUserId !== '' && payload.sender?.id === deps.botUserId);
      const isBlocked = Boolean(payload.sender?.id && deps.blockedUserIds?.has(payload.sender.id));
      const emit = inSlice && !(deps.excludeSelfGenerated && isSelfSent);

      const replyTo = resolveReplyTo(payload.replyToMessageId, eventId);
      const reactionBuckets = new Map<string, MutableReactionBucket>();
      if (payload.initialReactions && payload.initialReactions.length > 0)
        applyReactionsToBuckets(reactionBuckets, payload.initialReactions, []);

      const entry: MutableMessageEntry = {
        kind: 'message',
        bucket: base.cacheGroup,
        emit,
        receivedAtMs: base.receivedAtMs,
        timestampSec: base.timestampSec,
        utcOffsetMin: base.utcOffsetMin,
        messageId: payload.messageId,
        ...(payload.sender ? { sender: payload.sender } : {}),
        content: [...payload.content],
        attachments: [...payload.attachments],
        linkPreviews: payload.linkPreviews ? payload.linkPreviews.map(lp => ({ ...lp })) : [],
        reactionBuckets,
        ...(payload.replyToMessageId ? { replyToMessageId: payload.replyToMessageId } : {}),
        ...(replyTo ? { replyTo } : {}),
        ...(payload.replyQuote ? { replyQuote: payload.replyQuote } : {}),
        ...(payload.externalReply ? { externalReply: payload.externalReply } : {}),
        ...(payload.forwardInfo ? { forwardInfo: payload.forwardInfo } : {}),
        ...(payload.mediaGroupId ? { mediaGroupId: payload.mediaGroupId } : {}),
        blocked: isBlocked,
        isSelfSent,
      };

      seen.set(payload.messageId, {
        sender: payload.sender,
        content: isBlocked ? [] : [...payload.content],
        plainText: isBlocked ? '' : payload.plainText,
        linkPreviews: isBlocked
          ? []
          : (payload.linkPreviews ? payload.linkPreviews.map(lp => ({ ...lp })) : []),
        visible: !isBlocked,
        blocked: isBlocked,
        isSelfSent,
        workingMessage: entry,
      });

      return { entry, isSelfSent, isBlocked, external: emit && !isSelfSent && !isBlocked };
    },

    applyEdit(params: {
      base: TimelineBase;
      inSlice: boolean;
      payload: Extract<ChatEventPayload, { type: 'edit' }>;
    }): { item?: TimelineItem; external: boolean } {
      const { base, inSlice, payload } = params;
      const existing = seen.get(payload.messageId);
      const effectiveSender = payload.sender ?? existing?.sender;
      const isSelfSent = (deps.botUserId !== '' && effectiveSender?.id === deps.botUserId)
        || Boolean(existing?.isSelfSent);
      const isBlocked = Boolean(effectiveSender?.id && deps.blockedUserIds?.has(effectiveSender.id))
        || Boolean(existing?.blocked);
      const emit = inSlice && !(deps.excludeSelfGenerated && isSelfSent) && !isBlocked;

      // Match `loadMessageLinkPreviews`: an edit replaces the message's previews.
      const nextPreviews = payload.linkPreviews ? payload.linkPreviews.map(lp => ({ ...lp })) : [];

      if (existing && !isBlocked) {
        existing.content = [...payload.content];
        existing.plainText = payload.plainText;
        existing.linkPreviews = nextPreviews;
      }

      const workingMsg = existing?.workingMessage;
      if (workingMsg?.bucket === base.cacheGroup) {
        if (!isBlocked) {
          workingMsg.content = [...payload.content];
          workingMsg.attachments = [...payload.attachments];
          workingMsg.linkPreviews = nextPreviews;
          workingMsg.edited = { timestampSec: base.timestampSec, utcOffsetMin: base.utcOffsetMin };
        }
        return { external: false };
      }
      if (!emit) return { external: false };
      return {
        item: {
          ...base,
          kind: 'message_edit',
          messageId: payload.messageId,
          ...(effectiveSender ? { sender: effectiveSender } : {}),
          content: [...payload.content],
          attachments: [...payload.attachments],
          linkPreviews: nextPreviews.map((preview, index) => ({ index, preview })),
        },
        external: !isSelfSent,
      };
    },

    applyDelete(params: {
      base: TimelineBase;
      inSlice: boolean;
      payload: Extract<ChatEventPayload, { type: 'delete' }>;
    }): TimelineItem | undefined {
      const { base, inSlice, payload } = params;
      const frozenIds: string[] = [];
      for (const messageId of payload.messageIds) {
        const existing = seen.get(messageId);
        const workingMsg = existing?.workingMessage;
        if (workingMsg?.bucket === base.cacheGroup) {
          workingMsg.deleted = true;
          workingMsg.content = [];
          workingMsg.attachments = [];
          workingMsg.linkPreviews = [];
          if (existing) {
            existing.visible = false;
            existing.content = [];
            existing.plainText = '';
            existing.linkPreviews = [];
          }
        } else {
          frozenIds.push(messageId);
        }
      }
      if (inSlice && frozenIds.length > 0)
        return { ...base, kind: 'message_delete', messageIds: frozenIds };
      return undefined;
    },

    applyReaction(params: {
      base: TimelineBase;
      inSlice: boolean;
      payload: Extract<ChatEventPayload, { type: 'reaction' }>;
    }): MutableReactionDeltaEntry | undefined {
      const { base, inSlice, payload } = params;
      const workingMsg = seen.get(payload.messageId)?.workingMessage;
      if (workingMsg?.bucket === base.cacheGroup) {
        applyReactionsToBuckets(workingMsg.reactionBuckets, payload.added, payload.removed);
        return undefined;
      }
      if (!inSlice) return undefined;

      let delta = openReactionDeltas.get(payload.messageId);
      let created: MutableReactionDeltaEntry | undefined;
      if (!delta) {
        delta = {
          kind: 'reaction_update',
          bucket: base.cacheGroup,
          emit: true,
          receivedAtMs: base.receivedAtMs,
          timestampSec: base.timestampSec,
          utcOffsetMin: base.utcOffsetMin,
          messageId: payload.messageId,
          addedActors: new Map(),
          removedActors: new Map(),
          countDeltas: new Map(),
        };
        openReactionDeltas.set(payload.messageId, delta);
        created = delta;
      } else {
        delta.receivedAtMs = base.receivedAtMs;
        delta.timestampSec = base.timestampSec;
        delta.utcOffsetMin = base.utcOffsetMin;
      }
      applyReactionsToDelta(delta, payload.added, payload.removed);
      return created;
    },

    applyEnrich(params: {
      eventId: number;
      base: TimelineBase;
      inSlice: boolean;
      payload: Extract<ChatEventPayload, { type: 'message_enrich' }>;
    }): MutableLinkPreviewDeltaEntry | undefined {
      const { eventId, base, inSlice, payload } = params;
      if (!payload.linkPreviews || payload.linkPreviews.length === 0) return undefined;
      const existing = seen.get(payload.messageId);
      if (existing) {
        if (existing.blocked || existing.workingMessage?.deleted) return undefined;
      } else if (deps.blockedUserIds && deps.blockedUserIds.size > 0) {
        const archived = deps.lookupMessageSnapshot(payload.messageId, eventId);
        if (archived?.sender?.id && deps.blockedUserIds.has(archived.sender.id))
          return undefined;
      }
      const basePreviews = existing?.linkPreviews
        ?? deps.lookupMessageLinkPreviews(payload.messageId, eventId);
      const merged = mergeLinkPreviews(basePreviews, payload.linkPreviews);
      if (!merged.changed) return undefined;

      if (existing) existing.linkPreviews = merged.previews;

      const workingMsg = existing?.workingMessage;
      if (workingMsg?.bucket === base.cacheGroup) {
        workingMsg.linkPreviews = merged.previews;
        return undefined;
      }
      if (!inSlice) return undefined;

      let delta = openLinkPreviewDeltas.get(payload.messageId);
      let created: MutableLinkPreviewDeltaEntry | undefined;
      if (!delta) {
        delta = {
          kind: 'link_preview_update',
          bucket: base.cacheGroup,
          emit: true,
          receivedAtMs: base.receivedAtMs,
          timestampSec: base.timestampSec,
          utcOffsetMin: base.utcOffsetMin,
          messageId: payload.messageId,
          linkPreviews: new Map(),
        };
        openLinkPreviewDeltas.set(payload.messageId, delta);
        created = delta;
      } else {
        delta.receivedAtMs = base.receivedAtMs;
        delta.timestampSec = base.timestampSec;
        delta.utcOffsetMin = base.utcOffsetMin;
      }
      for (const idx of merged.changedIndices) {
        const preview = merged.previews[idx];
        if (preview) delta.linkPreviews.set(idx, preview);
      }
      return created;
    },
  };
};
