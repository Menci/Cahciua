import type { ImageDetail, ImageMeta } from './content';
import type { AgentMessageType } from './records';

export type ChatUserRole = 'creator' | 'admin';

export interface ChatUser {
  id: string;
  displayName: string;
  contactName?: string;
  username?: string;
  isBot: boolean;
  tag?: string;
  role?: ChatUserRole;
  avatarPhotoId?: string;
  memoryRevisionId?: number;
}

export type ChatAttachmentType =
  | 'photo'
  | 'sticker'
  | 'animation'
  | 'video'
  | 'video_note'
  | 'audio'
  | 'voice'
  | 'document';

export interface ChatAttachment {
  type: ChatAttachmentType;
  mimeType?: string;
  fileName?: string;
  width?: number;
  height?: number;
  duration?: number;
  thumbnailHash?: string;
  /** Sampled frame timestamps in seconds when the blob referenced by `thumbnailHash` is a horizontal multi-frame strip. */
  frameTimestamps?: number[];
  /** Explicit error text recorded when ingress thumbnail or frame-strip generation failed. */
  mediaError?: string;
  stickerSetName?: string;
  stickerSetShortName?: string;
  documentId?: string;
  emoji?: string;
}

export interface ChatForwardInfo {
  sender?: ChatUser;
  senderName?: string;
  fromChatId?: string;
  fromUserId?: string;
}

export interface ChatCustomEmoji {
  id: string;
  pack?: string;
  packId?: string;
  fallback?: string;
}

const nonEmpty = (value?: string): string | undefined =>
  value !== undefined && value !== '' ? value : undefined;

export const mergeCustomEmoji = (
  base: ChatCustomEmoji,
  patch: Pick<ChatCustomEmoji, 'pack' | 'packId' | 'fallback'>,
): ChatCustomEmoji => {
  const pack = nonEmpty(base.pack) ?? nonEmpty(patch.pack);
  const packId = nonEmpty(base.packId) ?? nonEmpty(patch.packId);
  const fallback = nonEmpty(base.fallback) ?? nonEmpty(patch.fallback);
  return {
    id: base.id,
    ...(pack ? { pack } : {}),
    ...(packId ? { packId } : {}),
    ...(fallback ? { fallback } : {}),
  };
};

export type ChatReactionKey =
  | { kind: 'emoji'; emoji: string }
  | { kind: 'custom_emoji'; customEmoji: ChatCustomEmoji };

export const reactionKeyId = (key: ChatReactionKey): string =>
  key.kind === 'emoji' ? `e:${key.emoji}` : `ce:${key.customEmoji.id}`;

export type ChatReactionChange =
  | { reaction: ChatReactionKey; actor: ChatUser; count?: undefined }
  | { reaction: ChatReactionKey; actor?: undefined; count: number };

export interface ChatReactionPayload {
  type: 'reaction';
  messageId: string;
  added: ChatReactionChange[];
  removed: ChatReactionChange[];
}

export interface RichTextListItem {
  checked?: boolean;
  children: RichTextNode[];
}

export interface RichTextTableCell {
  header?: boolean;
  colspan?: number;
  rowspan?: number;
  align?: 'left' | 'center' | 'right';
  children: RichTextNode[];
}

export interface RichTextTableRow {
  cells: RichTextTableCell[];
}

export type RichTextNode =
  | { type: 'text'; text: string }
  | { type: 'code'; text: string }
  | { type: 'pre'; text: string; lang?: string }
  | { type: 'math' | 'math_block'; text: string }
  | {
    type: 'bold' | 'italic' | 'underline' | 'strike' | 'spoiler' | 'mark' | 'sub' | 'sup' | 'footer' | 'aside';
    children: RichTextNode[];
  }
  | { type: 'blockquote'; expandable?: boolean; children: RichTextNode[] }
  | { type: 'link'; href: string; children: RichTextNode[] }
  | { type: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; children: RichTextNode[] }
  | { type: 'list'; ordered: boolean; start?: number; items: RichTextListItem[] }
  | { type: 'table'; caption?: RichTextNode[]; rows: RichTextTableRow[] }
  | { type: 'details'; open?: boolean; summary: RichTextNode[]; children: RichTextNode[] }
  | { type: 'hr' }
  | ({ type: 'custom_emoji' } & ChatCustomEmoji)
  | { type: 'contact'; name: string; phone: string; uid?: string; vcard?: string }
  | { type: 'attachment'; index: number; caption?: RichTextNode[] };

export const appendRichTextNodes = (target: RichTextNode[], nodes: readonly RichTextNode[]): void => {
  for (const node of nodes) {
    const prev = target.at(-1);
    if (node.type === 'text' && prev?.type === 'text')
      prev.text += node.text;
    else
      target.push(node);
  }
};

export const walkRichText = (
  nodes: readonly RichTextNode[],
  visit: (node: RichTextNode) => 'skip' | 'stop' | void,
): boolean => {
  for (const node of nodes) {
    const action = visit(node);
    if (action === 'stop') return false;
    if (action === 'skip') continue;
    switch (node.type) {
    case 'text':
    case 'code':
    case 'pre':
    case 'math':
    case 'math_block':
    case 'custom_emoji':
    case 'contact':
    case 'hr':
      break;
    case 'list':
      for (const item of node.items) {
        if (!walkRichText(item.children, visit)) return false;
      }
      break;
    case 'table':
      if (node.caption && !walkRichText(node.caption, visit)) return false;
      for (const row of node.rows) {
        for (const cell of row.cells) {
          if (!walkRichText(cell.children, visit)) return false;
        }
      }
      break;
    case 'details':
      if (!walkRichText(node.summary, visit)) return false;
      if (!walkRichText(node.children, visit)) return false;
      break;
    case 'attachment':
      if (node.caption && !walkRichText(node.caption, visit)) return false;
      break;
    default:
      if (!walkRichText(node.children, visit)) return false;
      break;
    }
  }
  return true;
};

export const mapRichText = (
  nodes: readonly RichTextNode[],
  transform: (node: RichTextNode) => RichTextNode,
): RichTextNode[] =>
  nodes.map((node): RichTextNode => {
    switch (node.type) {
    case 'text':
    case 'code':
    case 'pre':
    case 'math':
    case 'math_block':
    case 'custom_emoji':
    case 'contact':
    case 'hr':
      return transform(node);
    case 'list':
      return transform({
        ...node,
        items: node.items.map(item => ({
          ...item,
          children: mapRichText(item.children, transform),
        })),
      });
    case 'table':
      return transform({
        ...node,
        ...(node.caption ? { caption: mapRichText(node.caption, transform) } : {}),
        rows: node.rows.map(row => ({
          cells: row.cells.map(cell => ({
            ...cell,
            children: mapRichText(cell.children, transform),
          })),
        })),
      });
    case 'details':
      return transform({
        ...node,
        summary: mapRichText(node.summary, transform),
        children: mapRichText(node.children, transform),
      });
    case 'attachment':
      return transform({
        ...node,
        ...(node.caption ? { caption: mapRichText(node.caption, transform) } : {}),
      });
    default:
      return transform({
        ...node,
        children: mapRichText(node.children, transform),
      });
    }
  });

export interface ChatExternalReply {
  origin: ChatForwardInfo;
  quote?: RichTextNode[];
  mediaType?: string;
}

export type ChatServiceAction =
  | { action: 'members_joined'; members: ChatUser[] }
  | { action: 'member_left'; member: ChatUser };

export interface ChatPinnedMessage {
  messageId: string;
  sender?: ChatUser;
  plainText: string;
  timestampSec?: number;
}

export interface ChatProfile {
  title?: string;
  avatarPhotoId?: string;
  pinnedMessage?: ChatPinnedMessage;
  groupStickerPackId?: string;
}

export interface ChatProfilePayload {
  type: 'chat_profile';
  profile: ChatProfile;
  actor?: ChatUser;
  origin: 'live' | 'sync';
}

export interface ChatLinkPreviewImage {
  width?: number;
  height?: number;
  thumbnailHash?: string;
  /** Source image URL for direct HTTP previews, enabling on-demand full-res reads. */
  imageUrl?: string;
  /** Routes on-demand full-res downloads to `ChatPlatform.downloadWebPagePhoto`. */
  fromPlatformWebPage?: boolean;
  /** Explicit error text recorded when link preview image thumbnailing failed. */
  mediaError?: string;
}

export interface ChatLinkPreview {
  url: string;
  resolvedUrl?: string;
  siteName?: string;
  title?: string;
  description?: string;
  author?: string;
  image?: ChatLinkPreviewImage;
}

/**
 * Initial message payload persisted in `events`.
 * Keep `extractMessageFtsText` / `extractEventFtsText` in `packages/db/src/chat-fts.ts`
 * in sync whenever adding new user-visible text fields (e.g. captions, previews, quotes).
 */
export interface ChatMessagePayload {
  type: 'message';
  messageId: string;
  sender?: ChatUser;
  content: RichTextNode[];
  plainText: string;
  attachments: ChatAttachment[];
  linkPreviews?: ChatLinkPreview[];
  replyToMessageId?: string;
  replyQuote?: RichTextNode[];
  externalReply?: ChatExternalReply;
  forwardInfo?: ChatForwardInfo;
  mediaGroupId?: string;
  initialReactions?: ChatReactionChange[];
  isSelfSent?: boolean;
}

/**
 * Message edit payload persisted in `events`.
 * Keep `extractMessageFtsText` / `extractEventFtsText` in `packages/db/src/chat-fts.ts`
 * in sync whenever adding new user-visible text fields.
 */
export interface ChatEditPayload {
  type: 'edit';
  messageId: string;
  sender?: ChatUser;
  content: RichTextNode[];
  plainText: string;
  attachments: ChatAttachment[];
  linkPreviews?: ChatLinkPreview[];
}

/**
 * Append-only link-preview enrichment for a frozen message row.
 * Keep `packages/db/src/chat-fts.ts` in sync whenever adding new enriched text fields.
 */
export interface ChatMessageEnrichPayload {
  type: 'message_enrich';
  messageId: string;
  linkPreviews?: ChatLinkPreview[];
}

export interface ChatDeletePayload {
  type: 'delete';
  messageIds: string[];
}

export interface ChatServicePayload {
  type: 'service';
  actor?: ChatUser;
  action: ChatServiceAction;
}

export interface TaskCompletedPayload {
  type: 'task_completed';
  taskId: number;
  taskType: string;
  intention?: string;
  finalSummary: string;
  /** SQLite `tool_outputs.id` when the completed task's full output exceeded truncation limits; readable via `read_tool_output`. */
  outputId?: number;
}

export type ToolCallResultPart =
  | { type: 'text'; text: string }
  | { type: 'image'; thumbnailHash: string; detail?: ImageDetail; meta?: ImageMeta };

export interface MessageSnapshot {
  sender?: ChatUser;
  content: RichTextNode[];
  plainText: string;
}

export interface ToolCallPayload {
  type: 'tool_call';
  callId: string;
  name: string;
  args: string;
  result?: ToolCallResultPart[];
}

export interface AgentMessagePayload<T extends AgentMessageType = AgentMessageType> {
  type: 'agent_message';
  fromAgentPath: string;
  messageType: T;
  content: string;
}

export type StickerPackUpdatedPayload =
  | {
    type: 'sticker_pack_updated';
    packId: string;
    title: string;
    changes: string;
    group?: true;
    deleted: true;
  }
  | {
    type: 'sticker_pack_updated';
    packId: string;
    title: string;
    changes: string;
    group?: true;
    removed: true;
  }
  | {
    type: 'sticker_pack_updated';
    packId: string;
    title: string;
    stickerCount: number;
    animatedCount: number;
    pageCount: number;
    summary: string;
    changes: string;
    group?: true;
    deleted?: false;
    removed?: false;
  };

/**
 * Exhaustive union of persisted chat event payloads.
 * Adding a new variant requires updating `extractEventFtsText` in
 * `packages/db/src/chat-fts.ts` (enforced via an exhaustive `switch`).
 */
export type ChatEventPayload =
  | ChatMessagePayload
  | ChatEditPayload
  | ChatMessageEnrichPayload
  | ChatDeletePayload
  | ChatReactionPayload
  | ChatServicePayload
  | ChatProfilePayload
  | TaskCompletedPayload
  | ToolCallPayload
  | AgentMessagePayload<Exclude<AgentMessageType, 'task'>>
  | StickerPackUpdatedPayload;

export type ChatEventType = ChatEventPayload['type'];

export interface ChatEvent<P extends ChatEventPayload = ChatEventPayload> {
  chatId: string;
  /** Local ingress timestamp captured before async transforms; ordering source of truth. */
  receivedAtMs: number;
  /** Platform server timestamp shown to the model. */
  timestampSec: number;
  /** Local UTC offset in minutes captured at ingress for rendered timestamps. */
  utcOffsetMin: number;
  payload: P;
}

export interface StoredChatEvent {
  id: number;
  event: ChatEvent;
}

export const chatPinnedMessagesEqual = (
  a: ChatPinnedMessage | undefined,
  b: ChatPinnedMessage | undefined,
): boolean => {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.messageId === b.messageId
    && a.plainText === b.plainText
    && a.timestampSec === b.timestampSec
    && a.sender?.id === b.sender?.id
    && a.sender?.displayName === b.sender?.displayName
    && a.sender?.username === b.sender?.username;
};

export const normalizeUrlKey = (rawUrl: string): string => {
  try {
    const parsed = new URL(rawUrl);
    // Preserve SPA hash-router paths such as `music.163.com/#/song?id=...`.
    if (!parsed.hash.startsWith('#/')) parsed.hash = '';
    return parsed.href.replace(/\/+$/, '');
  } catch {
    return rawUrl.trim();
  }
};

const mergeSinglePreview = (
  existing: ChatLinkPreview,
  incoming: ChatLinkPreview,
): { merged: ChatLinkPreview; changed: boolean } => {
  const merged: ChatLinkPreview = { ...existing };
  let changed = false;

  const fill = <K extends 'resolvedUrl' | 'siteName' | 'title' | 'description' | 'author'>(key: K): void => {
    const next = incoming[key];
    if (!next) return;
    if (!merged[key]) {
      merged[key] = next;
      changed = true;
    }
  };

  fill('resolvedUrl');
  fill('siteName');
  fill('title');
  fill('description');
  fill('author');

  if (incoming.image) {
    const preferIncomingImage = !merged.image
      || (!merged.image.thumbnailHash && Boolean(incoming.image.thumbnailHash));
    if (preferIncomingImage) {
      merged.image = incoming.image;
      changed = true;
    }
  }

  return { merged, changed };
};

export const mergeLinkPreviews = (
  existing: readonly ChatLinkPreview[] | undefined,
  incoming: readonly ChatLinkPreview[] | undefined,
): { previews: ChatLinkPreview[]; changed: boolean; changedIndices: number[] } => {
  const out = existing ? existing.map(p => ({ ...p })) : [];
  if (!incoming || incoming.length === 0) return { previews: out, changed: false, changedIndices: [] };

  const changedIndexSet = new Set<number>();
  for (const next of incoming) {
    const nextKeys = new Set([normalizeUrlKey(next.url), ...(next.resolvedUrl ? [normalizeUrlKey(next.resolvedUrl)] : [])]);
    const idx = out.findIndex(cur =>
      nextKeys.has(normalizeUrlKey(cur.url))
      || (cur.resolvedUrl !== undefined && nextKeys.has(normalizeUrlKey(cur.resolvedUrl))));
    if (idx === -1) {
      out.push({ ...next });
      changedIndexSet.add(out.length - 1);
    } else {
      const res = mergeSinglePreview(out[idx]!, next);
      if (res.changed) {
        out[idx] = res.merged;
        changedIndexSet.add(idx);
      }
    }
  }
  const changedIndices = [...changedIndexSet].sort((a, b) => a - b);
  return { previews: out, changed: changedIndices.length > 0, changedIndices };
};
