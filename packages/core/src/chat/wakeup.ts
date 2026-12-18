import { walkRichText } from '@cahciua/contracts';
import type { ChatEvent, ChatMessagePayload } from '@cahciua/contracts';

/**
 * Wakeup routing policy for inbound chat events:
 *
 * - `direct_primary`: wakes Primary directly without invoking Probe (`task_completed`, `agent_message`).
 * - `probe`: schedules debounced Probe evaluation (external `message`, `edit`, and live `chat_profile` updates from non-blocked external actors).
 * - `silent`: persisted into context without waking Probe or Primary (`delete`, `service`, `reaction`, sync `chat_profile`, `message_enrich`, self-sent echoes, blocked-user events, `tool_call`).
 */
export type WakeupRoute = 'direct_primary' | 'probe' | 'silent';

export interface WakeupPolicy {
  readonly botUserId: string;
  readonly blockedUserIds: ReadonlySet<string>;
}

const isSelfOrBlocked = (userId: string | undefined, policy: WakeupPolicy): boolean =>
  userId !== undefined && (userId === policy.botUserId || policy.blockedUserIds.has(userId));

export const classifyEventWakeup = (
  event: ChatEvent,
  policy: WakeupPolicy,
): WakeupRoute => {
  const payload = event.payload;
  switch (payload.type) {
  case 'task_completed':
  case 'agent_message':
    return 'direct_primary';

  case 'message':
    if (payload.isSelfSent || isSelfOrBlocked(payload.sender?.id, policy))
      return 'silent';
    return 'probe';

  case 'edit':
    if (isSelfOrBlocked(payload.sender?.id, policy))
      return 'silent';
    return 'probe';

  case 'chat_profile':
    if (payload.origin !== 'live' || isSelfOrBlocked(payload.actor?.id, policy))
      return 'silent';
    return 'probe';

  case 'delete':
  case 'service':
  case 'reaction':
  case 'message_enrich':
  case 'tool_call':
  case 'sticker_pack_updated':
    return 'silent';
  }
};

const escapeRegExp = (value: string): string =>
  value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Checks whether a message or edit explicitly mentions the bot via `tg://user?id=` link or `@username` text. */
export const messageMentionsBot = (
  payload: Pick<ChatMessagePayload, 'content' | 'plainText'>,
  botUserId: string,
  botUsername?: string,
): boolean => {
  const mentionHref = `tg://user?id=${botUserId}`;
  let mentioned = false;
  walkRichText(payload.content, node => {
    if (node.type === 'link' && node.href === mentionHref) {
      mentioned = true;
      return 'stop';
    }
  });
  if (mentioned) return true;
  if (!botUsername) return false;
  return new RegExp(`(?:^|[^A-Za-z0-9_])@${escapeRegExp(botUsername)}(?![A-Za-z0-9_])`, 'i').test(payload.plainText);
};
