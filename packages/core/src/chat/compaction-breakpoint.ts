import { formatTimestamp } from '@cahciua/context';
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

const estimateEventChars = (stored: StoredChatEvent): number => {
  const p = stored.event.payload;
  switch (p.type) {
  case 'message':
  case 'edit':
    return p.plainText.length + p.attachments.length * 120 + (p.linkPreviews?.length ?? 0) * 200 + 80;
  case 'tool_call': {
    const resultChars = p.result?.reduce((s, part) => s + (part.type === 'text' ? part.text.length : 120), 0) ?? 40;
    return p.args.length + resultChars + 60;
  }
  case 'task_completed':
    return p.finalSummary.length + (p.intention?.length ?? 0) + 80;
  case 'agent_message':
    return p.content.length + 80;
  default:
    return 80;
  }
};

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
 * Pure deterministic group-chat breakpoint selector: keeps a verbatim recent
 * tail within `[keepMinMessages, keepMaxMessages]` bounded by `keepMaxChars`
 * (counting all window events), never splits a `mediaGroupId` album, excludes
 * folded-deleted and self-sent messages from anchor selection, and prefers the
 * largest natural `timestampSec` silence gap. Under `force: true`, relaxes to
 * halving and finally `evictAll` so overflow recovery always makes progress.
 */
export const selectCompactionBreakpoint = (
  events: readonly StoredChatEvent[],
  policy: CompactionConfig,
  options?: {
    readonly force?: boolean;
    readonly blockedUserIds?: ReadonlySet<string>;
    readonly botUserId?: string;
  },
): SelectedCompactionBreakpoint | null => {
  if (events.length === 0) return null;

  // Identify deleted messageIds so deleted messages are never chosen as anchor boundaries.
  const deletedMessageIds = new Set<string>();
  for (const stored of events) {
    if (stored.event.payload.type === 'delete') {
      for (const msgId of stored.event.payload.messageIds)
        deletedMessageIds.add(msgId);
    }
  }

  // Track `[start, end]` span of every mediaGroupId album so breakpoints never split even interleaved albums.
  const albumSpans = new Map<string, { start: number; end: number }>();
  for (let i = 0; i < events.length; i++) {
    const p = events[i]!.event.payload;
    if (p.type === 'message' && p.mediaGroupId) {
      const span = albumSpans.get(p.mediaGroupId);
      if (span) span.end = i;
      else albumSpans.set(p.mediaGroupId, { start: i, end: i });
    }
  }

  const isAlbumSplit = (idx: number): boolean => {
    for (const span of albumSpans.values()) {
      if (span.start < idx && idx <= span.end) return true;
    }
    return false;
  };

  // Suffix cumulative character & external-message counts.
  const n = events.length;
  const suffixChars = new Array<number>(n + 1).fill(0);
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
    suffixChars[i] = suffixChars[i + 1]! + estimateEventChars(stored);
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

  // Pass 1: Strict policy — `[keepMinMessages, keepMaxMessages]` bounded by `keepMaxChars`.
  const strictCandidates: number[] = [];
  for (let i = 1; i < n; i++) {
    if (!isAnchorable[i]) continue;
    const keptMsgs = suffixExtMsgs[i]!;
    const keptChars = suffixChars[i]!;
    if (keptMsgs >= policy.keepMinMessages && keptMsgs <= policy.keepMaxMessages && keptChars <= policy.keepMaxChars)
      strictCandidates.push(i);
  }

  const strictPick = pickBestGap(strictCandidates);
  if (strictPick !== null) {
    return {
      nextCursorEventId: events[strictPick]!.id,
      anchor: buildAnchorForEvent(events[strictPick]!),
    };
  }

  // Pass 2: If total chars exceed `keepMaxChars` even at `keepMinMessages`, pick the oldest
  // anchorable boundary that fits `keepMaxChars` (or fewer than `keepMinMessages` if forced).
  const charBoundedCandidates: number[] = [];
  for (let i = 1; i < n; i++) {
    if (!isAnchorable[i]) continue;
    const keptMsgs = suffixExtMsgs[i]!;
    const keptChars = suffixChars[i]!;
    if (keptChars <= policy.keepMaxChars && keptMsgs <= policy.keepMaxMessages && keptMsgs >= 1)
      charBoundedCandidates.push(i);
  }
  if (charBoundedCandidates.length > 0 && suffixChars[0]! > policy.keepMaxChars) {
    const pick = pickBestGap(charBoundedCandidates)!;
    return {
      nextCursorEventId: events[pick]!.id,
      anchor: buildAnchorForEvent(events[pick]!),
    };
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
