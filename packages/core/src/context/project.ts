import { imageCacheKey, mergeLinkPreviews } from '@cahciua/contracts';
import type {
  ChatLinkPreview,
  ContextPass,
  ContextPassSegment,
  ContextSegment,
  ContextWindowState,
  ImageDescriber,
  StoredChatEvent,
} from '@cahciua/contracts';

import {
  collectBodyImageSlots,
  isMessageSuppressed,
  renderAgentMessageXml,
  renderDeleteDeltaXml,
  renderEditDeltaSegment,
  renderLinkPreviewAddedDeltaSegment,
  renderMessageSegment,
  renderServiceXml,
  renderTaskCompletedXml,
  renderToolCallXml,
  segmentsToXml,
} from './format';
import type {
  ContextBuildParams,
  DescriptionLookup,
  EditDeltaRenderInput,
  IndexedLinkPreview,
  LinkPreviewAddedDeltaRenderInput,
  MessageRenderInput,
} from './format';
import { createChatProfilePass } from './passes/chat-profile';
import { createUserProfilePass } from './passes/user-profile';

type ImageBudgetStrategy = 'exact' | 'batch' | 'headroom';

interface ContextImageBudget {
  maxImagesAllowed?: number;
  describeImage?: ImageDescriber;
  /**
   * Overflow downgrade strategy when images exceed a positive `maxImagesAllowed`
   * (`0` always downgrades all images; see `computeImageDowngradeCount`):
   * - `'exact'` (default): keep the newest `maxImagesAllowed` images.
   * - `'batch'`: downgrade in fixed strides so stateless full-window projections
   *   (Probe) keep prior prefixes byte-immutable across consecutive images until
   *   the next batch boundary.
   * - `'headroom'`: drop to half-cap headroom so a fresh stateful session seed
   *   can absorb subsequent images before the next re-seed.
   */
  strategy?: ImageBudgetStrategy;
}

export interface ContextBuildOptions {
  /**
   * Ascending event-ID checkpoints already observed by the model.
   * Within a checkpoint bucket, `edit`, `delete`, `message_enrich`, and
   * consecutive same-origin `chat_profile` runs fold in place; across
   * checkpoints, prior entries stay byte-immutable for KV prompt caching and
   * target mutations append `<message-edited>`, `<message-deleted>`, or
   * `<link-preview-added>` deltas. Defaults to `[]`.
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

export const formatImageDescriptionText = (altText: string): string =>
  `[Image description: ${altText}]`;

export const computeImageDowngradeCount = (
  totalImages: number,
  maxImagesAllowed: number,
  strategy: ImageBudgetStrategy = 'exact',
): number => {
  if (totalImages <= maxImagesAllowed)
    return 0;
  if (maxImagesAllowed === 0)
    return totalImages;
  if (strategy === 'exact')
    return totalImages - maxImagesAllowed;
  const keepTarget = Math.max(1, Math.floor(maxImagesAllowed / 2));
  if (strategy === 'headroom')
    return totalImages - keepTarget;
  const stride = maxImagesAllowed - keepTarget + 1;
  const batches = Math.ceil((totalImages - maxImagesAllowed) / stride);
  return batches * stride;
};

interface WorkingMessage extends MessageRenderInput {
  readonly kind: 'message';
  readonly bucket: number;
}

interface WorkingEditedDelta extends EditDeltaRenderInput {
  readonly kind: 'message_edited';
  readonly bucket: number;
  plainText: string;
}

interface WorkingLinkPreviewAddedDelta extends LinkPreviewAddedDeltaRenderInput {
  readonly kind: 'link_preview_added';
  readonly bucket: number;
  linkPreviews: IndexedLinkPreview[];
}

interface WorkingSegmentEntry {
  readonly kind: 'segment';
  readonly bucket: number;
  readonly segment: ContextPassSegment;
}

type WorkingEntry =
  | WorkingMessage
  | WorkingEditedDelta
  | WorkingLinkPreviewAddedDelta
  | WorkingSegmentEntry;

type ProjectedDelta =
  | Omit<WorkingEditedDelta, 'bucket'>
  | {
    readonly kind: 'link_preview_added';
    readonly entry: Omit<WorkingLinkPreviewAddedDelta, 'bucket'>;
    readonly mergedPreviews: ChatLinkPreview[];
  }
  | {
    readonly kind: 'message_deleted';
    readonly messageId: string;
    readonly segment: ContextPassSegment;
  };

const freezeBucket = (eventId: number, checkpoints: readonly number[]): number => {
  let bucket = 0;
  while (bucket < checkpoints.length && eventId > checkpoints[bucket]!) bucket++;
  return bucket;
};

export const isExternalActor = (
  actorId: string | undefined,
  botUserId: string | undefined,
  blockedUserIds?: ReadonlySet<string>,
): boolean =>
  !(botUserId && actorId === botUserId)
  && !(actorId && blockedUserIds?.has(actorId));

const coalesceIndexedLinkPreviews = (
  existing: readonly IndexedLinkPreview[],
  incoming: readonly IndexedLinkPreview[],
): IndexedLinkPreview[] => {
  const byIndex = new Map<number, ChatLinkPreview>();
  for (const item of existing) byIndex.set(item.index, item.preview);
  for (const item of incoming) byIndex.set(item.index, item.preview);
  return [...byIndex.entries()]
    .sort(([a], [b]) => a - b)
    .map(([index, preview]) => ({ index, preview }));
};

interface BucketState {
  messages: Map<string, WorkingMessage>;
  edits: Map<string, WorkingEditedDelta>;
  linkPreviewDeltas: Map<string, WorkingLinkPreviewAddedDelta>;
  deletes: Set<string>;
}

/**
 * Enforces cross-bucket immutability by construction: mutable lookup handles
 * are partitioned by checkpoint bucket, so cross-bucket events cannot mutate
 * entries from another bucket even when `(receivedAtMs, id)` ordering is
 * non-monotonic in `id`.
 */
const createProjectionZones = () => {
  const entries: WorkingEntry[] = [];
  const seenMessageIds = new Set<string>();
  const buckets = new Map<number, BucketState>();

  const getBucket = (bucket: number): BucketState => {
    let state = buckets.get(bucket);
    if (!state) {
      state = {
        messages: new Map(),
        edits: new Map(),
        linkPreviewDeltas: new Map(),
        deletes: new Set(),
      };
      buckets.set(bucket, state);
    }
    return state;
  };

  const removeEntry = (entry: WorkingEntry): void => {
    const idx = entries.indexOf(entry);
    if (idx === -1) throw new Error('Active projection entry missing from entries');
    entries.splice(idx, 1);
  };

  return {
    getEntryCount: (): number => entries.length,

    hasOtherBucketMessage: (bucket: number, messageId: string): boolean =>
      seenMessageIds.has(messageId) && !buckets.get(bucket)?.messages.has(messageId),

    getActiveMessage: (bucket: number, messageId: string): WorkingMessage | undefined =>
      buckets.get(bucket)?.messages.get(messageId),

    addActiveMessage: (bucket: number, entry: Omit<WorkingMessage, 'bucket'>): void => {
      const withBucket: WorkingMessage = { ...entry, bucket };
      entries.push(withBucket);
      getBucket(bucket).messages.set(withBucket.payload.messageId, withBucket);
      seenMessageIds.add(withBucket.payload.messageId);
    },

    removeActiveMessage: (bucket: number, entry: WorkingMessage): void => {
      removeEntry(entry);
      buckets.get(bucket)?.messages.delete(entry.payload.messageId);
      seenMessageIds.delete(entry.payload.messageId);
    },

    appendSegment: (bucket: number, segment: ContextPassSegment): void => {
      entries.push({ kind: 'segment', bucket, segment });
    },

    commitDelta: (bucket: number, delta: ProjectedDelta): void => {
      const state = getBucket(bucket);
      switch (delta.kind) {
      case 'message_edited': {
        const priorLp = state.linkPreviewDeltas.get(delta.messageId);
        if (priorLp) {
          removeEntry(priorLp);
          state.linkPreviewDeltas.delete(delta.messageId);
        }
        const existingEdit = state.edits.get(delta.messageId);
        if (existingEdit) {
          existingEdit.sender = delta.sender;
          existingEdit.receivedAtMs = delta.receivedAtMs;
          existingEdit.timestampSec = delta.timestampSec;
          existingEdit.utcOffsetMin = delta.utcOffsetMin;
          existingEdit.content = delta.content;
          existingEdit.plainText = delta.plainText;
          existingEdit.attachments = delta.attachments;
          existingEdit.linkPreviews = delta.linkPreviews;
          return;
        }
        const withBucket: WorkingEditedDelta = { ...delta, bucket };
        entries.push(withBucket);
        state.edits.set(delta.messageId, withBucket);
        return;
      }
      case 'link_preview_added': {
        const { entry, mergedPreviews } = delta;
        const existingEdit = state.edits.get(entry.messageId);
        if (existingEdit) {
          existingEdit.linkPreviews = mergedPreviews;
          return;
        }
        const existingLp = state.linkPreviewDeltas.get(entry.messageId);
        if (existingLp) {
          existingLp.receivedAtMs = entry.receivedAtMs;
          existingLp.timestampSec = entry.timestampSec;
          existingLp.utcOffsetMin = entry.utcOffsetMin;
          existingLp.linkPreviews = coalesceIndexedLinkPreviews(existingLp.linkPreviews, entry.linkPreviews);
          return;
        }
        const withBucket: WorkingLinkPreviewAddedDelta = { ...entry, bucket };
        entries.push(withBucket);
        state.linkPreviewDeltas.set(entry.messageId, withBucket);
        return;
      }
      case 'message_deleted': {
        const pendingEdit = state.edits.get(delta.messageId);
        if (pendingEdit) {
          removeEntry(pendingEdit);
          state.edits.delete(delta.messageId);
        }
        const pendingLp = state.linkPreviewDeltas.get(delta.messageId);
        if (pendingLp) {
          removeEntry(pendingLp);
          state.linkPreviewDeltas.delete(delta.messageId);
        }
        if (!state.deletes.has(delta.messageId)) {
          state.deletes.add(delta.messageId);
          entries.push({ kind: 'segment', bucket, segment: delta.segment });
        }
        return;
      }
      }
    },

    finalize: (): WorkingEntry[] => entries,
  };
};

const projectWorkingEntries = (
  events: readonly StoredChatEvent[],
  params: ContextBuildParams = {},
  options: ContextBuildOptions = {},
): { entries: WorkingEntry[]; lastFedEventId: number; hasExternalEvents: boolean } => {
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
  const zones = createProjectionZones();
  const selfSentIds = new Set<string>();
  const deletedMessageIds = new Set<string>();
  const linkPreviewsByMessageId = new Map<string, readonly ChatLinkPreview[]>();

  let lastFedEventId = 0;
  let hasExternalEvents = false;

  const recordMessageLinkPreviews = (
    messageId: string,
    isSelfSent: boolean | undefined,
    incoming: readonly ChatLinkPreview[] | undefined,
  ): void => {
    if (isSelfSent && linkPreviewsByMessageId.has(messageId)) {
      if (incoming && incoming.length > 0) {
        const merged = mergeLinkPreviews(linkPreviewsByMessageId.get(messageId), incoming);
        if (merged.changed) linkPreviewsByMessageId.set(messageId, merged.previews);
      }
      return;
    }
    linkPreviewsByMessageId.set(messageId, incoming ?? []);
  };

  const emitAtWindowStart = emitAfterId === 0;
  for (const pass of passes) {
    const injected = pass.onWindowStart?.(state, emitAtWindowStart);
    if (emitAtWindowStart && injected) {
      for (const seg of injected) zones.appendSegment(0, seg);
    }
  }

  const runPasses = (
    hook: 'beforeEvent' | 'afterEvent',
    stored: StoredChatEvent,
    curBucket: number,
    emit: boolean,
  ): void => {
    for (const pass of passes) {
      const injected = pass[hook]?.(stored, state, emit);
      if (emit && injected) {
        for (const seg of injected) zones.appendSegment(curBucket, seg);
      }
    }
  };

  const applyNonMessageEvent = (stored: StoredChatEvent, curBucket: number, emit: boolean): boolean => {
    const { id, event } = stored;
    const p = event.payload;

    if (p.type === 'edit') {
      const sender = p.sender
        ?? state.messageSnapshots.get(p.messageId)?.sender
        ?? params.lookupMessageSnapshot?.(p.messageId, id)?.sender;
      state.messageSnapshots.set(p.messageId, { sender, content: p.content, plainText: p.plainText });
      linkPreviewsByMessageId.set(p.messageId, p.linkPreviews ?? []);
      if (!emit) return false;
      if (excludeSelfActions && selfSentIds.has(p.messageId)) return false;
      if (sender?.id && params.blockedUserIds?.has(sender.id)) return false;

      const mutableTarget = zones.getActiveMessage(curBucket, p.messageId);
      if (mutableTarget) {
        mutableTarget.payload = {
          ...mutableTarget.payload,
          content: p.content,
          plainText: p.plainText,
          attachments: p.attachments,
          linkPreviews: p.linkPreviews,
        };
        mutableTarget.edited = {
          atSec: event.timestampSec,
          utcOffsetMin: event.utcOffsetMin,
        };
        return true;
      }

      zones.commitDelta(curBucket, {
        kind: 'message_edited',
        messageId: p.messageId,
        sender,
        receivedAtMs: event.receivedAtMs,
        timestampSec: event.timestampSec,
        utcOffsetMin: event.utcOffsetMin,
        content: p.content,
        plainText: p.plainText,
        attachments: p.attachments,
        ...(p.linkPreviews ? { linkPreviews: p.linkPreviews } : {}),
      });
      return true;
    }

    if (p.type === 'message_enrich') {
      if (!p.linkPreviews || p.linkPreviews.length === 0) return false;
      const merged = mergeLinkPreviews(linkPreviewsByMessageId.get(p.messageId), p.linkPreviews);
      if (merged.changed)
        linkPreviewsByMessageId.set(p.messageId, merged.previews);
      if (!emit) return false;

      const mutableTarget = zones.getActiveMessage(curBucket, p.messageId);
      if (mutableTarget) {
        if (merged.changed)
          mutableTarget.payload = { ...mutableTarget.payload, linkPreviews: merged.previews };
        return true;
      }

      if (!merged.changed || deletedMessageIds.has(p.messageId)) return false;
      const sender = state.messageSnapshots.get(p.messageId)?.sender
        ?? params.lookupMessageSnapshot?.(p.messageId, id)?.sender;
      if (sender?.id && params.blockedUserIds?.has(sender.id)) return false;

      const addedOrUpdated = merged.changedIndices.map(index => ({
        index,
        preview: merged.previews[index]!,
      }));
      zones.commitDelta(curBucket, {
        kind: 'link_preview_added',
        entry: {
          kind: 'link_preview_added',
          messageId: p.messageId,
          receivedAtMs: event.receivedAtMs,
          timestampSec: event.timestampSec,
          utcOffsetMin: event.utcOffsetMin,
          linkPreviews: addedOrUpdated,
        },
        mergedPreviews: merged.previews,
      });
      return true;
    }

    if (p.type === 'delete') {
      for (const messageId of p.messageIds) deletedMessageIds.add(messageId);
      if (!emit) return false;
      for (const messageId of p.messageIds) {
        const mutableTarget = zones.getActiveMessage(curBucket, messageId);
        if (mutableTarget) {
          mutableTarget.deleted = true;
          continue;
        }
        zones.commitDelta(curBucket, {
          kind: 'message_deleted',
          messageId,
          segment: {
            receivedAtMs: event.receivedAtMs,
            content: [{
              type: 'text',
              text: renderDeleteDeltaXml(messageId, event.timestampSec, event.utcOffsetMin),
            }],
          },
        });
      }
      return p.messageIds.length > 0;
    }

    if (p.type === 'service') {
      if (emit) {
        zones.appendSegment(curBucket, {
          receivedAtMs: event.receivedAtMs,
          content: [{ type: 'text', text: renderServiceXml(p, event.timestampSec, event.utcOffsetMin, params) }],
        });
        if (isExternalActor(p.actor?.id, params.botUserId, params.blockedUserIds)) hasExternalEvents = true;
      }
      return emit;
    }

    if (p.type === 'task_completed') {
      if (!emit) return false;
      zones.appendSegment(curBucket, {
        receivedAtMs: event.receivedAtMs,
        content: [{ type: 'text', text: renderTaskCompletedXml(p, event.timestampSec, event.utcOffsetMin) }],
      });
      hasExternalEvents = true;
      return true;
    }

    if (p.type === 'agent_message') {
      if (!emit) return false;
      zones.appendSegment(curBucket, {
        receivedAtMs: event.receivedAtMs,
        content: [{ type: 'text', text: renderAgentMessageXml(p, event.timestampSec, event.utcOffsetMin) }],
      });
      hasExternalEvents = true;
      return true;
    }

    // tool_call: visible in full-window views (Probe, Compaction, Seed); skipped in warm deltas.
    if (p.type !== 'tool_call' || !emit || excludeSelfActions) return false;
    zones.appendSegment(curBucket, {
      receivedAtMs: event.receivedAtMs,
      content: [{ type: 'text', text: renderToolCallXml(p, event.receivedAtMs) }],
    });
    return true;
  };

  for (let idx = 0; idx < windowEvents.length; idx++) {
    const stored = windowEvents[idx]!;
    const { id, event } = stored;
    const p = event.payload;

    const curBucket = freezeBucket(id, frozenCheckpoints);
    const emit = id > emitAfterId;
    lastFedEventId = Math.max(lastFedEventId, id);

    if (p.type === 'chat_profile') {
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
      const beforeCount = zones.getEntryCount();
      runPasses('beforeEvent', finalStored, curBucket, emit);
      const emitted = emit && zones.getEntryCount() > beforeCount;
      if (emitted && hasLiveExternal) hasExternalEvents = true;
      runPasses('afterEvent', finalStored, curBucket, emitted);
      continue;
    }

    if (p.type === 'message') {
      if (p.isSelfSent) selfSentIds.add(p.messageId);
      const suppressed = excludeSelfActions && selfSentIds.has(p.messageId);
      const existingActive = zones.getActiveMessage(curBucket, p.messageId);

      if (suppressed) {
        // Reverse-order echo race in the active bucket: drop earlier non-self entry.
        if (existingActive) zones.removeActiveMessage(curBucket, existingActive);
        state.messageSnapshots.set(p.messageId, { sender: p.sender, content: p.content, plainText: p.plainText });
        recordMessageLinkPreviews(p.messageId, p.isSelfSent, p.linkPreviews);
        continue;
      }

      if (existingActive) {
        if (p.isSelfSent) existingActive.payload = { ...existingActive.payload, isSelfSent: true };
        else if (existingActive.payload.isSelfSent) {
          existingActive.timestampSec = event.timestampSec;
          existingActive.utcOffsetMin = event.utcOffsetMin;
          existingActive.payload = { ...p, isSelfSent: true };
        }
        state.messageSnapshots.set(p.messageId, { sender: p.sender, content: p.content, plainText: p.plainText });
        linkPreviewsByMessageId.set(p.messageId, existingActive.payload.linkPreviews ?? []);
        continue;
      }

      if (zones.hasOtherBucketMessage(curBucket, p.messageId)) {
        // Late duplicate/echo for a frozen message: refresh snapshot only so the
        // frozen prefix stays immutable.
        state.messageSnapshots.set(p.messageId, { sender: p.sender, content: p.content, plainText: p.plainText });
        continue;
      }

      const isExternal = !p.isSelfSent && isExternalActor(p.sender?.id, params.botUserId, params.blockedUserIds);

      if (!p.isSelfSent) runPasses('beforeEvent', stored, curBucket, emit);
      if (p.sender && isExternal) state.seenUsers.set(p.sender.id, p.sender);
      state.messageSnapshots.set(p.messageId, { sender: p.sender, content: p.content, plainText: p.plainText });
      recordMessageLinkPreviews(p.messageId, p.isSelfSent, p.linkPreviews);
      if (emit) {
        const replySnap = p.replyToMessageId
          ? (state.messageSnapshots.get(p.replyToMessageId) ?? params.lookupMessageSnapshot?.(p.replyToMessageId, id))
          : undefined;
        zones.addActiveMessage(curBucket, {
          kind: 'message',
          receivedAtMs: event.receivedAtMs,
          timestampSec: event.timestampSec,
          utcOffsetMin: event.utcOffsetMin,
          payload: p,
          ...(replySnap?.sender ? { replyToSender: replySnap.sender } : {}),
          ...(replySnap?.content.length ? { replyToContent: replySnap.content } : {}),
        });

        if (isExternal) hasExternalEvents = true;
      }
      if (!p.isSelfSent) runPasses('afterEvent', stored, curBucket, emit);
      continue;
    }

    runPasses('beforeEvent', stored, curBucket, emit);
    const afterEmit = applyNonMessageEvent(stored, curBucket, emit);
    runPasses('afterEvent', stored, curBucket, afterEmit);
  }

  return { entries: zones.finalize(), lastFedEventId, hasExternalEvents };
};

interface EntryDowngrades {
  attachments?: Map<number, string>;
  linkPreviews?: Map<number, string>;
  pieces?: Map<number, string>;
}

interface ProjectedImageSlot {
  entryIdx: number;
  bucket: keyof EntryDowngrades;
  index: number;
  buffer: Buffer;
  caption: string;
}

const entryReceivedAtMs = (entry: WorkingEntry): number =>
  entry.kind === 'segment' ? entry.segment.receivedAtMs : entry.receivedAtMs;

const collectImageSlots = (
  entries: readonly WorkingEntry[],
  params: ContextBuildParams,
): ProjectedImageSlot[] => {
  const slots: ProjectedImageSlot[] = [];

  for (let entryIdx = 0; entryIdx < entries.length; entryIdx++) {
    const entry = entries[entryIdx]!;
    if (entry.kind === 'message') {
      if (isMessageSuppressed(entry, params)) continue;
      for (const slot of collectBodyImageSlots(entry.payload.attachments, entry.payload.linkPreviews, entry.payload.plainText))
        slots.push({ entryIdx, ...slot });
      continue;
    }

    if (entry.kind === 'message_edited') {
      for (const slot of collectBodyImageSlots(entry.attachments, entry.linkPreviews, entry.plainText))
        slots.push({ entryIdx, ...slot });
      continue;
    }

    if (entry.kind === 'link_preview_added') {
      for (const slot of collectBodyImageSlots([], entry.linkPreviews.map(item => item.preview), ''))
        slots.push({ entryIdx, ...slot });
      continue;
    }

    if (entry.segment.imageBudget) {
      for (let slotIdx = 0; slotIdx < entry.segment.imageBudget.slots.length; slotIdx++) {
        const slot = entry.segment.imageBudget.slots[slotIdx]!;
        slots.push({
          entryIdx,
          bucket: 'pieces',
          index: slotIdx,
          buffer: slot.buffer,
          caption: slot.caption ?? '',
        });
      }
      continue;
    }

    for (let pieceIdx = 0; pieceIdx < entry.segment.content.length; pieceIdx++) {
      const piece = entry.segment.content[pieceIdx]!;
      if (piece.type === 'image')
        slots.push({ entryIdx, bucket: 'pieces', index: pieceIdx, buffer: piece.data, caption: '' });
    }
  }

  return slots;
};

const renderWorkingEntries = (
  entries: readonly WorkingEntry[],
  params: ContextBuildParams,
  downgradedByEntry?: ReadonlyMap<number, EntryDowngrades>,
): ContextSegment[] =>
  entries.map((entry, entryIdx) => {
    const downgraded = downgradedByEntry?.get(entryIdx);
    const cacheGroup = entry.bucket;
    if (entry.kind === 'message')
      return { ...renderMessageSegment(entry, params, downgraded), cacheGroup };
    if (entry.kind === 'message_edited')
      return { ...renderEditDeltaSegment(entry, params, downgraded), cacheGroup };
    if (entry.kind === 'link_preview_added')
      return { ...renderLinkPreviewAddedDeltaSegment(entry, downgraded), cacheGroup };
    const { segment } = entry;
    const downgradedPieces = downgraded?.pieces;
    if (!downgradedPieces) {
      return {
        receivedAtMs: segment.receivedAtMs,
        content: segment.content,
        cacheGroup,
      };
    }
    if (segment.imageBudget) {
      return {
        receivedAtMs: segment.receivedAtMs,
        content: segment.imageBudget.render(downgradedPieces),
        cacheGroup,
      };
    }
    return {
      receivedAtMs: segment.receivedAtMs,
      content: segment.content.map((piece, pieceIdx) => {
        const alt = downgradedPieces.get(pieceIdx);
        return alt !== undefined ? { type: 'text', text: formatImageDescriptionText(alt) } : piece;
      }),
      cacheGroup,
    };
  });

const recordEntryDowngrade = (
  downgradedByEntry: Map<number, EntryDowngrades>,
  slot: ProjectedImageSlot,
  altText: string,
): void => {
  let entryDowngrades = downgradedByEntry.get(slot.entryIdx);
  if (!entryDowngrades) {
    entryDowngrades = {};
    downgradedByEntry.set(slot.entryIdx, entryDowngrades);
  }
  const map = entryDowngrades[slot.bucket] ?? (entryDowngrades[slot.bucket] = new Map<number, string>());
  map.set(slot.index, altText);
};

const renderEntriesWithImageBudget = async (
  entries: readonly WorkingEntry[],
  params: ContextBuildParams,
  budget: ContextImageBudget,
): Promise<ContextSegment[]> => {
  if (budget.maxImagesAllowed === undefined)
    return renderWorkingEntries(entries, params);

  const slots = collectImageSlots(entries, params);
  const downgradeCount = computeImageDowngradeCount(
    slots.length,
    budget.maxImagesAllowed,
    budget.strategy,
  );
  if (downgradeCount === 0)
    return renderWorkingEntries(entries, params);

  const { describeImage } = budget;
  if (!describeImage)
    throw new Error('Cannot downgrade context images: imageToText is not configured');

  const targetSlots = slots.slice(0, downgradeCount);
  const descriptions = await Promise.all(
    targetSlots.map(slot => describeImage({
      buffer: slot.buffer,
      ...(slot.caption ? { caption: slot.caption } : {}),
    })),
  );

  const downgradedByEntry = new Map<number, EntryDowngrades>();
  for (let i = 0; i < targetSlots.length; i++)
    recordEntryDowngrade(downgradedByEntry, targetSlots[i]!, descriptions[i]!);

  return renderWorkingEntries(entries, params, downgradedByEntry);
};

interface CachedImageBudgetOptions {
  maxImagesAllowed: number;
  strategy?: ImageBudgetStrategy;
  lookupImageDescription?: DescriptionLookup;
}

const renderEntriesWithCachedImageBudget = (
  entries: readonly WorkingEntry[],
  params: ContextBuildParams,
  budget: CachedImageBudgetOptions,
  getDefaultSegments: () => ContextSegment[],
): ContextSegment[] => {
  if (!budget.lookupImageDescription)
    return getDefaultSegments();

  const slots = collectImageSlots(entries, params);
  const downgradeCount = computeImageDowngradeCount(
    slots.length,
    budget.maxImagesAllowed,
    budget.strategy,
  );
  if (downgradeCount === 0)
    return getDefaultSegments();

  const downgradedByEntry = new Map<number, EntryDowngrades>();
  for (let i = 0; i < downgradeCount; i++) {
    const slot = slots[i]!;
    const cached = budget.lookupImageDescription(imageCacheKey(slot.buffer));
    if (cached?.altText) recordEntryDowngrade(downgradedByEntry, slot, cached.altText);
  }

  return downgradedByEntry.size > 0
    ? renderWorkingEntries(entries, params, downgradedByEntry)
    : getDefaultSegments();
};

export const projectContext = (
  events: readonly StoredChatEvent[],
  params: ContextBuildParams = {},
  options: ContextBuildOptions = {},
) => {
  const { entries, lastFedEventId, hasExternalEvents } = projectWorkingEntries(events, params, options);
  let defaultSegments: ContextSegment[] | undefined;
  const getDefaultSegments = (): ContextSegment[] => {
    defaultSegments ??= renderWorkingEntries(entries, params);
    return defaultSegments;
  };
  return {
    get segments(): ContextSegment[] {
      return getDefaultSegments();
    },
    lastFedEventId,
    hasExternalEvents,
    renderWithCachedImageBudget: (budget: CachedImageBudgetOptions): ContextSegment[] =>
      renderEntriesWithCachedImageBudget(entries, params, budget, getDefaultSegments),
    renderSliceWithImageBudget: async (
      selectReceivedAtMs: (receivedAtMs: number) => boolean,
      imageBudget: ContextImageBudget,
    ): Promise<ContextSegment[]> =>
      await renderEntriesWithImageBudget(
        entries.filter(entry => selectReceivedAtMs(entryReceivedAtMs(entry))),
        params,
        imageBudget,
      ),
  };
};

export const buildContext = (
  events: readonly StoredChatEvent[],
  params: ContextBuildParams = {},
  options: ContextBuildOptions = {},
): ContextBuildResult => {
  const { entries, lastFedEventId, hasExternalEvents } = projectWorkingEntries(events, params, options);
  return {
    segments: renderWorkingEntries(entries, params),
    lastFedEventId,
    hasExternalEvents,
  };
};

export const buildContextWithImageBudget = async (
  events: readonly StoredChatEvent[],
  params: ContextBuildParams,
  options: ContextBuildOptions & { imageBudget: ContextImageBudget },
): Promise<ContextBuildResult> => {
  const { entries, lastFedEventId, hasExternalEvents } = projectWorkingEntries(events, params, options);
  return {
    segments: await renderEntriesWithImageBudget(entries, params, options.imageBudget),
    lastFedEventId,
    hasExternalEvents,
  };
};

export const renderOldMessagesXml = async (
  events: readonly StoredChatEvent[],
  params: ContextBuildParams = {},
  describeImage?: ImageDescriber,
): Promise<string> => {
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
  const { segments } = describeImage
    ? await buildContextWithImageBudget(filtered, params, {
      frozenCheckpoints: [],
      passes: [],
      imageBudget: { maxImagesAllowed: 0, describeImage },
    })
    : buildContext(filtered, params, { frozenCheckpoints: [], passes: [] });
  return segmentsToXml(segments);
};
