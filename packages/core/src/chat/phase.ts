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

export interface TriggerClassification {
  triggers: boolean;
  senderId?: string;
}

export interface PendingTrigger {
  triggerSenderId?: string;
  triggerLatestMs: number;
  latestExternalEventId: number;
}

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
      ? { triggers: true, ...(actorId ? { senderId: actorId } : {}) }
      : { triggers: false };

  const p = event.payload;
  if (p.type === 'message')
    return p.isSelfSent ? { triggers: false } : classifyActor(p.sender?.id);
  if (p.type === 'service')
    return classifyActor(p.actor?.id);
  if (p.type === 'chat_profile')
    return p.origin === 'sync' ? { triggers: false } : classifyActor(p.actor?.id);
  if (p.type === 'task_completed') return { triggers: true };
  return { triggers: false };
};

export const findLatestExternalEventId = (
  events: readonly StoredChatEvent[],
  botUserId: string,
  blocked: ReadonlySet<string>,
): number => {
  let latestId = 0;
  for (const { id, event } of events) {
    if (id > latestId && classifyTrigger(event, botUserId, blocked).triggers)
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
  let triggerEventId: number | undefined;
  let triggerSenderId: string | undefined;
  let triggerLatestMs = 0;
  let latestExternalEventId = 0;

  for (const { id, event } of events) {
    if (id <= afterEventId) continue;
    const { triggers, senderId } = classifyTrigger(event, botUserId, blocked);
    if (!triggers) continue;
    if (id > latestExternalEventId) latestExternalEventId = id;
    if (triggerEventId === undefined || id < triggerEventId) {
      triggerEventId = id;
      triggerSenderId = senderId;
      triggerLatestMs = event.receivedAtMs;
    }
  }

  if (triggerEventId === undefined) return undefined;

  for (const { id, event } of events) {
    if (id <= afterEventId) continue;
    const { triggers, senderId } = classifyTrigger(event, botUserId, blocked);
    if (triggers && senderId === triggerSenderId && event.receivedAtMs > triggerLatestMs)
      triggerLatestMs = event.receivedAtMs;
  }

  return {
    ...(triggerSenderId !== undefined ? { triggerSenderId } : {}),
    triggerLatestMs,
    latestExternalEventId,
  };
};
