import type { StoredChatEvent, SubagentEventRecord } from '@cahciua/contracts';

import {
  createMessageLedger,
  finalizeLinkPreviewDelta,
  finalizeMessageEntry,
  finalizeReactionDelta,
} from './message-ledger';
import type {
  MutableLinkPreviewDeltaEntry,
  MutableMessageEntry,
  MutableReactionDeltaEntry,
} from './message-ledger';
import { createProfileTracker } from './profile-tracker';
import type {
  ReduceChatEventsOptions,
  ReduceSubagentEventsOptions,
  TimelineBase,
  TimelineItem,
  TimelineResult,
} from './timeline-types';

type WorkingEntry =
  | MutableMessageEntry
  | MutableReactionDeltaEntry
  | MutableLinkPreviewDeltaEntry
  | { kind: 'static'; emit: boolean; item: TimelineItem };

const buildSortedCheckpoints = (
  frozenCheckpoints?: readonly number[],
  afterEventId?: number,
): number[] => {
  const set = new Set<number>();
  if (frozenCheckpoints) {
    for (const cp of frozenCheckpoints) {
      if (cp > 0) set.add(cp);
    }
  }
  if (afterEventId !== undefined && afterEventId > 0) set.add(afterEventId);
  return [...set].sort((a, b) => a - b);
};

const resolveBucket = (eventId: number, checkpoints: readonly number[]): number => {
  for (let i = 0; i < checkpoints.length; i++) {
    if (eventId <= checkpoints[i]!) return i;
  }
  return checkpoints.length;
};

/**
 * Strictly single-pass forward causal reducer from stored chat events to a
 * chronological `TimelineResult`. Folds unseen edits, deletes, reactions, and
 * link previews in-place within the current open checkpoint bucket, and emits
 * explicit update items across frozen checkpoints without ever mutating earlier
 * buckets or looking ahead.
 */
export const reduceChatEvents = (
  events: readonly StoredChatEvent[],
  options: ReduceChatEventsOptions,
): TimelineResult => {
  const checkpoints = buildSortedCheckpoints(options.frozenCheckpoints, options.slice?.afterEventId);
  const afterEventId = options.slice?.afterEventId;
  const excludeSelfGenerated = options.slice?.excludeSelfGenerated ?? false;

  const working: WorkingEntry[] = [];
  const ledger = createMessageLedger({
    botUserId: options.botUserId,
    blockedUserIds: options.blockedUserIds,
    excludeSelfGenerated,
    lookupMessageSnapshot: options.lookupMessageSnapshot,
    lookupMessageLinkPreviews: options.lookupMessageLinkPreviews,
  });
  const profiles = createProfileTracker({
    initialChatProfile: options.initialChatProfile,
    initialChatMemory: options.initialChatMemory,
    lookupAvatar: options.lookupAvatar,
    lookupUserMemory: options.lookupUserMemory,
  });

  const initialProfile = profiles.buildInitialChatProfileItem(events[0]?.event.utcOffsetMin);
  if (initialProfile && afterEventId === undefined)
    working.push({ kind: 'static', emit: true, item: initialProfile });

  let lastCursor = afterEventId ?? 0;
  let hasExternalContent = false;

  const pushStatic = (item: TimelineItem, emit: boolean, external = false): void => {
    working.push({ kind: 'static', emit, item });
    if (emit && external) hasExternalContent = true;
  };

  for (const stored of events) {
    const { id, event } = stored;
    const bucket = resolveBucket(id, checkpoints);
    ledger.advanceBucket(bucket);

    const inSlice = afterEventId === undefined || id > afterEventId;
    if (id > lastCursor) lastCursor = id;

    const base: TimelineBase = {
      receivedAtMs: event.receivedAtMs,
      timestampSec: event.timestampSec,
      utcOffsetMin: event.utcOffsetMin,
      cacheGroup: bucket,
    };

    const payload = event.payload;
    switch (payload.type) {
    case 'message': {
      const recorded = ledger.recordMessage({ eventId: id, base, inSlice, payload });
      if (!recorded.isBlocked) {
        const userItem = profiles.trackUserOnMessage(payload.sender, base, recorded.isSelfSent);
        if (userItem) {
          // On incremental delta turns (`excludeSelfGenerated: true`), a self-sent
          // message itself is omitted because the agent already saw its own tool
          // call, yet changes to the bot's own profile (e.g. a group admin
          // changing its tag, role, or avatar) must still surface.
          pushStatic(userItem, recorded.isSelfSent ? inSlice : recorded.entry.emit);
        }
      }
      working.push(recorded.entry);
      if (recorded.external) hasExternalContent = true;
      break;
    }

    case 'edit': {
      const res = ledger.applyEdit({ base, inSlice, payload });
      if (res.item) pushStatic(res.item, true, res.external);
      break;
    }

    case 'delete': {
      const del = ledger.applyDelete({ base, inSlice, payload });
      if (del) pushStatic(del, true, false);
      break;
    }

    case 'reaction': {
      const delta = ledger.applyReaction({ base, inSlice, payload });
      if (delta) working.push(delta);
      break;
    }

    case 'message_enrich': {
      const delta = ledger.applyEnrich({ eventId: id, base, inSlice, payload });
      if (delta) working.push(delta);
      break;
    }

    case 'chat_profile': {
      const item = profiles.trackChatProfile(payload, base, ledger.hasVisibleMessage);
      if (item) pushStatic(item, inSlice, payload.origin === 'live');
      break;
    }

    case 'service': {
      const item: TimelineItem = payload.action.action === 'members_joined'
        ? {
            ...base,
            kind: 'members_joined',
            ...(payload.actor ? { actor: payload.actor } : {}),
            members: payload.action.members,
          }
        : {
            ...base,
            kind: 'member_left',
            ...(payload.actor ? { actor: payload.actor } : {}),
            member: payload.action.member,
          };
      pushStatic(item, inSlice, false);
      break;
    }

    case 'task_completed':
      pushStatic({
        ...base,
        kind: 'task_completed',
        taskId: payload.taskId,
        taskType: payload.taskType,
        ...(payload.intention ? { intention: payload.intention } : {}),
        finalSummary: payload.finalSummary,
        ...(payload.outputId !== undefined ? { outputId: payload.outputId } : {}),
      }, inSlice, true);
      break;

    case 'agent_message':
      pushStatic({
        ...base,
        kind: 'agent_message',
        fromAgentId: payload.fromAgentId,
        messageType: payload.messageType,
        content: payload.content,
        final: payload.final,
      }, inSlice, true);
      break;

    case 'tool_call':
      pushStatic({
        ...base,
        kind: 'tool_call',
        callId: payload.callId,
        name: payload.name,
        args: payload.args,
        ...(payload.result !== undefined ? { result: payload.result } : {}),
      }, inSlice && !excludeSelfGenerated, false);
      break;

    case 'sticker_pack_updated':
      pushStatic(
        'deleted' in payload && payload.deleted
          ? {
              ...base,
              kind: 'sticker_pack_updated',
              packId: payload.packId,
              title: payload.title,
              changes: payload.changes,
              ...(payload.group ? { group: true } : {}),
              deleted: true,
            }
          : 'removed' in payload && payload.removed
            ? {
                ...base,
                kind: 'sticker_pack_updated',
                packId: payload.packId,
                title: payload.title,
                changes: payload.changes,
                ...(payload.group ? { group: true } : {}),
                removed: true,
              }
            : {
                ...base,
                kind: 'sticker_pack_updated',
                packId: payload.packId,
                title: payload.title,
                stickerCount: payload.stickerCount,
                animatedCount: payload.animatedCount,
                pageCount: payload.pageCount,
                summary: payload.summary,
                changes: payload.changes,
                ...(payload.group ? { group: true } : {}),
              },
        inSlice,
        false,
      );
      break;
    }
  }

  const items: TimelineItem[] = [];
  for (const entry of working) {
    if (!entry.emit) continue;
    if (entry.kind === 'static') {
      items.push(entry.item);
    } else if (entry.kind === 'message') {
      items.push(finalizeMessageEntry(entry));
    } else if (entry.kind === 'reaction_update') {
      const finalized = finalizeReactionDelta(entry);
      if (finalized) items.push(finalized);
    } else {
      const finalized = finalizeLinkPreviewDelta(entry);
      if (finalized) items.push(finalized);
    }
  }

  return { items, lastCursor, hasExternalContent };
};

/** Converts durable append-only subagent domain events into a `TimelineResult`. */
export const reduceSubagentEvents = (
  events: readonly SubagentEventRecord[],
  options: ReduceSubagentEventsOptions,
): TimelineResult => {
  const afterEventId = options.slice?.afterEventId;
  const excludeSelfGenerated = options.slice?.excludeSelfGenerated ?? false;
  const utcOffsetMin = options.utcOffsetMin ?? 0;

  const items: TimelineItem[] = [];
  let lastCursor = afterEventId ?? 0;
  let hasExternalContent = false;

  for (const record of events) {
    if (record.id > lastCursor) lastCursor = record.id;
    if (afterEventId !== undefined && record.id <= afterEventId) continue;

    const base: TimelineBase = {
      receivedAtMs: record.createdAt,
      timestampSec: Math.floor(record.createdAt / 1000),
      utcOffsetMin,
      cacheGroup: 0,
    };

    const payload = record.payload;
    switch (payload.type) {
    case 'start':
      // Mission brief is pinned as the window header on SubagentRecord; `start` only opens the timeline.
      hasExternalContent = true;
      break;
    case 'instruction':
    case 'status_request':
      items.push({
        ...base,
        kind: 'subagent_inbox',
        subagentId: options.subagentId,
        eventId: record.id,
        payload,
      });
      hasExternalContent = true;
      break;
    case 'task_completed':
      items.push({
        ...base,
        kind: 'task_completed',
        taskId: payload.taskId,
        taskType: payload.taskType,
        ...(payload.intention ? { intention: payload.intention } : {}),
        finalSummary: payload.finalSummary,
        ...(payload.outputId !== undefined ? { outputId: payload.outputId } : {}),
      });
      hasExternalContent = true;
      break;
    case 'tool_call':
      if (!excludeSelfGenerated) {
        items.push({
          ...base,
          kind: 'tool_call',
          callId: payload.callId,
          name: payload.name,
          args: payload.args,
          ...(payload.result !== undefined ? { result: payload.result } : {}),
        });
      }
      break;
    case 'assistant':
      if (!excludeSelfGenerated && payload.text.trim().length > 0)
        items.push({ ...base, kind: 'subagent_assistant', text: payload.text });
      break;
    }
  }

  return { items, lastCursor, hasExternalContent };
};
