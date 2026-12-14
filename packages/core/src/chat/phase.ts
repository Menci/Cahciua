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

type TriggerClassification =
  | { kind: 'none' }
  | { kind: 'probe'; senderId?: string }
  | { kind: 'direct_primary' };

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

export const classifyTrigger = (
  event: ChatEvent,
  botUserId: string,
  blocked: ReadonlySet<string>,
): TriggerClassification => {
  const classifyActor = (actorId?: string): TriggerClassification =>
    isExternalActor(actorId, botUserId, blocked)
      ? { kind: 'probe', ...(actorId ? { senderId: actorId } : {}) }
      : { kind: 'none' };

  const p = event.payload;
  if (p.type === 'message')
    return p.isSelfSent ? { kind: 'none' } : classifyActor(p.sender?.id);
  if (p.type === 'service')
    return classifyActor(p.actor?.id);
  if (p.type === 'chat_profile')
    return p.origin === 'sync' ? { kind: 'none' } : classifyActor(p.actor?.id);
  if (p.type === 'task_completed') return { kind: 'probe' };
  if (p.type === 'agent_message') return { kind: 'direct_primary' };
  return { kind: 'none' };
};

export const findLatestExternalEventId = (
  events: readonly StoredChatEvent[],
  botUserId: string,
  blocked: ReadonlySet<string>,
): number => {
  let latestId = 0;
  for (const { id, event } of events) {
    if (id > latestId && classifyTrigger(event, botUserId, blocked).kind !== 'none')
      latestId = id;
  }
  return latestId;
};

export const findPendingTrigger = (
  events: readonly StoredChatEvent[],
  afterEventId: number,
  botUserId: string,
  blocked: ReadonlySet<string>,
): PendingTrigger | undefined => {
  let probeEventId: number | undefined;
  let probeSenderId: string | undefined;
  let probeLatestMs = 0;
  let latestExternalEventId = 0;

  for (const { id, event } of events) {
    if (id <= afterEventId) continue;
    const classified = classifyTrigger(event, botUserId, blocked);
    if (classified.kind === 'none') continue;
    if (classified.kind === 'direct_primary') return { kind: 'direct_primary' };
    if (id > latestExternalEventId) latestExternalEventId = id;
    if (probeEventId === undefined || id < probeEventId) {
      probeEventId = id;
      probeSenderId = classified.senderId;
      probeLatestMs = event.receivedAtMs;
    }
  }

  if (probeEventId === undefined) return undefined;

  for (const { id, event } of events) {
    if (id <= afterEventId) continue;
    const classified = classifyTrigger(event, botUserId, blocked);
    if (
      classified.kind === 'probe'
      && classified.senderId === probeSenderId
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
