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
  renderServiceXml,
  renderTaskCompletedXml,
  renderToolCallXml,
  segmentsToXml,
} from './format';
import type { ContextBuildParams, EditDeltaRenderInput, MessageRenderInput } from './format';
import { createChatProfilePass } from './passes/chat-profile';
import { createUserProfilePass } from './passes/user-profile';

export interface ContextBuildOptions {
  /**
   * Ascending event-ID checkpoints already observed by the model.
   * Within the same checkpoint bucket, `edit`, `delete`, and `message_enrich`
   * fold in place (`message_enrich` without stamping `edited`) and consecutive
   * same-origin `chat_profile` events fold into their final snapshot; across
   * buckets, `edit`/`delete` append `<message-edited>` / `<message-deleted>`
   * deltas, `chat_profile` updates emit separately, and `message_enrich` is
   * ignored so prior prefixes stay byte-immutable for KV prompt caching.
   * Defaults to `[]`.
   */
  frozenCheckpoints?: readonly number[];
  /**
   * Emit only segments strictly after this event ID (incremental delta); when
   * `> 0`, `onWindowStart` and earlier events advance state without emitting.
   */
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

const freezeBucket = (eventId: number, checkpoints: readonly number[]): number => {
  let bucket = 0;
  while (bucket < checkpoints.length && eventId > checkpoints[bucket]!) bucket++;
  return bucket;
};

const isSameFreezeBucket = (aEventId: number, bEventId: number, checkpoints: readonly number[]): boolean =>
  freezeBucket(aEventId, checkpoints) === freezeBucket(bEventId, checkpoints);

export const isExternalActor = (
  actorId: string | undefined,
  botUserId: string | undefined,
  blockedUserIds?: ReadonlySet<string>,
): boolean =>
  !(botUserId && actorId === botUserId)
  && !(actorId && blockedUserIds?.has(actorId));

/**
 * Projects stored chat events into context segments.
 *
 * - `onWindowStart` (when `emitAfterId > 0`) and events with `id <= emitAfterId`
 *   advance window and pass state without emitting.
 * - Within the same `frozenCheckpoints` bucket, `edit`, `delete`,
 *   `message_enrich`, and consecutive same-origin `chat_profile` runs fold in
 *   place; across buckets, `edit`/`delete` append `<message-edited>` /
 *   `<message-deleted>` deltas, `chat_profile` updates emit separately, and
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
  const windowEvents = params.compactCursorMs != null
    ? events.filter(stored => stored.event.receivedAtMs >= params.compactCursorMs!)
    : events;
  const passes = options.passes ?? [
    createChatProfilePass(params),
    createUserProfilePass(params),
  ];

  const state: ContextWindowState = {
    seenUsers: new Map(),
    messageSnapshots: new Map(),
    passState: new Map(),
  };
  const entries: WorkingEntry[] = [];
  const byMessageId = new Map<string, WorkingMessage>();
  const pendingEdits = new Map<string, WorkingEditedDelta>();
  const pendingDeleteBuckets = new Map<string, number>();
  const selfSentIds = new Set<string>();

  let lastFedEventId = 0;
  let hasExternalEvents = false;

  const emitAtWindowStart = emitAfterId === 0;
  for (const pass of passes) {
    const injected = pass.onWindowStart?.(state, emitAtWindowStart);
    if (emitAtWindowStart && injected) {
      for (const seg of injected) entries.push({ kind: 'segment', segment: seg });
    }
  }

  const runPasses = (hook: 'beforeEvent' | 'afterEvent', stored: StoredChatEvent, emit: boolean): void => {
    for (const pass of passes) {
      const injected = pass[hook]?.(stored, state, emit);
      if (emit && injected) {
        for (const seg of injected) entries.push({ kind: 'segment', segment: seg });
      }
    }
  };

  const applyNonMessageEvent = (stored: StoredChatEvent, emit: boolean): boolean => {
    const { id, event } = stored;
    const p = event.payload;

    if (p.type === 'edit') {
      const sender = p.sender
        ?? state.messageSnapshots.get(p.messageId)?.sender
        ?? params.lookupMessageSnapshot?.(p.messageId)?.sender;
      state.messageSnapshots.set(p.messageId, { sender, content: p.content, plainText: p.plainText });
      if (!emit) return false;
      if (excludeSelfActions && selfSentIds.has(p.messageId)) return false;
      if (sender?.id && params.blockedUserIds?.has(sender.id)) return false;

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
        return true;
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
      return true;
    }

    if (p.type === 'message_enrich') {
      if (!emit || !p.linkPreviews || p.linkPreviews.length === 0) return false;
      const target = byMessageId.get(p.messageId);
      if (target && isSameFreezeBucket(target.eventId, id, frozenCheckpoints)) {
        const merged = mergeLinkPreviews(target.payload.linkPreviews, p.linkPreviews);
        if (merged.changed)
          target.payload = { ...target.payload, linkPreviews: merged.previews };
        return true;
      }
      const existingEdit = pendingEdits.get(p.messageId);
      if (existingEdit && isSameFreezeBucket(existingEdit.eventId, id, frozenCheckpoints)) {
        const merged = mergeLinkPreviews(existingEdit.linkPreviews, p.linkPreviews);
        if (merged.changed) existingEdit.linkPreviews = merged.previews;
      }
      // Cross-bucket enrichment is intentionally ignored so frozen prefixes remain byte-immutable.
      return true;
    }

    if (p.type === 'delete') {
      if (!emit) return false;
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
      return true;
    }

    if (p.type === 'service') {
      if (emit) {
        entries.push({
          kind: 'segment',
          segment: {
            receivedAtMs: event.receivedAtMs,
            content: [{ type: 'text', text: renderServiceXml(p, event.timestampSec, event.utcOffsetMin, params) }],
          },
        });
        if (isExternalActor(p.actor?.id, params.botUserId, params.blockedUserIds)) hasExternalEvents = true;
      }
      return emit;
    }

    if (p.type === 'task_completed') {
      if (!emit) return false;
      entries.push({
        kind: 'segment',
        segment: {
          receivedAtMs: event.receivedAtMs,
          content: [{ type: 'text', text: renderTaskCompletedXml(p, event.timestampSec, event.utcOffsetMin) }],
        },
      });
      hasExternalEvents = true;
      return true;
    }

    // tool_call: visible in full-window views (Probe, Compaction, Seed); skipped in warm deltas.
    if (p.type !== 'tool_call' || !emit || excludeSelfActions) return false;
    entries.push({
      kind: 'segment',
      segment: {
        receivedAtMs: event.receivedAtMs,
        content: [{ type: 'text', text: renderToolCallXml(p, event.receivedAtMs) }],
      },
    });
    return true;
  };

  for (let idx = 0; idx < windowEvents.length; idx++) {
    const stored = windowEvents[idx]!;
    const { id, event } = stored;
    const p = event.payload;

    const emit = id > emitAfterId;
    lastFedEventId = Math.max(lastFedEventId, id);

    if (p.type === 'chat_profile') {
      const curBucket = freezeBucket(id, frozenCheckpoints);
      let endIdx = idx;
      let hasLiveExternal = p.origin === 'live' && isExternalActor(p.actor?.id, params.botUserId, params.blockedUserIds);
      // Collapse rapid same-origin churn (A -> B -> C or A -> B -> A) within one
      // checkpoint bucket so already-observed prefixes stay byte-identical.
      while (endIdx + 1 < windowEvents.length) {
        const nextStored = windowEvents[endIdx + 1]!;
        const nextP = nextStored.event.payload;
        if (
          nextP.type !== 'chat_profile'
          || nextP.origin !== p.origin
          || (nextStored.id > emitAfterId) !== emit
          || freezeBucket(nextStored.id, frozenCheckpoints) !== curBucket
        ) {
          break;
        }
        endIdx++;
        lastFedEventId = Math.max(lastFedEventId, nextStored.id);
        if (nextP.origin === 'live' && isExternalActor(nextP.actor?.id, params.botUserId, params.blockedUserIds))
          hasLiveExternal = true;
      }
      const finalStored = windowEvents[endIdx]!;
      idx = endIdx;
      const beforeCount = entries.length;
      runPasses('beforeEvent', finalStored, emit);
      const emitted = emit && entries.length > beforeCount;
      if (emitted && hasLiveExternal) hasExternalEvents = true;
      runPasses('afterEvent', finalStored, emitted);
      continue;
    }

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

      const isExternal = !p.isSelfSent && isExternalActor(p.sender?.id, params.botUserId, params.blockedUserIds);

      if (!p.isSelfSent) runPasses('beforeEvent', stored, emit);
      if (p.sender && isExternal) state.seenUsers.set(p.sender.id, p.sender);
      state.messageSnapshots.set(p.messageId, { sender: p.sender, content: p.content, plainText: p.plainText });
      if (emit) {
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

        if (isExternal) hasExternalEvents = true;
      }
      if (!p.isSelfSent) runPasses('afterEvent', stored, emit);
      continue;
    }

    runPasses('beforeEvent', stored, emit);
    const afterEmit = applyNonMessageEvent(stored, emit);
    runPasses('afterEvent', stored, afterEmit);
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
