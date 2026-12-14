import type { ChatEvent, StoredChatEvent } from '@cahciua/contracts';

import type { DebounceConfig } from '../config/config';
import { isExternalActor } from '../context';

export type ChatPhase =
  | { kind: 'idle' }
  | { kind: 'debouncing'; windowStartMs: number; triggerSenderId?: string; triggerLatestMs: number; lastTypingMs?: number }
  | { kind: 'probing'; startedAtExternalEventId: number }
  | { kind: 'running_primary'; startedAtExternalEventId: number }
  | { kind: 'compacting' }
  | { kind: 'failed'; failedAtExternalEventId: number }
  | { kind: 'disposed' };

export type EventWakeupTier = 'direct_primary' | 'probe' | 'passive';

export interface EventWakeupPolicy {
  botUserId: string;
  blockedUserIds: ReadonlySet<string>;
}

type PendingTrigger =
  | { kind: 'direct_primary' }
  | { kind: 'probe'; triggerSenderId?: string; triggerLatestMs: number; latestExternalEventId: number };

export const computeDebounceDelayMs = (
  debouncing: Extract<ChatPhase, { kind: 'debouncing' }>,
  nowMs: number,
  debounce: DebounceConfig,
): number => {
  let fireAtMs = debouncing.triggerLatestMs + debounce.initialDelayMs;
  if (debouncing.lastTypingMs !== undefined)
    fireAtMs = Math.max(fireAtMs, debouncing.lastTypingMs + debounce.typingExtendMs);
  fireAtMs = Math.min(fireAtMs, debouncing.windowStartMs + debounce.maxDelayMs);
  return Math.max(0, fireAtMs - nowMs);
};

export const classifyEventWakeup = (
  event: ChatEvent,
  policy: EventWakeupPolicy,
): EventWakeupTier => {
  const { botUserId, blockedUserIds } = policy;
  const p = event.payload;
  switch (p.type) {
  case 'agent_message':
  case 'task_completed':
    return 'direct_primary';
  case 'message':
    return !p.isSelfSent && isExternalActor(p.sender?.id, botUserId, blockedUserIds)
      ? 'probe'
      : 'passive';
  case 'edit':
    return isExternalActor(p.sender?.id, botUserId, blockedUserIds)
      ? 'probe'
      : 'passive';
  case 'chat_profile':
    return p.origin === 'live' && isExternalActor(p.actor?.id, botUserId, blockedUserIds)
      ? 'probe'
      : 'passive';
  case 'reaction':
  case 'message_enrich':
  case 'delete':
  case 'service':
  case 'tool_call':
    return 'passive';
  }
};

export const extractProbeSenderId = (event: ChatEvent): string | undefined => {
  const p = event.payload;
  if (p.type === 'message' || p.type === 'edit') return p.sender?.id;
  if (p.type === 'chat_profile') return p.actor?.id;
  throw new Error(`extractProbeSenderId called on non-probe event type: ${p.type}`);
};

export const findLatestExternalEventId = (
  events: readonly StoredChatEvent[],
  policy: EventWakeupPolicy,
): number => {
  let latestId = 0;
  for (const { id, event } of events) {
    if (id > latestId && classifyEventWakeup(event, policy) !== 'passive')
      latestId = id;
  }
  return latestId;
};

export const findPendingTrigger = (
  events: readonly StoredChatEvent[],
  afterEventId: number,
  policy: EventWakeupPolicy,
): PendingTrigger | undefined => {
  let probeEventId: number | undefined;
  let probeSenderId: string | undefined;
  let probeLatestMs = 0;
  let latestExternalEventId = 0;

  for (const { id, event } of events) {
    if (id <= afterEventId) continue;
    const tier = classifyEventWakeup(event, policy);
    if (tier === 'passive') continue;
    if (tier === 'direct_primary') return { kind: 'direct_primary' };
    if (id > latestExternalEventId) latestExternalEventId = id;
    if (probeEventId === undefined || id < probeEventId) {
      probeEventId = id;
      probeSenderId = extractProbeSenderId(event);
      probeLatestMs = event.receivedAtMs;
    }
  }

  if (probeEventId === undefined) return undefined;

  for (const { id, event } of events) {
    if (id <= afterEventId) continue;
    if (
      classifyEventWakeup(event, policy) === 'probe'
      && extractProbeSenderId(event) === probeSenderId
      && event.receivedAtMs > probeLatestMs
    ) {
      probeLatestMs = event.receivedAtMs;
    }
  }

  return {
    kind: 'probe',
    ...(probeSenderId !== undefined ? { triggerSenderId: probeSenderId } : {}),
    triggerLatestMs: probeLatestMs,
    latestExternalEventId,
  };
};
