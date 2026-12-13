import { imageCacheKey } from '@cahciua/contracts';
import type {
  ChatAttachment,
  ChatAttachmentType,
  ChatEventPayload,
  ChatExternalReply,
  ChatForwardInfo,
  ChatServiceAction,
  ChatUser,
  RichTextNode,
} from '@cahciua/contracts';
import { formatToolResultText } from '@cahciua/llm';
import type { ConversationEntry, ToolResult } from '@cahciua/llm';
import type { Logger } from '@guiiai/logg';
import Database from 'better-sqlite3';

import { createDatabase, runMigrations } from './client';
import { entryCodec } from './codec';
import {
  agentSessionEntries,
  agentSessions,
  backgroundTasks,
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
  stickerSetName: string | null;
  createdAt: number;
}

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
    const animationHash = typeof att.animationHash === 'string' ? att.animationHash : undefined;
    const stickerSetName = typeof att.stickerSetName === 'string' ? att.stickerSetName : undefined;
    if (typeof att.altText === 'string' && att.altText.trim().length > 0) {
      const hash = animationHash ?? (thumbnailWebp ? imageCacheKey(thumbnailWebp) : undefined);
      if (hash && !inlineDescriptions.has(hash)) {
        inlineDescriptions.set(hash, {
          hash,
          altText: att.altText,
          stickerSetName: stickerSetName ?? null,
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
      ...(animationHash ? { animationHash } : {}),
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
    case 'mention':
      return [{
        type: 'mention',
        ...(n.userId ? { uid: n.userId } : {}),
        children: legacyNodesToRichText(n.children ?? []),
      }];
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
  compactions: number;
  probeLogs: number;
  mediaDescriptions: number;
  backgroundTasks: number;
  agentSessions: number;
  agentSessionEntries: number;
}

/**
 * One-shot migration from the v2 schema into a fresh v3 SQLite database.
 * Never modifies the source database file.
 */
export const migrateV2ToV3 = async (
  oldDbPath: string,
  newDbPath: string,
  logger: Logger,
): Promise<MigrationStats> => {
  const src = new Database(oldDbPath, { readonly: true });
  const dst = createDatabase(newDbPath, logger);
  runMigrations(dst, logger);

  const stats: MigrationStats = {
    users: 0,
    messages: 0,
    events: 0,
    toolCallEvents: 0,
    compactions: 0,
    probeLogs: 0,
    mediaDescriptions: 0,
    backgroundTasks: 0,
    agentSessions: 0,
    agentSessionEntries: 0,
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

    if (tableExists(src, 'events')) {
      const rows = src.prepare('SELECT * FROM events ORDER BY received_at ASC, id ASC').all() as Array<Record<string, unknown>>;
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i]!;
        const oldId = requireNumber(r.id, 'events.id');
        const receivedAtMs = requireNumber(r.received_at, 'events.received_at');
        const timestampSec = requireNumber(r.timestamp, 'events.timestamp');
        const utcOffsetMin = requireNumber(r.utc_offset_min, 'events.utc_offset_min');
        const type = String(r.type);
        let payload: ChatEventPayload;

        if (type === 'message') {
          const { content, plainText, sender, attachments } = decodeLegacyEventContent(r, receivedAtMs, inlineDescriptions);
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
            messageId: String(r.message_id),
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
          payload = {
            type: 'edit',
            messageId: String(r.message_id),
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
          const action = parseJson<ChatServiceAction>(r.service_action as string | null);
          if (!action) throw new Error(`Legacy service event ${oldId} has no service_action`);
          payload = {
            type: 'service',
            ...(actor ? { actor } : {}),
            action,
          };
        } else if (type === 'task_completed') {
          const rt = parseJson<{
            taskId: number;
            taskType: string;
            intention?: string;
            finalSummary: string;
            hasFullOutput: boolean;
          }>(r.runtime_data as string | null);
          if (!rt) throw new Error(`Legacy task_completed event ${oldId} has no runtime_data`);
          payload = {
            type: 'task_completed',
            taskId: rt.taskId,
            taskType: rt.taskType,
            ...(rt.intention ? { intention: rt.intention } : {}),
            finalSummary: rt.finalSummary,
            hasFullOutput: rt.hasFullOutput,
          };
        } else {
          throw new Error(`Unknown legacy event type "${type}" on event ${oldId}`);
        }

        combinedEvents.push({
          oldEventId: oldId,
          sourceKind: 0,
          sourceOrder: i,
          chatId: String(r.chat_id),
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

    const lastTurnStatsByChat = new Map<string, { requestedAt: number; inputTokens: number; interrupted: boolean }>();
    if (tableExists(src, 'turn_responses_v2')) {
      const rows = src.prepare('SELECT * FROM turn_responses_v2 ORDER BY requested_at ASC, id ASC').all() as Array<Record<string, unknown>>;
      let toolSeq = 0;
      for (const r of rows) {
        const chatId = String(r.chat_id);
        const requestedAt = requireNumber(r.requested_at, 'turn_responses_v2.requested_at');
        const inputTokens = requireNumber(r.input_tokens, 'turn_responses_v2.input_tokens');
        const parsed = await entryCodec.parse(String(r.entries)) as ConversationEntry[];

        const results = new Map<string, ToolResult>();
        let interrupted = false;
        for (const e of parsed) {
          if (e.kind === 'toolResult') {
            results.set(e.callId, e);
            if (e.requiresFollowUp) interrupted = true;
          }
        }
        lastTurnStatsByChat.set(chatId, { requestedAt, inputTokens, interrupted });

        const utcOffsetMin = -new Date(requestedAt).getTimezoneOffset();
        for (const e of parsed) {
          if (e.kind !== 'message' || e.role !== 'assistant') continue;
          for (const part of e.parts) {
            if (part.kind !== 'toolCall' || part.name === 'send_message') continue;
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
                ...(res ? { result: formatToolResultText(res.payload) } : {}),
              },
            });
          }
        }
      }
    }

    combinedEvents.sort((a, b) =>
      a.receivedAtMs - b.receivedAtMs
      || a.sourceKind - b.sourceKind
      || a.sourceOrder - b.sourceOrder);

    const eventIdMap = new Map<number, number>();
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
        if (row.oldEventId != null) {
          eventIdMap.set(row.oldEventId, newId);
          stats.events++;
        } else {
          stats.toolCallEvents++;
        }
      }
    })();

    const latestCompactionByChat = new Map<string, { cursorMs: number; summary: string; createdAt: number }>();
    if (tableExists(src, 'compactions')) {
      const rows = src.prepare('SELECT * FROM compactions ORDER BY id ASC').all() as Array<Record<string, unknown>>;
      dst.$client.transaction(() => {
        for (const r of rows) {
          const chatId = String(r.chat_id);
          const newCursorMs = requireNumber(r.new_cursor_ms, 'compactions.new_cursor_ms');
          const summary = String(r.summary);
          const createdAt = requireNumber(r.created_at, 'compactions.created_at');
          latestCompactionByChat.set(chatId, { cursorMs: newCursorMs, summary, createdAt });
          dst.insert(compactions).values({
            chatId,
            fromSessionId: null,
            toSessionId: null,
            oldCursorMs: requireNumber(r.old_cursor_ms, 'compactions.old_cursor_ms'),
            newCursorMs,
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

    if (tableExists(src, 'probe_responses_v2')) {
      const rows = src.prepare('SELECT * FROM probe_responses_v2 ORDER BY id ASC').all() as Array<Record<string, unknown>>;
      const findFedEventStmt = dst.$client.prepare(
        'SELECT MAX(id) AS maxId FROM events WHERE chat_id = ? AND received_at <= ?',
      );
      const prepared: Array<typeof probeLogs.$inferInsert> = [];
      for (const r of rows) {
        const chatId = String(r.chat_id);
        const requestedAtMs = requireNumber(r.requested_at, 'probe_responses_v2.requested_at');
        let decision: 'send_message' | 'any' | 'no_action' | 'invalid' = r.is_activated ? 'send_message' : 'no_action';
        let reason: string | null = null;
        const entries = await entryCodec.parse(String(r.entries)) as ConversationEntry[];
        for (const e of entries) {
          if (e.kind !== 'message' || e.role !== 'assistant') continue;
          for (const p of e.parts) {
            if (p.kind !== 'toolCall' || p.name !== 'decide') continue;
            try {
              const args = JSON.parse(p.args) as { should_act?: string; reason?: string };
              if (args.should_act === 'send_message' || args.should_act === 'any' || args.should_act === 'no_action')
                decision = args.should_act;
              if (typeof args.reason === 'string') reason = args.reason;
            } catch (error) {
              // Historical model tool args may be malformed JSON; keep fallback from is_activated column.
              logger.withError(error).withFields({ chatId, requestedAtMs }).warn('Malformed legacy probe decide args');
            }
          }
        }
        const fedRow = findFedEventStmt.get(chatId, requestedAtMs) as { maxId: number | null };
        prepared.push({
          chatId,
          requestedAtMs,
          fedUpToEventId: fedRow.maxId ?? 0,
          decision,
          reason,
          modelName: String(r.model_name ?? ''),
          inputTokens: requireNumber(r.input_tokens, 'probe_responses_v2.input_tokens'),
          outputTokens: requireNumber(r.output_tokens, 'probe_responses_v2.output_tokens'),
          cacheReadTokens: requireNumber(r.cache_read_tokens ?? 0, 'probe_responses_v2.cache_read_tokens'),
          cacheWriteTokens: requireNumber(r.cache_write_tokens ?? 0, 'probe_responses_v2.cache_write_tokens'),
          createdAt: requireNumber(r.created_at, 'probe_responses_v2.created_at'),
        });
      }
      dst.$client.transaction(() => {
        for (const row of prepared) {
          dst.insert(probeLogs).values(row).run();
          stats.probeLogs++;
        }
      })();
    }

    dst.$client.transaction(() => {
      if (tableExists(src, 'image_alt_texts')) {
        const rows = src.prepare('SELECT * FROM image_alt_texts ORDER BY id ASC').all() as Array<Record<string, unknown>>;
        for (const r of rows) {
          const altText = String(r.alt_text);
          const stickerSetName = r.sticker_set_name != null ? String(r.sticker_set_name) : null;
          const res = dst.insert(mediaDescriptions).values({
            hash: String(r.image_hash),
            altText,
            stickerSetName,
            createdAt: requireNumber(r.created_at, 'image_alt_texts.created_at'),
          }).onConflictDoUpdate({
            target: mediaDescriptions.hash,
            set: { altText, stickerSetName },
          }).run();
          stats.mediaDescriptions += res.changes;
        }
      }
      for (const desc of inlineDescriptions.values()) {
        const res = dst.insert(mediaDescriptions).values(desc).onConflictDoNothing().run();
        stats.mediaDescriptions += res.changes;
      }
    })();

    if (tableExists(src, 'background_tasks')) {
      const rows = src.prepare('SELECT * FROM background_tasks ORDER BY id ASC').all() as Array<Record<string, unknown>>;
      dst.$client.transaction(() => {
        for (const r of rows) {
          const parsedParams = parseJson<unknown>(r.params as string | null);
          if (parsedParams === undefined) throw new Error(`Legacy background task ${String(r.id)} has empty params`);
          dst.insert(backgroundTasks).values({
            id: requireNumber(r.id, 'background_tasks.id'),
            sessionId: String(r.session_id),
            typeName: String(r.type_name),
            intention: r.intention != null ? String(r.intention) : null,
            timeoutMs: requireNumber(r.timeout_ms, 'background_tasks.timeout_ms'),
            completed: Boolean(r.completed),
            params: parsedParams,
            checkpoint: parseJson<unknown>(r.checkpoint as string | null) ?? null,
            startedMs: requireNumber(r.started_ms, 'background_tasks.started_ms'),
            lastUpdatedMs: requireNumber(r.last_updated_ms, 'background_tasks.last_updated_ms'),
            finalSummary: r.final_summary != null ? String(r.final_summary) : null,
            fullOutputPath: r.full_output_path != null ? String(r.full_output_path) : null,
          }).run();
          stats.backgroundTasks++;
        }
      })();
    }

    if (tableExists(src, 'primary_sessions')) {
      const rows = src.prepare('SELECT * FROM primary_sessions').all() as Array<Record<string, unknown>>;
      const hasEntriesTable = tableExists(src, 'primary_session_entries');
      dst.$client.transaction(() => {
        for (const r of rows) {
          const chatId = String(r.chat_id);
          const oldGen = requireNumber(r.generation, 'primary_sessions.generation');
          const adapterKind = String(r.adapter_kind);
          const needsSeed = Boolean(r.needs_seed);
          const comp = latestCompactionByChat.get(chatId);
          const turnStats = lastTurnStatsByChat.get(chatId);
          const afterComp = turnStats && (!comp || turnStats.requestedAt >= comp.createdAt) ? turnStats : undefined;
          const oldFedId = requireNumber(r.last_fed_event_id, 'primary_sessions.last_fed_event_id');
          let remappedFedId = 0;
          if (!needsSeed && oldFedId > 0) {
            const mapped = eventIdMap.get(oldFedId);
            if (mapped == null)
              throw new Error(`primary_sessions(${chatId}) references unknown legacy event id ${oldFedId}`);
            remappedFedId = mapped;
          }
          const updatedAt = requireNumber(r.updated_at, 'primary_sessions.updated_at');
          const res = dst.insert(agentSessions).values({
            chatId,
            role: 'primary',
            adapterKind,
            modelName: String(r.model_name ?? ''),
            systemHash: String(r.system_hash ?? ''),
            providerSessionId: r.provider_session_id != null ? String(r.provider_session_id) : null,
            cursorMs: r.compaction_cursor_ms != null
              ? requireNumber(r.compaction_cursor_ms, 'primary_sessions.compaction_cursor_ms')
              : (comp?.cursorMs ?? 0),
            seedSummary: comp?.summary ?? null,
            lastFedEventId: needsSeed ? 0 : remappedFedId,
            lastInputTokens: needsSeed ? 0 : (afterComp?.inputTokens ?? 0),
            interrupted: !needsSeed && adapterKind === 'llm' ? (afterComp?.interrupted ?? false) : false,
            needsSeed,
            active: true,
            createdAt: updatedAt,
            updatedAt,
          }).run();
          const newSessionId = Number(res.lastInsertRowid);
          stats.agentSessions++;

          if (hasEntriesTable) {
            const entryRows = src.prepare(
              'SELECT * FROM primary_session_entries WHERE chat_id = ? AND generation = ? ORDER BY seq ASC, id ASC',
            ).all(chatId, oldGen) as Array<Record<string, unknown>>;
            for (const er of entryRows) {
              dst.insert(agentSessionEntries).values({
                sessionId: newSessionId,
                seq: requireNumber(er.seq, 'primary_session_entries.seq'),
                modelName: String(er.model_name ?? ''),
                entry: String(er.entry),
                createdAt: requireNumber(er.created_at, 'primary_session_entries.created_at'),
              }).run();
              stats.agentSessionEntries++;
            }
          }
        }
      })();
    }

    return stats;
  } finally {
    src.close();
    dst.$client.close();
  }
};
