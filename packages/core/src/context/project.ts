import { mergeLinkPreviews } from '@cahciua/contracts';
import type {
  ContextPass,
  ContextSegment,
  ContextWindowState,
  StoredChatEvent,
} from '@cahciua/contracts';

import {
  renderDeleteDeltaXml,
  renderEditDeltaSegment,
  renderMessageSegment,
  renderNameChangeXml,
  renderServiceXml,
  renderTaskCompletedXml,
  renderToolCallXml,
  segmentsToXml,
} from './format';
import type { ContextBuildParams, EditDeltaRenderInput, MessageRenderInput } from './format';

export interface ContextBuildOptions {
  /**
   * Ascending event-ID checkpoints already observed by the model.
   * Same-bucket `edit`, `delete`, and `message_enrich` events fold, coalesce,
   * or supersede earlier entries in place (`message_enrich` without stamping
   * `edited`); across buckets, `edit`/`delete` append `<message-edited>` /
   * `<message-deleted>` deltas and `message_enrich` is ignored so prior
   * prefixes stay byte-immutable for KV prompt caching. Defaults to `[]` (fold
   * everything).
   */
  frozenCheckpoints?: readonly number[];
  /** Only emit segments for events strictly after this event ID (incremental delta). */
  emitAfterId?: number;
  /** Omit self-sent messages/edits and `tool_call` events (defaults to false). */
  excludeSelfActions?: boolean;
  passes?: readonly ContextPass[];
}

export interface ContextBuildResult {
  segments: ContextSegment[];
  lastFedEventId: number;
  hasExternalEvents: boolean;
}

interface WorkingMessage extends MessageRenderInput {
  kind: 'message';
  eventId: number;
}

interface WorkingEditedDelta extends EditDeltaRenderInput {
  kind: 'message_edited';
  eventId: number;
}

type WorkingEntry =
  | WorkingMessage
  | WorkingEditedDelta
  | { kind: 'segment'; segment: ContextSegment };

export const createUserRenamePass = (contactNames?: Map<string, string>): ContextPass => ({
  beforeEvent(stored, state, emit) {
    if (!emit || stored.event.payload.type !== 'message' || !stored.event.payload.sender) return [];
    const sender = stored.event.payload.sender;
    const prev = state.seenUsers.get(sender.id);
    if (!prev || (prev.displayName === sender.displayName && prev.username === sender.username))
      return [];
    return [{
      receivedAtMs: stored.event.receivedAtMs,
      content: [{
        type: 'text',
        text: renderNameChangeXml(prev, sender, stored.event.timestampSec, stored.event.utcOffsetMin, contactNames),
      }],
    }];
  },
});

const freezeBucket = (eventId: number, checkpoints: readonly number[]): number => {
  let bucket = 0;
  while (bucket < checkpoints.length && eventId > checkpoints[bucket]!) bucket++;
  return bucket;
};

const isSameFreezeBucket = (aEventId: number, bEventId: number, checkpoints: readonly number[]): boolean =>
  freezeBucket(aEventId, checkpoints) === freezeBucket(bEventId, checkpoints);

/**
 * Projects stored chat events into context segments.
 *
 * - Events with `id <= emitAfterId` advance window & pass state without emitting.
 * - Same-bucket `edit`, `delete`, and `message_enrich` events fold, coalesce,
 *   or supersede earlier entries in place; across `frozenCheckpoints` buckets,
 *   `edit`/`delete` append `<message-edited>` / `<message-deleted>` deltas and
 *   `message_enrich` is ignored so prior prefixes stay byte-immutable for KV
 *   prompt caching.
 */
export const buildContext = (
  events: readonly StoredChatEvent[],
  params: ContextBuildParams = {},
  options: ContextBuildOptions = {},
): ContextBuildResult => {
  const frozenCheckpoints = options.frozenCheckpoints ?? [];
  const emitAfterId = options.emitAfterId ?? 0;
  const excludeSelfActions = options.excludeSelfActions ?? false;
  const passes = options.passes ?? [createUserRenamePass(params.contactNames)];

  const state: ContextWindowState = { seenUsers: new Map(), messageSnapshots: new Map() };
  const entries: WorkingEntry[] = [];
  const byMessageId = new Map<string, WorkingMessage>();
  const pendingEdits = new Map<string, WorkingEditedDelta>();
  const pendingDeleteBuckets = new Map<string, number>();
  const selfSentIds = new Set<string>();

  let lastFedEventId = 0;
  let hasExternalEvents = false;

  const runPasses = (stored: StoredChatEvent, emit: boolean): void => {
    for (const pass of passes) {
      const injected = pass.beforeEvent(stored, state, emit);
      if (emit) {
        for (const seg of injected) entries.push({ kind: 'segment', segment: seg });
      }
    }
  };

  for (const stored of events) {
    const { id, event } = stored;
    const p = event.payload;
    if (params.compactCursorMs != null && event.receivedAtMs < params.compactCursorMs)
      continue;

    const emit = id > emitAfterId;
    lastFedEventId = Math.max(lastFedEventId, id);

    if (p.type === 'message') {
      if (p.isSelfSent) selfSentIds.add(p.messageId);
      const suppressed = excludeSelfActions && selfSentIds.has(p.messageId);
      const existing = byMessageId.get(p.messageId);

      if (suppressed) {
        // Reverse-order echo race in the same delta: drop earlier non-self entry.
        if (existing) {
          const idx = entries.indexOf(existing);
          if (idx !== -1) entries.splice(idx, 1);
          byMessageId.delete(p.messageId);
        }
        state.messageSnapshots.set(p.messageId, { sender: p.sender, content: p.content, plainText: p.plainText });
        continue;
      }

      if (existing) {
        if (p.isSelfSent) existing.payload = { ...existing.payload, isSelfSent: true };
        else if (existing.payload.isSelfSent) {
          existing.timestampSec = event.timestampSec;
          existing.utcOffsetMin = event.utcOffsetMin;
          existing.payload = { ...p, isSelfSent: true };
        }
        state.messageSnapshots.set(p.messageId, { sender: p.sender, content: p.content, plainText: p.plainText });
        continue;
      }

      if (!p.isSelfSent) runPasses(stored, emit);
      if (p.sender && !p.isSelfSent) state.seenUsers.set(p.sender.id, p.sender);
      state.messageSnapshots.set(p.messageId, { sender: p.sender, content: p.content, plainText: p.plainText });
      if (!emit) continue;

      const replySnap = p.replyToMessageId
        ? (state.messageSnapshots.get(p.replyToMessageId) ?? params.lookupMessageSnapshot?.(p.replyToMessageId))
        : undefined;
      const working: WorkingMessage = {
        kind: 'message',
        eventId: id,
        receivedAtMs: event.receivedAtMs,
        timestampSec: event.timestampSec,
        utcOffsetMin: event.utcOffsetMin,
        payload: p,
        ...(replySnap?.sender ? { replyToSender: replySnap.sender } : {}),
        ...(replySnap?.content.length ? { replyToContent: replySnap.content } : {}),
      };
      entries.push(working);
      byMessageId.set(p.messageId, working);

      const isMyself = (p.isSelfSent ?? false) || Boolean(params.botUserId && p.sender?.id === params.botUserId);
      const isBlocked = !!(p.sender?.id && params.blockedUserIds?.has(p.sender.id));
      if (!isMyself && !isBlocked) hasExternalEvents = true;
      continue;
    }

    runPasses(stored, emit);

    if (p.type === 'edit') {
      const sender = p.sender
        ?? state.messageSnapshots.get(p.messageId)?.sender
        ?? params.lookupMessageSnapshot?.(p.messageId)?.sender;
      if (p.sender) state.seenUsers.set(p.sender.id, p.sender);
      state.messageSnapshots.set(p.messageId, { sender, content: p.content, plainText: p.plainText });
      if (!emit) continue;
      if (excludeSelfActions && selfSentIds.has(p.messageId)) continue;
      if (sender?.id && params.blockedUserIds?.has(sender.id)) continue;

      const target = byMessageId.get(p.messageId);
      if (target && isSameFreezeBucket(target.eventId, id, frozenCheckpoints)) {
        target.payload = {
          ...target.payload,
          content: p.content,
          plainText: p.plainText,
          attachments: p.attachments,
          linkPreviews: p.linkPreviews,
        };
        target.edited = { atSec: event.timestampSec, utcOffsetMin: event.utcOffsetMin };
        continue;
      }

      const existingEdit = pendingEdits.get(p.messageId);
      if (existingEdit && isSameFreezeBucket(existingEdit.eventId, id, frozenCheckpoints)) {
        existingEdit.eventId = id;
        existingEdit.sender = sender;
        existingEdit.receivedAtMs = event.receivedAtMs;
        existingEdit.timestampSec = event.timestampSec;
        existingEdit.utcOffsetMin = event.utcOffsetMin;
        existingEdit.content = p.content;
        existingEdit.attachments = p.attachments;
        existingEdit.linkPreviews = p.linkPreviews;
      } else {
        const delta: WorkingEditedDelta = {
          kind: 'message_edited',
          eventId: id,
          messageId: p.messageId,
          sender,
          receivedAtMs: event.receivedAtMs,
          timestampSec: event.timestampSec,
          utcOffsetMin: event.utcOffsetMin,
          content: p.content,
          attachments: p.attachments,
          ...(p.linkPreviews ? { linkPreviews: p.linkPreviews } : {}),
        };
        entries.push(delta);
        pendingEdits.set(p.messageId, delta);
      }
      continue;
    }

    if (p.type === 'message_enrich') {
      if (!emit || !p.linkPreviews || p.linkPreviews.length === 0) continue;
      const target = byMessageId.get(p.messageId);
      if (target && isSameFreezeBucket(target.eventId, id, frozenCheckpoints)) {
        const merged = mergeLinkPreviews(target.payload.linkPreviews, p.linkPreviews);
        if (merged.changed)
          target.payload = { ...target.payload, linkPreviews: merged.previews };
        continue;
      }
      const existingEdit = pendingEdits.get(p.messageId);
      if (existingEdit && isSameFreezeBucket(existingEdit.eventId, id, frozenCheckpoints)) {
        const merged = mergeLinkPreviews(existingEdit.linkPreviews, p.linkPreviews);
        if (merged.changed) existingEdit.linkPreviews = merged.previews;
      }
      // Cross-bucket enrichment is intentionally ignored so frozen prefixes remain byte-immutable.
      continue;
    }

    if (p.type === 'delete') {
      if (!emit) continue;
      const curBucket = freezeBucket(id, frozenCheckpoints);
      for (const messageId of p.messageIds) {
        const target = byMessageId.get(messageId);
        if (target && isSameFreezeBucket(target.eventId, id, frozenCheckpoints)) {
          target.deleted = true;
          continue;
        }
        const pendingEdit = pendingEdits.get(messageId);
        if (pendingEdit && isSameFreezeBucket(pendingEdit.eventId, id, frozenCheckpoints)) {
          const idx = entries.indexOf(pendingEdit);
          if (idx !== -1) entries.splice(idx, 1);
          pendingEdits.delete(messageId);
        }
        if (pendingDeleteBuckets.get(messageId) !== curBucket) {
          pendingDeleteBuckets.set(messageId, curBucket);
          entries.push({
            kind: 'segment',
            segment: {
              receivedAtMs: event.receivedAtMs,
              content: [{ type: 'text', text: renderDeleteDeltaXml(messageId, event.timestampSec, event.utcOffsetMin) }],
            },
          });
        }
      }
      continue;
    }

    if (p.type === 'service') {
      if (emit) {
        entries.push({
          kind: 'segment',
          segment: {
            receivedAtMs: event.receivedAtMs,
            content: [{ type: 'text', text: renderServiceXml(p, event.timestampSec, event.utcOffsetMin, state, params) }],
          },
        });
        if (!(params.botUserId && p.actor?.id === params.botUserId)) hasExternalEvents = true;
      }
      if (p.action.action === 'chat_renamed') state.chatTitle = p.action.newTitle;
      continue;
    }

    if (p.type === 'task_completed') {
      if (!emit) continue;
      entries.push({
        kind: 'segment',
        segment: {
          receivedAtMs: event.receivedAtMs,
          content: [{ type: 'text', text: renderTaskCompletedXml(p, event.timestampSec, event.utcOffsetMin) }],
        },
      });
      hasExternalEvents = true;
      continue;
    }

    // tool_call: visible in full-window views (Probe, Compaction, Seed); skipped in warm deltas.
    if (!emit || excludeSelfActions) continue;
    entries.push({
      kind: 'segment',
      segment: {
        receivedAtMs: event.receivedAtMs,
        content: [{ type: 'text', text: renderToolCallXml(p, event.receivedAtMs) }],
      },
    });
  }

  const segments: ContextSegment[] = entries.map(entry => {
    if (entry.kind === 'message') return renderMessageSegment(entry, params);
    if (entry.kind === 'message_edited') return renderEditDeltaSegment(entry, params);
    return entry.segment;
  });

  return { segments, lastFedEventId, hasExternalEvents };
};

export const renderOldMessagesXml = (events: readonly StoredChatEvent[], params: ContextBuildParams = {}): string => {
  const presentMessageIds = new Set<string>();
  for (const stored of events) {
    if (stored.event.payload.type === 'message')
      presentMessageIds.add(stored.event.payload.messageId);
  }
  const filtered: StoredChatEvent[] = [];
  for (const stored of events) {
    if (stored.event.payload.type === 'delete') {
      const kept = stored.event.payload.messageIds.filter(id => presentMessageIds.has(id));
      if (kept.length === 0) continue;
      filtered.push({ ...stored, event: { ...stored.event, payload: { type: 'delete', messageIds: kept } } });
      continue;
    }
    filtered.push(stored);
  }
  return segmentsToXml(buildContext(filtered, params, { frozenCheckpoints: [], passes: [] }).segments);
};
