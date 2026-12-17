import { formatTimestamp, measureChatEventTokenCosts } from '@cahciua/context';
import type { StoredChatEvent } from '@cahciua/contracts';
import type { CompactionAnchor } from '@cahciua/prompts';

import type { CompactionConfig } from '../config/config';

export interface SelectedCompactionBreakpoint {
  /** Inclusive `events.id` where the next verbatim window starts. */
  readonly nextCursorEventId: number;
  /** First kept external message metadata used to anchor live cache-friendly compaction (embedded only when `nextCursorEventId <= lastFedCursor`). */
  readonly anchor?: CompactionAnchor;
}

const ANCHOR_SNIPPET_MAX_CHARS = 80;

const pickNonEmpty = (...values: readonly (string | undefined)[]): string | undefined =>
  values.find(v => v !== undefined && v !== '');

const buildAnchorForEvent = (stored: StoredChatEvent): CompactionAnchor | undefined => {
  const p = stored.event.payload;
  if (p.type !== 'message') return undefined;
  const senderName = p.sender
    ? pickNonEmpty(p.sender.displayName, p.sender.username, p.sender.id)
    : undefined;
  const rawSnippet = p.plainText.replace(/\s+/g, ' ').trim();
  const snippet = rawSnippet.length > ANCHOR_SNIPPET_MAX_CHARS
    ? `${rawSnippet.slice(0, ANCHOR_SNIPPET_MAX_CHARS)}…`
    : (rawSnippet || '[media]');
  return {
    messageId: p.messageId,
    timestampIso: formatTimestamp(stored.event.timestampSec, stored.event.utcOffsetMin),
    ...(senderName ? { senderName } : {}),
    snippet,
  };
};

/**
 * Builds an O(N) difference-array mask where `mask[idx] > 0` iff splitting right
 * before `events[idx]` would cut inside an interleaved or contiguous `mediaGroupId` album.
 */
const buildAlbumSplitMask = (events: readonly StoredChatEvent[]): Int32Array => {
  const n = events.length;
  const spans = new Map<string, { start: number; end: number }>();
  for (let i = 0; i < n; i++) {
    const p = events[i]!.event.payload;
    if (p.type === 'message' && p.mediaGroupId) {
      const span = spans.get(p.mediaGroupId);
      if (span) span.end = i;
      else spans.set(p.mediaGroupId, { start: i, end: i });
    }
  }
  const mask = new Int32Array(n + 1);
  for (const span of spans.values()) {
    if (span.start < span.end) {
      mask[span.start + 1] = mask[span.start + 1]! + 1;
      mask[span.end + 1] = mask[span.end + 1]! - 1;
    }
  }
  let depth = 0;
  for (let i = 0; i <= n; i++) {
    depth += mask[i]!;
    mask[i] = depth;
  }
  return mask;
};

/**
 * Pure deterministic group-chat breakpoint selector: keeps a verbatim recent
 * tail within `[keepMinMessages, keepMaxMessages]` bounded by `keepMaxTokens`
 * (using the single canonical `@cahciua/context` token estimator), never splits
 * a `mediaGroupId` album, excludes folded-deleted and self-sent messages from
 * anchor selection, and prefers the largest natural `timestampSec` silence gap.
 * Under `force: true`, relaxes to halving and finally `evictAll` so overflow
 * recovery always makes progress.
 */
export const selectCompactionBreakpoint = (
  events: readonly StoredChatEvent[],
  policy: CompactionConfig,
  options?: {
    readonly force?: boolean;
    readonly blockedUserIds?: ReadonlySet<string>;
    readonly botUserId?: string;
    readonly maxImagesAllowed?: number;
    readonly eventTokenCosts?: readonly number[];
  },
): SelectedCompactionBreakpoint | null => {
  if (events.length === 0) return null;

  const deletedMessageIds = new Set<string>();
  for (const stored of events) {
    if (stored.event.payload.type === 'delete') {
      for (const msgId of stored.event.payload.messageIds)
        deletedMessageIds.add(msgId);
    }
  }

  const albumMask = buildAlbumSplitMask(events);
  const isAlbumSplit = (idx: number): boolean => albumMask[idx]! > 0;
  const perEventTokens = options?.eventTokenCosts ?? measureChatEventTokenCosts(events, {
    ...(options?.maxImagesAllowed !== undefined ? { maxImagesAllowed: options.maxImagesAllowed } : {}),
    ...(options?.blockedUserIds ? { blockedUserIds: options.blockedUserIds } : {}),
    ...(options?.botUserId !== undefined ? { botUserId: options.botUserId } : {}),
  }).perEvent;

  // Suffix cumulative token & external-message counts.
  const n = events.length;
  const suffixTokens = new Array<number>(n + 1).fill(0);
  const suffixExtMsgs = new Array<number>(n + 1).fill(0);
  const isAnchorable = new Array<boolean>(n).fill(false);

  for (let i = n - 1; i >= 0; i--) {
    const stored = events[i]!;
    const p = stored.event.payload;
    const isSelf = p.type === 'message' && (
      p.isSelfSent === true
      || (options?.botUserId !== undefined && options.botUserId !== '' && p.sender?.id === options.botUserId)
    );
    const isBlocked = p.type === 'message' && Boolean(p.sender?.id && options?.blockedUserIds?.has(p.sender.id));
    const isExtMsg = p.type === 'message' && !isSelf && !isBlocked && !deletedMessageIds.has(p.messageId);
    isAnchorable[i] = isExtMsg && !isAlbumSplit(i);
    suffixTokens[i] = suffixTokens[i + 1]! + perEventTokens[i]!;
    suffixExtMsgs[i] = suffixExtMsgs[i + 1]! + (isExtMsg ? 1 : 0);
  }

  // Collect candidates in `[1, n - 1]` (must evict at least event 0).
  const pickBestGap = (indices: readonly number[]): number | null => {
    if (indices.length === 0) return null;
    let bestIdx = indices[0]!;
    let bestGap = -1;
    for (const idx of indices) {
      const gap = Math.max(0, events[idx]!.event.timestampSec - events[idx - 1]!.event.timestampSec);
      if (gap > bestGap) {
        bestGap = gap;
        bestIdx = idx;
      }
    }
    return bestIdx;
  };

  // Pass 1: Strict policy — `[keepMinMessages, keepMaxMessages]` bounded by `keepMaxTokens`.
  const strictCandidates: number[] = [];
  for (let i = 1; i < n; i++) {
    if (!isAnchorable[i]) continue;
    const keptMsgs = suffixExtMsgs[i]!;
    const keptTokens = suffixTokens[i]!;
    if (keptMsgs >= policy.keepMinMessages && keptMsgs <= policy.keepMaxMessages && keptTokens <= policy.keepMaxTokens)
      strictCandidates.push(i);
  }

  const strictPick = pickBestGap(strictCandidates);
  if (strictPick !== null) {
    return {
      nextCursorEventId: events[strictPick]!.id,
      anchor: buildAnchorForEvent(events[strictPick]!),
    };
  }

  // Pass 2: If total tokens exceed `keepMaxTokens` even at `keepMinMessages`, pick the oldest
  // anchorable boundary that fits `keepMaxTokens` (or fewer than `keepMinMessages` if forced).
  const tokenBoundedCandidates: number[] = [];
  for (let i = 1; i < n; i++) {
    if (!isAnchorable[i]) continue;
    const keptMsgs = suffixExtMsgs[i]!;
    const keptTokens = suffixTokens[i]!;
    if (keptTokens <= policy.keepMaxTokens && keptMsgs <= policy.keepMaxMessages && keptMsgs >= 1)
      tokenBoundedCandidates.push(i);
  }
  if (tokenBoundedCandidates.length > 0 && suffixTokens[0]! > policy.keepMaxTokens) {
    const pick = pickBestGap(tokenBoundedCandidates)!;
    return {
      nextCursorEventId: events[pick]!.id,
      anchor: buildAnchorForEvent(events[pick]!),
    };
  }

  // Pass 2b: Window exceeds `keepMaxTokens` but a long tail of non-external events
  // (tool calls, silent updates, self-sent echoes) leaves no external anchor fitting
  // `keepMaxTokens`. Cut at the oldest non-album boundary within `keepMaxTokens` without
  // an anchor so cold compaction can still advance the cursor.
  if (suffixTokens[0]! > policy.keepMaxTokens) {
    for (let i = 1; i < n; i++) {
      if (!isAlbumSplit(i) && suffixTokens[i]! <= policy.keepMaxTokens)
        return { nextCursorEventId: events[i]!.id };
    }
  }

  if (!options?.force) return null;

  // Pass 3 (`force: true`): Halving fallback (keep newer half without splitting albums).
  const halfStart = Math.floor(n / 2);
  for (let i = Math.max(1, halfStart); i < n; i++) {
    if (!isAlbumSplit(i)) {
      return {
        nextCursorEventId: events[i]!.id,
        ...(isAnchorable[i] ? { anchor: buildAnchorForEvent(events[i]!) } : {}),
      };
    }
  }

  // Pass 4 (`force: true`): Evict entire window so overflow recovery always makes progress.
  return {
    nextCursorEventId: events[n - 1]!.id + 1,
  };
};

export interface ColdCompactionPrefix {
  readonly count: number;
  readonly resolveCut: (maxEvents: number) => number;
}

/**
 * Picks a prefix length `1 <= count <= evictedEvents.length` whose estimated
 * tokens fit within `eventTokenBudget` without splitting `mediaGroupId` albums.
 * Always advances at least one atomic unit so catch-up makes forward progress.
 */
export const selectColdCompactionPrefix = (
  evictedEvents: readonly StoredChatEvent[],
  eventTokenBudget: number,
  options?: {
    readonly maxImagesAllowed?: number;
    readonly blockedUserIds?: ReadonlySet<string>;
    readonly botUserId?: string;
    readonly eventTokenCosts?: readonly number[];
  },
): ColdCompactionPrefix => {
  const n = evictedEvents.length;
  const albumMask = buildAlbumSplitMask(evictedEvents);
  const perEvent = options?.eventTokenCosts ?? measureChatEventTokenCosts(evictedEvents, {
    ...(options?.maxImagesAllowed !== undefined ? { maxImagesAllowed: options.maxImagesAllowed } : {}),
    ...(options?.blockedUserIds ? { blockedUserIds: options.blockedUserIds } : {}),
    ...(options?.botUserId !== undefined ? { botUserId: options.botUserId } : {}),
  }).perEvent;

  let acc = 0;
  let lastSafeCut = 0;
  let count = n;

  for (let i = 0; i < n; i++) {
    acc += perEvent[i]!;
    const cut = i + 1;
    const isSafe = albumMask[cut]! === 0;
    if (acc > eventTokenBudget) {
      if (lastSafeCut > 0) {
        count = lastSafeCut;
        break;
      }
      // First atomic unit already exceeds budget: advance to the first safe cut.
      if (isSafe) {
        count = cut;
        break;
      }
    } else if (isSafe) {
      lastSafeCut = cut;
    }
  }

  const resolveCut = (maxEvents: number): number => {
    const clamped = Math.max(1, Math.min(maxEvents, count));
    if (albumMask[clamped]! === 0) return clamped;
    // Prefer retreating to the nearest album boundary before `clamped`.
    for (let k = clamped - 1; k >= 1; k--) {
      if (albumMask[k]! === 0) return k;
    }
    // Otherwise advance to the end of the album if it still strictly shrinks `count`.
    for (let k = clamped + 1; k < count; k++) {
      if (albumMask[k]! === 0) return k;
    }
    // Single giant album exceeded provider context limit: split directly so overflow halving terminates.
    return clamped;
  };

  return { count, resolveCut };
};
