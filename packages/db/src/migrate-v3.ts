import { imageCacheKey } from '@cahciua/contracts';
import type {
  ChatAttachment,
  ChatAttachmentType,
  ChatEventPayload,
  ChatExternalReply,
  ChatForwardInfo,
  ChatProfile,
  ChatServiceAction,
  ChatUser,
  RichTextNode,
  ToolCall,
  ToolCallResultPart,
} from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';
import Database from 'better-sqlite3';

import { createDatabase, runMigrations } from './client';
import {
  agentSteps,
  chatWindows,
  compactions,
  events,
  mediaDescriptions,
  messages,
  probeLogs,
  users,
} from './schema';

const VALID_ATTACHMENT_TYPES = new Set<ChatAttachmentType>([
  'photo',
  'sticker',
  'animation',
  'video',
  'video_note',
  'audio',
  'voice',
  'document',
]);

type LegacyServiceAction =
  | ChatServiceAction
  | { action: 'chat_renamed'; newTitle: string }
  | { action: 'chat_photo_changed' }
  | { action: 'chat_photo_deleted' }
  | { action: 'message_pinned'; messageId: string | number };

interface LegacyContentNode {
  type: string;
  text?: string;
  language?: string;
  url?: string;
  userId?: string;
  displayName?: string;
  phoneNumber?: string;
  vcard?: string;
  customEmojiId?: string;
  stickerSetName?: string;
  fallback?: string;
  children?: LegacyContentNode[];
}

interface LegacyInlineDescription {
  hash: string;
  altText: string;
  createdAt: number;
}

interface LegacyToolCallPart {
  kind: 'toolCall';
  callId: string;
  name: string;
  args: string;
}

type LegacyOutputPart =
  | LegacyToolCallPart
  | { kind: 'text'; text?: string }
  | { kind: 'textGroup'; texts?: string[] }
  | { kind: 'reasoning'; text?: string; data?: unknown };

const extractLegacyReasoningText = (part: Extract<LegacyOutputPart, { kind: 'reasoning' }>): string => {
  if (typeof part.text === 'string' && part.text.trim().length > 0) return part.text.trim();
  const data = part.data as { text?: unknown; data?: { summary?: Array<{ text?: unknown }>; thinking?: unknown } } | undefined;
  if (!data || typeof data !== 'object') return '';
  if (typeof data.text === 'string' && data.text.trim().length > 0) return data.text.trim();
  if (typeof data.data?.thinking === 'string' && data.data.thinking.trim().length > 0)
    return data.data.thinking.trim();
  if (Array.isArray(data.data?.summary)) {
    const joined = data.data.summary
      .map(s => (typeof s?.text === 'string' ? s.text.trim() : ''))
      .filter(Boolean)
      .join('\n');
    if (joined.length > 0) return joined;
  }
  return '';
};

type LegacyToolResultPart = { kind: 'text'; text: string } | { kind: 'image' };

interface LegacyToolResult {
  kind: 'toolResult';
  callId: string;
  payload: string | LegacyToolResultPart[];
}

interface LegacyAssistantMessage {
  kind: 'message';
  role: 'assistant';
  parts: LegacyOutputPart[];
}

type LegacyConversationEntry =
  | LegacyAssistantMessage
  | LegacyToolResult
  | { kind: 'message'; role: 'system' | 'user' };

const parseLegacyEntries = (raw: string): LegacyConversationEntry[] => {
  const parsed: unknown = JSON.parse(raw);
  // Legacy v2 entry columns wrap the array in a `{ _: entries, meta }` envelope.
  const data = typeof parsed === 'object' && parsed !== null && '_' in parsed
    ? (parsed as { _: unknown })._
    : parsed;
  if (!Array.isArray(data))
    throw new Error('Invalid legacy entries JSON: expected an array');
  return data as LegacyConversationEntry[];
};

const legacyToolResultToParts = (payload: LegacyToolResult['payload']): ToolCallResultPart[] =>
  [{
    type: 'text',
    text: typeof payload === 'string'
      ? payload
      : payload.map(p => (p.kind === 'text' ? p.text : '[image]')).join('\n'),
  }];

const requireNumber = (value: unknown, field: string): number => {
  if (value == null) throw new Error(`Missing required numeric column ${field}`);
  const num = Number(value);
  if (!Number.isFinite(num)) throw new Error(`Invalid numeric column ${field}: ${String(value)}`);
  return num;
};

const fromUnixSec = (value: unknown, field: string): Date =>
  new Date(requireNumber(value, field) * 1000);

const sanitizeAttachments = (
  raw: string | null | undefined,
  eventReceivedAtMs: number,
  inlineDescriptions: Map<string, LegacyInlineDescription>,
): ChatAttachment[] => {
  const list = parseJson<Array<Record<string, unknown>>>(raw);
  if (!list || list.length === 0) return [];
  return list.map(att => {
    const type = att.type;
    if (typeof type !== 'string' || !VALID_ATTACHMENT_TYPES.has(type as ChatAttachmentType))
      throw new Error(`Unknown legacy attachment type: ${String(type)}`);
    const thumbnailWebp = typeof att.thumbnailWebp === 'string' ? att.thumbnailWebp : undefined;
    const stickerSetName = typeof att.stickerSetName === 'string' ? att.stickerSetName : undefined;
    if (typeof att.altText === 'string' && att.altText.trim().length > 0) {
      const hash = thumbnailWebp ? imageCacheKey(thumbnailWebp) : undefined;
      if (hash && !inlineDescriptions.has(hash)) {
        inlineDescriptions.set(hash, {
          hash,
          altText: att.altText,
          createdAt: eventReceivedAtMs,
        });
      }
    }
    return {
      type: type as ChatAttachmentType,
      ...(typeof att.mimeType === 'string' ? { mimeType: att.mimeType } : {}),
      ...(typeof att.fileName === 'string' ? { fileName: att.fileName } : {}),
      ...(typeof att.width === 'number' ? { width: att.width } : {}),
      ...(typeof att.height === 'number' ? { height: att.height } : {}),
      ...(typeof att.duration === 'number' ? { duration: att.duration } : {}),
      ...(thumbnailWebp ? { thumbnailWebp } : {}),
      ...(stickerSetName ? { stickerSetName } : {}),
    };
  });
};

const legacyNodesToPlainText = (nodes: LegacyContentNode[]): string =>
  nodes.map(n => {
    if (n.text != null) return n.text;
    if (n.type === 'contact')
      return [n.displayName, n.phoneNumber, n.vcard].filter(Boolean).join(' ');
    if (n.children) return legacyNodesToPlainText(n.children);
    if (n.fallback != null) return n.fallback;
    return '';
  }).join('');

const legacyNodesToRichText = (nodes: LegacyContentNode[]): RichTextNode[] =>
  nodes.flatMap((n): RichTextNode[] => {
    switch (n.type) {
    case 'text':
      return [{ type: 'text', text: n.text ?? '' }];
    case 'code':
      return [{ type: 'code', text: n.text ?? '' }];
    case 'pre':
      return [{
        type: 'pre',
        text: n.text ?? '',
        ...(n.language ? { lang: n.language } : {}),
      }];
    case 'bold':
    case 'italic':
    case 'underline':
    case 'spoiler':
    case 'blockquote':
      return [{ type: n.type, children: legacyNodesToRichText(n.children ?? []) }];
    case 'strikethrough':
    case 'strike':
      return [{ type: 'strike', children: legacyNodesToRichText(n.children ?? []) }];
    case 'link':
      return [{
        type: 'link',
        href: n.url ?? '',
        children: legacyNodesToRichText(n.children ?? []),
      }];
    case 'mention': {
      const children = legacyNodesToRichText(n.children ?? []);
      return n.userId
        ? [{ type: 'link', href: `tg://user?id=${n.userId}`, children }]
        : children;
    }
    case 'contact':
      return [{
        type: 'contact',
        name: n.displayName ?? '',
        phone: n.phoneNumber ?? '',
        ...(n.userId ? { uid: n.userId } : {}),
        ...(n.vcard ? { vcard: n.vcard } : {}),
      }];
    case 'custom_emoji': {
      if (!n.customEmojiId)
        throw new Error('Legacy custom_emoji node is missing customEmojiId');
      const fallback = n.fallback ?? n.text ?? (n.children ? legacyNodesToPlainText(n.children) : '');
      return [{
        type: 'custom_emoji',
        id: n.customEmojiId,
        ...(n.stickerSetName ? { pack: n.stickerSetName } : {}),
        fallback,
      }];
    }
    default:
      if (n.children) return legacyNodesToRichText(n.children);
      return n.text ? [{ type: 'text', text: n.text }] : [];
    }
  });

const parseJson = <T>(raw: string | null | undefined): T | undefined => {
  if (!raw) return undefined;
  return JSON.parse(raw) as T;
};

const tableExists = (sqlite: Database.Database, name: string): boolean =>
  sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) != null;

const tableRowCount = (sqlite: Database.Database, name: string): number => {
  if (!tableExists(sqlite, name)) return 0;
  const row = sqlite.prepare(`SELECT COUNT(*) AS cnt FROM ${name}`).get() as { cnt: number };
  return row.cnt;
};

const decodeLegacyEventContent = (
  r: Record<string, unknown>,
  receivedAtMs: number,
  inlineDescriptions: Map<string, LegacyInlineDescription>,
) => {
  const nodes = parseJson<LegacyContentNode[]>(r.content as string | null) ?? [];
  const textStr = r.text != null ? String(r.text) : undefined;
  const content: RichTextNode[] = nodes.length > 0
    ? legacyNodesToRichText(nodes)
    : (textStr ? [{ type: 'text', text: textStr }] : []);
  const plainText = textStr ?? legacyNodesToPlainText(nodes);
  return {
    content,
    plainText,
    sender: parseJson<ChatUser>(r.sender as string | null),
    attachments: sanitizeAttachments(r.attachments as string | null, receivedAtMs, inlineDescriptions),
  };
};

export interface MigrationStats {
  users: number;
  messages: number;
  events: number;
  toolCallEvents: number;
  agentSteps: number;
  compactions: number;
  probeLogs: number;
  mediaDescriptions: number;
  agentSessions: number;
}

/**
 * One-shot migration from the v2 schema into a fresh v3 SQLite database.
 * Never modifies the source database file.
 */
const findMaxEventIdAtOrBefore = (
  timeline: ReadonlyArray<{ receivedAtMs: number; id: number }> | undefined,
  targetMs: number,
): number => {
  if (!timeline || timeline.length === 0) return 0;
  let lo = 0;
  let hi = timeline.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (timeline[mid]!.receivedAtMs <= targetMs) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best >= 0 ? timeline[best]!.id : 0;
};

export const migrateV2ToV3 = (
  oldDbPath: string,
  newDbPath: string,
  logger: Logger,
): MigrationStats => {
  const src = new Database(oldDbPath, { readonly: true });
  const dst = createDatabase(newDbPath, logger);
  runMigrations(dst, logger);

  const stats: MigrationStats = {
    users: 0,
    messages: 0,
    events: 0,
    toolCallEvents: 0,
    agentSteps: 0,
    compactions: 0,
    probeLogs: 0,
    mediaDescriptions: 0,
    agentSessions: 0,
  };

  try {
    if (
      (tableRowCount(src, 'turn_responses') > 0 && tableRowCount(src, 'turn_responses_v2') === 0)
      || (tableRowCount(src, 'probe_responses') > 0 && tableRowCount(src, 'probe_responses_v2') === 0)
    ) {
      throw new Error('Source database contains unmigrated v1 turn/probe rows; run v1->v2 migration first.');
    }

    const migratedUserIds = new Set<string>();
    if (tableExists(src, 'users')) {
      const rows = src.prepare('SELECT * FROM users').all() as Array<Record<string, unknown>>;
      dst.$client.transaction(() => {
        for (const r of rows) {
          const id = String(r.id);
          const res = dst.insert(users).values({
            id,
            firstName: String(r.first_name),
            lastName: r.last_name != null ? String(r.last_name) : null,
            username: r.username != null ? String(r.username) : null,
            isBot: Boolean(r.is_bot),
            updatedAt: fromUnixSec(r.updated_at, 'users.updated_at'),
          }).run();
          migratedUserIds.add(id);
          stats.users += res.changes;
        }
      })();
    }

    if (tableExists(src, 'messages')) {
      const rows = src.prepare('SELECT * FROM messages').all() as Array<Record<string, unknown>>;
      dst.$client.transaction(() => {
        for (const r of rows) {
          const entities = parseJson<unknown[]>(r.entities as string | null);
          const replyQuote = parseJson<unknown>(r.reply_quote as string | null);
          const externalReply = parseJson<unknown>(r.external_reply as string | null);
          const forwardInfo = parseJson<unknown>(r.forward_info as string | null);
          const attachments = parseJson<unknown[]>(r.attachments as string | null);
          const rawSenderId = r.sender_id != null ? String(r.sender_id) : undefined;
          const date = requireNumber(r.date, 'messages.date');
          const raw = {
            chatId: String(r.chat_id),
            messageId: requireNumber(r.message_id, 'messages.message_id'),
            senderId: rawSenderId,
            date,
            editDate: r.edit_date != null ? requireNumber(r.edit_date, 'messages.edit_date') : undefined,
            text: r.text != null ? String(r.text) : undefined,
            entities,
            replyToMessageId: r.reply_to_message_id != null ? requireNumber(r.reply_to_message_id, 'messages.reply_to_message_id') : undefined,
            replyToTopId: r.reply_to_top_id != null ? requireNumber(r.reply_to_top_id, 'messages.reply_to_top_id') : undefined,
            replyQuote,
            externalReply,
            forwardInfo,
            mediaGroupId: r.media_group_id != null ? String(r.media_group_id) : undefined,
            viaBotId: r.via_bot_id != null ? String(r.via_bot_id) : undefined,
            attachments,
          };
          const res = dst.insert(messages).values({
            chatId: String(r.chat_id),
            messageId: String(r.message_id),
            // Legacy DBs ran with foreign_keys = OFF; clear orphaned FK refs while keeping raw.senderId.
            senderId: rawSenderId && migratedUserIds.has(rawSenderId) ? rawSenderId : null,
            date,
            editDate: r.edit_date != null ? requireNumber(r.edit_date, 'messages.edit_date') : null,
            text: r.text != null ? String(r.text) : null,
            replyToMessageId: r.reply_to_message_id != null ? String(r.reply_to_message_id) : null,
            attachments: attachments ?? null,
            raw,
            deletedAt: r.deleted_at != null ? fromUnixSec(r.deleted_at, 'messages.deleted_at') : null,
            createdAt: fromUnixSec(r.created_at, 'messages.created_at'),
          }).run();
          stats.messages += res.changes;
        }
      })();
    }

    // Merge legacy events and reconstructed turn_responses_v2 tool_call
    // events into one chronologically ordered timeline so (received_at, id) stays
    // monotonic and primary_sessions.last_fed_event_id remaps cleanly.
    interface PendingEventRow {
      oldEventId?: number;
      sourceKind: 0 | 1; // 0 = legacy event, 1 = reconstructed tool_call
      sourceOrder: number;
      chatId: string;
      type: ChatEventPayload['type'];
      receivedAtMs: number;
      timestampSec: number;
      utcOffsetMin: number;
      messageId: string | null;
      senderId: string | null;
      isSelfSent: boolean;
      payload: ChatEventPayload;
    }

    const combinedEvents: PendingEventRow[] = [];
    const inlineDescriptions = new Map<string, LegacyInlineDescription>();
    const chatProfileByChat = new Map<string, ChatProfile>();
    const messageInfoByKey = new Map<string, { sender?: ChatUser; plainText: string; timestampSec: number }>();

    if (tableExists(src, 'events')) {
      const rows = src.prepare('SELECT * FROM events ORDER BY received_at ASC, id ASC').all() as Array<Record<string, unknown>>;
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i]!;
        const oldId = requireNumber(r.id, 'events.id');
        const chatId = String(r.chat_id);
        const receivedAtMs = requireNumber(r.received_at, 'events.received_at');
        const timestampSec = requireNumber(r.timestamp, 'events.timestamp');
        const utcOffsetMin = requireNumber(r.utc_offset_min, 'events.utc_offset_min');
        const type = String(r.type);
        let payload: ChatEventPayload;

        if (type === 'message') {
          const { content, plainText, sender, attachments } = decodeLegacyEventContent(r, receivedAtMs, inlineDescriptions);
          const messageId = String(r.message_id);
          messageInfoByKey.set(`${chatId}:${messageId}`, {
            ...(sender ? { sender } : {}),
            plainText,
            timestampSec,
          });
          const forwardInfo = parseJson<ChatForwardInfo>(r.forward_info as string | null);
          const quoteNodes = parseJson<LegacyContentNode[]>(r.reply_quote_content as string | null);
          const replyQuote = quoteNodes && quoteNodes.length > 0
            ? legacyNodesToRichText(quoteNodes)
            : undefined;
          const oldExt = parseJson<{ origin: ChatForwardInfo; quoteContent?: LegacyContentNode[]; mediaType?: string }>(
            r.external_reply as string | null,
          );
          const extQuote = oldExt?.quoteContent && oldExt.quoteContent.length > 0
            ? legacyNodesToRichText(oldExt.quoteContent)
            : undefined;
          const externalReply: ChatExternalReply | undefined = oldExt
            ? {
                origin: oldExt.origin,
                ...(extQuote && extQuote.length > 0 ? { quote: extQuote } : {}),
                ...(oldExt.mediaType ? { mediaType: oldExt.mediaType } : {}),
              }
            : undefined;
          payload = {
            type: 'message',
            messageId,
            ...(sender ? { sender } : {}),
            content,
            plainText,
            attachments,
            ...(r.reply_to_message_id != null ? { replyToMessageId: String(r.reply_to_message_id) } : {}),
            ...(replyQuote && replyQuote.length > 0 ? { replyQuote } : {}),
            ...(externalReply ? { externalReply } : {}),
            ...(forwardInfo ? { forwardInfo } : {}),
            ...(r.is_self_sent ? { isSelfSent: true } : {}),
          };
        } else if (type === 'edit') {
          const { content, plainText, sender, attachments } = decodeLegacyEventContent(r, receivedAtMs, inlineDescriptions);
          const messageId = String(r.message_id);
          const prevInfo = messageInfoByKey.get(`${chatId}:${messageId}`);
          const resolvedSender = sender ?? prevInfo?.sender;
          messageInfoByKey.set(`${chatId}:${messageId}`, {
            ...(resolvedSender ? { sender: resolvedSender } : {}),
            plainText,
            timestampSec: prevInfo?.timestampSec ?? timestampSec,
          });
          payload = {
            type: 'edit',
            messageId,
            ...(sender ? { sender } : {}),
            content,
            plainText,
            attachments,
          };
        } else if (type === 'delete') {
          const ids = parseJson<unknown[]>(r.message_ids as string | null);
          if (!Array.isArray(ids)) throw new Error(`Legacy delete event ${oldId} has invalid message_ids`);
          payload = {
            type: 'delete',
            messageIds: ids.map(String),
          };
        } else if (type === 'service') {
          const actor = parseJson<ChatUser>(r.sender as string | null);
          const action = parseJson<LegacyServiceAction>(r.service_action as string | null);
          if (!action || typeof action !== 'object')
            throw new Error(`Legacy service event ${oldId} has invalid service_action`);
          if (action.action === 'members_joined' || action.action === 'member_left') {
            payload = {
              type: 'service',
              ...(actor ? { actor } : {}),
              action,
            };
          } else {
            const prev = chatProfileByChat.get(chatId) ?? {};
            let next: ChatProfile;
            if (action.action === 'chat_renamed') {
              next = { ...prev, title: action.newTitle };
            } else if (action.action === 'message_pinned') {
              const pinnedId = String(action.messageId);
              const info = messageInfoByKey.get(`${chatId}:${pinnedId}`);
              next = {
                ...prev,
                pinnedMessage: {
                  messageId: pinnedId,
                  ...(info?.sender ? { sender: info.sender } : {}),
                  plainText: info?.plainText ?? '',
                  ...(info?.timestampSec != null ? { timestampSec: info.timestampSec } : {}),
                },
              };
            } else if (action.action === 'chat_photo_changed' || action.action === 'chat_photo_deleted') {
              next = { ...prev };
            } else {
              const actionName = (action as { action?: unknown }).action;
              throw new Error(`Unknown legacy service_action "${String(actionName)}" on event ${oldId}`);
            }
            chatProfileByChat.set(chatId, next);
            payload = {
              type: 'chat_profile',
              profile: next,
              ...(actor ? { actor } : {}),
              origin: 'live',
            };
          }
        } else if (type === 'task_completed' || type === 'runtime') {
          const rt = parseJson<{
            kind?: string;
            taskId: number;
            taskType: string;
            intention?: string;
            finalSummary: string;
            hasFullOutput: boolean;
          }>(r.runtime_data as string | null);
          if (!rt) throw new Error(`Legacy ${type} event ${oldId} has no runtime_data`);
          if (type === 'runtime' && rt.kind !== undefined && rt.kind !== 'task_completed')
            throw new Error(`Unknown legacy runtime event kind "${rt.kind}" on event ${oldId}`);
          payload = {
            type: 'task_completed',
            taskId: rt.taskId,
            taskType: rt.taskType,
            ...(rt.intention ? { intention: rt.intention } : {}),
            finalSummary: rt.finalSummary,
          };
        } else {
          throw new Error(`Unknown legacy event type "${type}" on event ${oldId}`);
        }

        combinedEvents.push({
          oldEventId: oldId,
          sourceKind: 0,
          sourceOrder: i,
          chatId,
          type: payload.type,
          receivedAtMs,
          timestampSec,
          utcOffsetMin,
          messageId: r.message_id != null ? String(r.message_id) : null,
          senderId: r.sender_id != null ? String(r.sender_id) : null,
          isSelfSent: Boolean(r.is_self_sent),
          payload,
        });
      }
    }

    const migratedSteps: Array<{
      chatId: string;
      modelName: string;
      requestedAtMs: number;
      text: string;
      reasoning: string | null;
      toolCalls: ToolCall[];
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
    }> = [];

    if (tableExists(src, 'turn_responses_v2')) {
      const rows = src.prepare('SELECT * FROM turn_responses_v2 ORDER BY requested_at ASC, id ASC').iterate() as Iterable<Record<string, unknown>>;
      let toolSeq = 0;
      for (const r of rows) {
        const chatId = String(r.chat_id);
        const requestedAt = requireNumber(r.requested_at, 'turn_responses_v2.requested_at');
        const parsed = parseLegacyEntries(String(r.entries));

        const results = new Map<string, LegacyToolResult>();
        for (const e of parsed) {
          if (e.kind === 'toolResult') results.set(e.callId, e);
        }

        const utcOffsetMin = -new Date(requestedAt).getTimezoneOffset();
        const stepTexts: string[] = [];
        const stepReasonings: string[] = [];
        const stepToolCalls: ToolCall[] = [];
        for (const e of parsed) {
          if (e.kind !== 'message' || e.role !== 'assistant') continue;
          for (const part of e.parts) {
            if (part.kind === 'text' && typeof part.text === 'string' && part.text.length > 0) {
              stepTexts.push(part.text);
              continue;
            }
            if (part.kind === 'textGroup' && Array.isArray(part.texts)) {
              for (const t of part.texts) {
                if (typeof t === 'string' && t.length > 0) stepTexts.push(t);
              }
              continue;
            }
            if (part.kind === 'reasoning') {
              const reasoningText = extractLegacyReasoningText(part);
              if (reasoningText.length > 0) stepReasonings.push(reasoningText);
              continue;
            }
            if (part.kind !== 'toolCall') continue;
            stepToolCalls.push({ callId: part.callId, name: part.name, args: part.args });
            if (part.name === 'send_message') continue;
            const res = results.get(part.callId);
            combinedEvents.push({
              sourceKind: 1,
              sourceOrder: toolSeq++,
              chatId,
              type: 'tool_call',
              receivedAtMs: requestedAt,
              timestampSec: Math.floor(requestedAt / 1000),
              utcOffsetMin,
              messageId: null,
              senderId: null,
              isSelfSent: false,
              payload: {
                type: 'tool_call',
                callId: part.callId,
                name: part.name,
                args: part.args,
                ...(res ? { result: legacyToolResultToParts(res.payload) } : {}),
              },
            });
          }
        }
        migratedSteps.push({
          chatId,
          modelName: String(r.model_name ?? ''),
          requestedAtMs: requestedAt,
          text: stepTexts.join('\n'),
          reasoning: stepReasonings.length > 0 ? stepReasonings.join('\n') : null,
          toolCalls: stepToolCalls,
          inputTokens: requireNumber(r.input_tokens ?? 0, 'turn_responses_v2.input_tokens'),
          outputTokens: requireNumber(r.output_tokens ?? 0, 'turn_responses_v2.output_tokens'),
          cacheReadTokens: requireNumber(r.cache_read_tokens ?? 0, 'turn_responses_v2.cache_read_tokens'),
          cacheWriteTokens: requireNumber(r.cache_write_tokens ?? 0, 'turn_responses_v2.cache_write_tokens'),
        });
      }
    }

    combinedEvents.sort((a, b) =>
      a.receivedAtMs - b.receivedAtMs
      || a.sourceKind - b.sourceKind
      || a.sourceOrder - b.sourceOrder);

    const eventIdMap = new Map<number, number>();
    const chatEventTimeline = new Map<string, Array<{ receivedAtMs: number; id: number }>>();
    dst.$client.transaction(() => {
      for (let i = 0; i < combinedEvents.length; i++) {
        const row = combinedEvents[i]!;
        const newId = i + 1;
        dst.insert(events).values({
          id: newId,
          chatId: row.chatId,
          type: row.type,
          receivedAtMs: row.receivedAtMs,
          timestampSec: row.timestampSec,
          utcOffsetMin: row.utcOffsetMin,
          messageId: row.messageId,
          senderId: row.senderId,
          isSelfSent: row.isSelfSent,
          payload: row.payload,
        }).run();
        let timeline = chatEventTimeline.get(row.chatId);
        if (!timeline) {
          timeline = [];
          chatEventTimeline.set(row.chatId, timeline);
        }
        timeline.push({ receivedAtMs: row.receivedAtMs, id: newId });
        if (row.oldEventId != null) {
          eventIdMap.set(row.oldEventId, newId);
          stats.events++;
        } else {
          stats.toolCallEvents++;
        }
      }
    })();

    if (migratedSteps.length > 0) {
      dst.$client.transaction(() => {
        for (const step of migratedSteps) {
          dst.insert(agentSteps).values({
            chatId: step.chatId,
            role: 'primary',
            backendKind: '',
            modelName: step.modelName,
            requestedAtMs: step.requestedAtMs,
            durationMs: 0,
            fedUpToCursor: findMaxEventIdAtOrBefore(chatEventTimeline.get(step.chatId), step.requestedAtMs),
            text: step.text,
            reasoning: step.reasoning,
            toolCalls: step.toolCalls,
            inputTokens: step.inputTokens,
            outputTokens: step.outputTokens,
            cacheReadTokens: step.cacheReadTokens,
            cacheWriteTokens: step.cacheWriteTokens,
            createdAt: step.requestedAtMs,
          }).run();
          stats.agentSteps++;
        }
      })();
    }

    const latestCompactionByChat = new Map<string, { cursorMs: number; summary: string; createdAt: number }>();
    const compactionTimesByChat = new Map<string, number[]>();
    if (tableExists(src, 'compactions')) {
      const rows = src.prepare('SELECT * FROM compactions ORDER BY id ASC').all() as Array<Record<string, unknown>>;
      dst.$client.transaction(() => {
        for (const r of rows) {
          const chatId = String(r.chat_id);
          const newCursorMs = requireNumber(r.new_cursor_ms, 'compactions.new_cursor_ms');
          const summary = String(r.summary);
          const createdAt = requireNumber(r.created_at, 'compactions.created_at');
          const oldCursorMs = requireNumber(r.old_cursor_ms, 'compactions.old_cursor_ms');
          const oldCursorEventId = oldCursorMs > 0
            ? findMaxEventIdAtOrBefore(chatEventTimeline.get(chatId), oldCursorMs - 1) + 1
            : 0;
          const newCursorEventId = newCursorMs > 0
            ? findMaxEventIdAtOrBefore(chatEventTimeline.get(chatId), newCursorMs - 1) + 1
            : 0;
          let times = compactionTimesByChat.get(chatId);
          if (!times) {
            times = [];
            compactionTimesByChat.set(chatId, times);
          }
          times.push(createdAt);
          const windowEpochId = 1 + times.length;
          latestCompactionByChat.set(chatId, { cursorMs: newCursorMs, summary, createdAt });
          dst.insert(compactions).values({
            chatId,
            windowEpochId,
            oldCursorEventId,
            newCursorEventId,
            summary,
            inputTokens: requireNumber(r.input_tokens ?? 0, 'compactions.input_tokens'),
            outputTokens: requireNumber(r.output_tokens ?? 0, 'compactions.output_tokens'),
            cacheReadTokens: requireNumber(r.cache_read_tokens ?? 0, 'compactions.cache_read_tokens'),
            cacheWriteTokens: requireNumber(r.cache_write_tokens ?? 0, 'compactions.cache_write_tokens'),
            createdAt,
          }).run();
          stats.compactions++;
        }
      })();
    }

    const maxProbeByChat = new Map<string, { fedUpToEventId: number; createdAt: number }>();
    if (tableExists(src, 'probe_responses_v2')) {
      const rows = src.prepare('SELECT * FROM probe_responses_v2 ORDER BY id ASC').iterate() as Iterable<Record<string, unknown>>;
      dst.$client.transaction(() => {
        for (const r of rows) {
          const chatId = String(r.chat_id);
          const requestedAtMs = requireNumber(r.requested_at, 'probe_responses_v2.requested_at');
          const createdAt = requireNumber(r.created_at, 'probe_responses_v2.created_at');
          let decision: 'act' | 'no_action' | 'invalid' = r.is_activated ? 'act' : 'no_action';
          let reason: string | null = null;
          const entries = parseLegacyEntries(String(r.entries));
          for (const e of entries) {
            if (e.kind !== 'message' || e.role !== 'assistant') continue;
            for (const p of e.parts) {
              if (p.kind !== 'toolCall' || p.name !== 'decide') continue;
              try {
                const args = JSON.parse(p.args) as { should_act?: string; reason?: string };
                if (args.should_act === 'send_message' || args.should_act === 'any')
                  decision = 'act';
                else if (args.should_act === 'no_action')
                  decision = 'no_action';
                if (typeof args.reason === 'string') reason = args.reason;
              } catch (error) {
                // Historical model tool args may be malformed JSON; keep fallback from is_activated column.
                logger.withError(error).withFields({ chatId, requestedAtMs }).warn('Malformed legacy probe decide args');
              }
            }
          }
          const compTimes = compactionTimesByChat.get(chatId) ?? [];
          let compCount = 0;
          for (const t of compTimes) {
            if (t <= requestedAtMs) compCount++;
          }
          const fedUpToEventId = findMaxEventIdAtOrBefore(chatEventTimeline.get(chatId), requestedAtMs);
          const prevProbe = maxProbeByChat.get(chatId);
          maxProbeByChat.set(chatId, {
            fedUpToEventId: Math.max(prevProbe?.fedUpToEventId ?? 0, fedUpToEventId),
            createdAt: Math.max(prevProbe?.createdAt ?? 0, createdAt),
          });
          dst.insert(probeLogs).values({
            chatId,
            windowEpochId: 1 + compCount,
            requestedAtMs,
            fedUpToEventId,
            decision,
            reason,
            modelName: String(r.model_name ?? ''),
            inputTokens: requireNumber(r.input_tokens, 'probe_responses_v2.input_tokens'),
            outputTokens: requireNumber(r.output_tokens, 'probe_responses_v2.output_tokens'),
            cacheReadTokens: requireNumber(r.cache_read_tokens ?? 0, 'probe_responses_v2.cache_read_tokens'),
            cacheWriteTokens: requireNumber(r.cache_write_tokens ?? 0, 'probe_responses_v2.cache_write_tokens'),
            createdAt,
          }).run();
          stats.probeLogs++;
        }
      })();
    }

    dst.$client.transaction(() => {
      if (tableExists(src, 'image_alt_texts')) {
        const rows = src.prepare('SELECT * FROM image_alt_texts ORDER BY id ASC').all() as Array<Record<string, unknown>>;
        for (const r of rows) {
          const altText = String(r.alt_text);
          const res = dst.insert(mediaDescriptions).values({
            hash: String(r.image_hash),
            altText,
            createdAt: requireNumber(r.created_at, 'image_alt_texts.created_at'),
          }).onConflictDoUpdate({
            target: mediaDescriptions.hash,
            set: { altText },
          }).run();
          stats.mediaDescriptions += res.changes;
        }
      }
      for (const desc of inlineDescriptions.values()) {
        const res = dst.insert(mediaDescriptions).values(desc).onConflictDoNothing().run();
        stats.mediaDescriptions += res.changes;
      }
    })();

    // Legacy v2 agent_sessions use incompatible wire/state formats; persist lossless
    // chat_windows frontiers/watermarks so every chat re-seeds cleanly on first v3 turn.
    const primaryByChat = new Map<string, { cursorMs: number; remappedFedId: number; updatedAt: number }>();
    if (tableExists(src, 'primary_sessions')) {
      const rows = src.prepare('SELECT * FROM primary_sessions').all() as Array<Record<string, unknown>>;
      for (const r of rows) {
        const chatId = String(r.chat_id);
        const comp = latestCompactionByChat.get(chatId);
        const oldFedId = requireNumber(r.last_fed_event_id, 'primary_sessions.last_fed_event_id');
        let remappedFedId = 0;
        if (oldFedId > 0) {
          const mapped = eventIdMap.get(oldFedId);
          if (mapped == null)
            throw new Error(`primary_sessions(${chatId}) references unknown legacy event id ${oldFedId}`);
          remappedFedId = mapped;
        }
        const updatedAt = requireNumber(r.updated_at, 'primary_sessions.updated_at');
        const cursorMs = r.compaction_cursor_ms != null
          ? requireNumber(r.compaction_cursor_ms, 'primary_sessions.compaction_cursor_ms')
          : (comp?.cursorMs ?? 0);
        primaryByChat.set(chatId, { cursorMs, remappedFedId, updatedAt });
      }
    }

    const windowChatIds = new Set<string>([
      ...primaryByChat.keys(),
      ...latestCompactionByChat.keys(),
      ...maxProbeByChat.keys(),
    ]);
    dst.$client.transaction(() => {
      for (const chatId of windowChatIds) {
        const primary = primaryByChat.get(chatId);
        const comp = latestCompactionByChat.get(chatId);
        const probe = maxProbeByChat.get(chatId);
        const cursorMs = primary?.cursorMs ?? comp?.cursorMs ?? 0;
        const cursorEventId = cursorMs > 0
          ? findMaxEventIdAtOrBefore(chatEventTimeline.get(chatId), cursorMs - 1) + 1
          : 0;
        const windowEpochId = 1 + (compactionTimesByChat.get(chatId)?.length ?? 0);
        const lastProcessedEventId = Math.max(
          primary?.remappedFedId ?? 0,
          probe?.fedUpToEventId ?? 0,
        );
        const updatedAt = Math.max(
          primary?.updatedAt ?? 0,
          comp?.createdAt ?? 0,
          probe?.createdAt ?? 0,
        );
        dst.insert(chatWindows).values({
          chatId,
          windowEpochId,
          cursorEventId,
          summary: comp?.summary ?? null,
          lastProcessedEventId,
          offline: false,
          updatedAt,
        }).onConflictDoNothing().run();
      }
    })();

    return stats;
  } finally {
    src.close();
    dst.$client.close();
  }
};
