import type {
  ChatAttachment,
  ChatExternalReply,
  ChatForwardInfo,
  ChatLinkPreview,
  ChatPinnedMessage,
  ChatProfile,
  ChatReactionChange,
  ChatReactionKey,
  ChatUser,
  MessageSnapshot,
  ProfileAvatar,
  RichTextNode,
  SubagentEventRecord,
  SubagentToMainMessageType,
  ToolCallResultPart,
} from '@cahciua/contracts';

export interface ReactionGroup {
  readonly reaction: ChatReactionKey;
  readonly actors: readonly ChatUser[];
  readonly anonymousCount: number;
}

export interface TimelineLinkPreview {
  readonly index: number;
  readonly preview: ChatLinkPreview;
}

export type AvatarChange =
  | { readonly kind: 'set'; readonly photoId: string; readonly avatar: ProfileAvatar | null }
  | { readonly kind: 'cleared' };

export type MemoryChange =
  | { readonly kind: 'set'; readonly content: string }
  | { readonly kind: 'cleared' };

export type PinnedMessageChange =
  | { readonly kind: 'pinned'; readonly message: ChatPinnedMessage; readonly quoteInline: boolean }
  | { readonly kind: 'unpinned' };

export interface TimelineBase {
  readonly receivedAtMs: number;
  readonly timestampSec: number;
  readonly utcOffsetMin: number;
  readonly cacheGroup: number;
}

export interface TimelineSliceOptions {
  /** Automatically treated as a frozen checkpoint; replays the full window first, then returns only items emitted after this event ID. */
  readonly afterEventId: number;
  /** Omits self-generated `tool_call` / `isSelfSent` / `assistant` items after `afterEventId` while keeping `isSelfSent` messages frozen for reactions/enrichments. */
  readonly excludeSelfGenerated?: boolean;
}

export type TimelineItem =
  | (TimelineBase & {
    readonly kind: 'message';
    readonly messageId: string;
    readonly sender?: ChatUser;
    readonly content: readonly RichTextNode[];
    readonly attachments: readonly ChatAttachment[];
    readonly linkPreviews: readonly TimelineLinkPreview[];
    readonly reactions: readonly ReactionGroup[];
    readonly replyToMessageId?: string;
    readonly replyTo?: {
      readonly sender?: ChatUser;
      readonly content?: readonly RichTextNode[];
      readonly isSelfSent?: boolean;
    };
    readonly replyQuote?: readonly RichTextNode[];
    readonly externalReply?: ChatExternalReply;
    readonly forwardInfo?: ChatForwardInfo;
    readonly mediaGroupId?: string;
    readonly edited?: { readonly timestampSec: number; readonly utcOffsetMin: number };
    readonly isSelfSent?: boolean;
  })
  | (TimelineBase & {
    readonly kind: 'message_suppressed';
    readonly messageId: string;
    readonly reason: 'deleted' | 'blocked';
    readonly sender?: ChatUser;
  })
  | (TimelineBase & {
    readonly kind: 'message_edit';
    readonly messageId: string;
    readonly sender?: ChatUser;
    readonly content: readonly RichTextNode[];
    readonly attachments: readonly ChatAttachment[];
    readonly linkPreviews: readonly TimelineLinkPreview[];
  })
  | (TimelineBase & {
    readonly kind: 'message_delete';
    readonly messageIds: readonly string[];
  })
  | (TimelineBase & {
    readonly kind: 'reaction_update';
    readonly messageId: string;
    readonly added: readonly ChatReactionChange[];
    readonly removed: readonly ChatReactionChange[];
  })
  | (TimelineBase & {
    readonly kind: 'link_preview_update';
    readonly messageId: string;
    readonly linkPreviews: readonly TimelineLinkPreview[];
  })
  | {
    readonly kind: 'chat_profile_initial';
    readonly cacheGroup: number;
    readonly utcOffsetMin?: number;
    readonly title?: string;
    readonly avatarPhotoId?: string;
    readonly avatar?: ProfileAvatar | null;
    /** Always quoted inline because `chat_profile_initial` precedes all messages in the window. */
    readonly pinnedMessage?: ChatPinnedMessage;
    readonly memory?: string;
  }
  | (TimelineBase & {
    readonly kind: 'chat_profile_updated';
    readonly actor?: ChatUser;
    readonly titleChange?: { readonly from?: string; readonly to?: string };
    readonly avatarChange?: AvatarChange;
    readonly pinnedChange?: PinnedMessageChange;
  })
  | (TimelineBase & {
    readonly kind: 'user_profile_initial';
    readonly user: ChatUser;
    readonly avatar?: ProfileAvatar | null;
    readonly memory?: string;
  })
  | (TimelineBase & {
    readonly kind: 'user_profile_updated';
    readonly previous: ChatUser;
    readonly user: ChatUser;
    readonly avatarChange?: AvatarChange;
    readonly memoryChange?: MemoryChange;
  })
  | (TimelineBase & {
    readonly kind: 'members_joined';
    readonly actor?: ChatUser;
    readonly members: readonly ChatUser[];
  })
  | (TimelineBase & {
    readonly kind: 'member_left';
    readonly actor?: ChatUser;
    readonly member: ChatUser;
  })
  | (TimelineBase & {
    readonly kind: 'task_completed';
    readonly taskId: number;
    readonly taskType: string;
    readonly intention?: string;
    readonly finalSummary: string;
    readonly outputId?: number;
  })
  | (TimelineBase & {
    readonly kind: 'agent_message';
    readonly fromAgentId: string;
    readonly messageType: SubagentToMainMessageType;
    readonly content: string;
    readonly final: boolean;
  })
  | (TimelineBase & {
    readonly kind: 'sticker_pack_updated';
    readonly packId: string;
    readonly title: string;
    readonly changes: string;
    readonly group?: true;
    readonly deleted: true;
  })
  | (TimelineBase & {
    readonly kind: 'sticker_pack_updated';
    readonly packId: string;
    readonly title: string;
    readonly changes: string;
    readonly group?: true;
    readonly removed: true;
  })
  | (TimelineBase & {
    readonly kind: 'sticker_pack_updated';
    readonly packId: string;
    readonly title: string;
    readonly stickerCount: number;
    readonly animatedCount: number;
    readonly pageCount: number;
    readonly summary: string;
    readonly changes: string;
    readonly group?: true;
    readonly deleted?: false;
    readonly removed?: false;
  })
  | (TimelineBase & {
    readonly kind: 'tool_call';
    readonly callId: string;
    readonly name: string;
    readonly args: string;
    readonly result?: readonly ToolCallResultPart[];
  })
  | (TimelineBase & {
    readonly kind: 'subagent_inbox';
    readonly subagentId: string;
    readonly eventId: number;
    readonly payload: Extract<SubagentEventRecord['payload'], { type: 'instruction' | 'status_request' }>;
  })
  | (TimelineBase & {
    readonly kind: 'subagent_assistant';
    readonly text: string;
  });

export interface TimelineResult {
  readonly items: readonly TimelineItem[];
  readonly lastCursor: number;
  readonly hasExternalContent: boolean;
}

export interface ReduceChatEventsOptions {
  readonly botUserId: string;
  readonly blockedUserIds?: ReadonlySet<string>;
  readonly frozenCheckpoints?: readonly number[];
  readonly slice?: TimelineSliceOptions;
  /** Defaults to `true`. Set `false` for `read_old_messages` so archived reads omit profile/avatar emissions. */
  readonly includeProfiles?: boolean;
  readonly initialChatProfile?: ChatProfile;
  readonly initialChatMemory?: string;
  readonly lookupAvatar?: (photoId: string) => ProfileAvatar | null;
  readonly lookupUserMemory?: (revisionId: number) => string | null;
  readonly lookupMessageSnapshot: (messageId: string, beforeEventId?: number) => MessageSnapshot | undefined;
  readonly lookupMessageLinkPreviews: (messageId: string, beforeEventId?: number) => ChatLinkPreview[] | undefined;
}

export interface ReduceSubagentEventsOptions {
  readonly subagentId: string;
  readonly slice?: TimelineSliceOptions;
  readonly utcOffsetMin?: number;
}
