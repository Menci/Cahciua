import {
  isNonRetriableEnrichmentError,
  isProgrammerError,
  NonRetriableEnrichmentError,
  raceWithAbort,
  retryTransient,
  walkRichText,
} from '@cahciua/contracts';
import type {
  ChatCustomEmoji,
  ChatEvent,
  ChatLinkPreview,
  ChatPlatformHandlers,
  InboundAvatarHint,
  InboundBestEffortEnrichTarget,
  InboundEnrichmentPipeline,
  InboundRequiredEnrichTarget,
  PlatformStore,
  RichTextNode,
} from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';
import type { LimitFunction } from 'p-limit';
import type PQueue from 'p-queue';

import { adaptMessageContent } from './adaptation';
import type { TelegramMessageAdapter } from './adaptation';
import { classifyChatProfileAction } from './chat-profile-sync';
import type { ChatProfileServiceAction, ChatProfileSync, IngressPinnedUpdate } from './chat-profile-sync';
import { captureIngressMetadata } from './ingress-meta';
import type {
  IngressTelegramMessage,
  IngressTelegramMessageDelete,
  IngressTelegramMessageEdit,
  IngressTelegramReactionUpdate,
} from './ingress-meta';
import { getLru, setLru } from './lru';
import type { MemberCache } from './member-cache';
import type {
  Attachment,
  MessageEntity,
  TelegramReactionChange,
  TelegramUser,
} from './message';
import type { MetadataResolver } from './message/resolve-metadata';
import {
  getTelegramRetryAfterMs,
  isPermanentTelegramError,
  isTransientTelegramError,
} from './telegram-errors';
import type { UserbotClient } from './userbot';
import type { WebPageTracker } from './web-page-tracker';

export type InboundItem =
  | { kind: 'message'; chatId: string; message: IngressTelegramMessage; fromRecovery?: boolean }
  | { kind: 'edit'; chatId: string; edit: IngressTelegramMessageEdit }
  | { kind: 'delete'; chatId: string; del: IngressTelegramMessageDelete }
  | { kind: 'reaction'; chatId: string; reaction: IngressTelegramReactionUpdate }
  | { kind: 'pinned_update'; chatId: string; update: IngressPinnedUpdate };

type PreparedItem =
  | {
    kind: 'chat_profile';
    message: IngressTelegramMessage;
    action: ChatProfileServiceAction;
    avatarReady?: boolean;
    fromRecovery?: boolean;
  }
  | {
    kind: 'message';
    message: IngressTelegramMessage;
    linkPreviews: ChatLinkPreview[];
    avatarReady?: boolean;
    fromRecovery?: boolean;
    pendingWebPageId?: string;
  }
  | {
    kind: 'edit';
    edit: IngressTelegramMessageEdit;
    linkPreviews: ChatLinkPreview[];
    pendingWebPageId?: string;
  }
  | {
    kind: 'reaction';
    reaction: IngressTelegramReactionUpdate;
  };

const RECOVERY_MAX_RETRIES = 5;
const RECOVERY_MAX_RETRY_TIME_MS = 60_000;
const MAX_READY_USER_AVATARS = 4096;

const isPermanentInboundError = (error: unknown): boolean =>
  isNonRetriableEnrichmentError(error) || isPermanentTelegramError(error);

const collectReactionCustomEmojis = (
  reactions: readonly TelegramReactionChange[] | undefined,
): ChatCustomEmoji[] => {
  if (!reactions) return [];
  const out: ChatCustomEmoji[] = [];
  for (const item of reactions) {
    if (item.reaction.kind === 'custom_emoji')
      out.push({ ...item.reaction.customEmoji });
  }
  return out;
};

const collectCustomEmojis = (
  text: string,
  entities?: MessageEntity[],
  richContent?: readonly RichTextNode[],
  extraSpans: Array<{ text: string; entities?: MessageEntity[] }> = [],
  reactions?: readonly TelegramReactionChange[],
): ChatCustomEmoji[] => {
  const richEmojis: ChatCustomEmoji[] = [];
  if (richContent) {
    walkRichText(richContent, node => {
      if (node.type === 'custom_emoji') {
        richEmojis.push({
          id: node.id,
          ...(node.pack ? { pack: node.pack } : {}),
          ...(node.packId ? { packId: node.packId } : {}),
          ...(node.fallback ? { fallback: node.fallback } : {}),
        });
      }
    });
  }
  return [
    ...[{ text, entities }, ...extraSpans].flatMap(span => (span.entities ?? []).flatMap(ent => {
      if (ent.type !== 'custom_emoji') return [];
      if (!ent.customEmojiId) throw new Error('Custom emoji entity has no ID');
      const fallback = span.text.substring(ent.offset, ent.offset + ent.length);
      return [{
        id: ent.customEmojiId,
        ...(ent.customEmojiSetName ? { pack: ent.customEmojiSetName } : {}),
        ...(ent.customEmojiSetShortName ? { packId: ent.customEmojiSetShortName } : {}),
        ...(fallback ? { fallback } : {}),
      }];
    })),
    ...richEmojis,
    ...collectReactionCustomEmojis(reactions),
  ];
};

export const mergeAttachmentEnrichments = (
  attachments: readonly Attachment[],
  enrichments: InboundRequiredEnrichTarget['attachmentEnrichments'],
): Attachment[] =>
  attachments.map((att, i) => {
    const enrichment = enrichments[i];
    if (!enrichment) return { ...att };
    return {
      ...att,
      ...(enrichment.thumbnailHash !== undefined ? { thumbnailHash: enrichment.thumbnailHash } : {}),
      ...(enrichment.frameTimestamps !== undefined ? { frameTimestamps: enrichment.frameTimestamps } : {}),
      ...(enrichment.mediaError !== undefined ? { mediaError: enrichment.mediaError } : {}),
    };
  });

export interface InboundPipelineDeps {
  readonly userbot: UserbotClient;
  readonly botUserId: string;
  readonly store: PlatformStore;
  readonly enricher?: InboundEnrichmentPipeline;
  readonly adapter: TelegramMessageAdapter;
  readonly metadataResolver: MetadataResolver;
  readonly memberCache: MemberCache;
  readonly webPageTracker: WebPageTracker;
  readonly profileSync: ChatProfileSync;
  readonly prepareLimit: LimitFunction;
  readonly getCommitQueue: (chatId: string) => PQueue;
  readonly configuredChatIds: ReadonlySet<string>;
  readonly knownChats: ReadonlySet<string>;
  readonly onBotSenderObserved?: (chatId: string, sender: TelegramUser) => void;
  readonly stopSignal: AbortSignal;
  readonly logger: Logger;
}

export interface InboundPipeline {
  readonly enqueueChat: (chatId: string, item: InboundItem, activeHandlers: ChatPlatformHandlers) => void;
  readonly persistDelete: (del: IngressTelegramMessageDelete) => { id: number; event: ChatEvent };
  readonly markSelfDeleted: (chatId: string, messageIds: readonly number[]) => void;
  readonly recoverMissedMessages: (observedAtMs: number) => Promise<InboundItem[]>;
}

/**
 * Coordinates parallel inbound preparation (metadata resolution, media &
 * best-effort enrichment, truncated rich-message refetch) and per-chat
 * ordered persistence/emission, plus startup gap recovery.
 */
export const createInboundPipeline = (deps: InboundPipelineDeps): InboundPipeline => {
  const {
    userbot,
    botUserId,
    store,
    enricher,
    adapter,
    metadataResolver,
    memberCache,
    webPageTracker,
    profileSync,
    prepareLimit,
    getCommitQueue,
    configuredChatIds,
    knownChats,
    onBotSenderObserved,
    stopSignal,
    logger: log,
  } = deps;

  const SELF_DELETE_DEDUP_TTL_MS = 60_000;
  const lastReadyUserAvatar = new Map<string, string>();
  const recoveredTopByChat = new Map<string, number>();
  const recoveredMessageKeys = new Set<string>();
  const selfDeletedIds = new Map<string, number>();

  const userAvatarKey = (chatId: string, userId: string): string => `${chatId}:${userId}`;
  const recoveredMessageKey = (chatId: string, messageId: number): string => `${chatId}:${messageId}`;

  const pruneSelfDeleted = (now: number): void => {
    for (const [key, expiresAt] of selfDeletedIds) {
      if (expiresAt <= now) selfDeletedIds.delete(key);
    }
  };

  const markSelfDeleted = (chatId: string, messageIds: readonly number[]): void => {
    const now = Date.now();
    pruneSelfDeleted(now);
    const expiresAt = now + SELF_DELETE_DEDUP_TTL_MS;
    for (const id of messageIds)
      selfDeletedIds.set(recoveredMessageKey(chatId, id), expiresAt);
  };

  const consumeUnrecordedDeletes = (chatId: string, messageIds: readonly number[]): number[] => {
    if (selfDeletedIds.size === 0) return [...messageIds];
    const now = Date.now();
    pruneSelfDeleted(now);
    const remaining: number[] = [];
    for (const id of messageIds) {
      const key = recoveredMessageKey(chatId, id);
      if (selfDeletedIds.delete(key)) continue;
      remaining.push(id);
    }
    return remaining;
  };

  const isRecoveredDuplicate = (chatId: string, messageId: number, fromRecovery?: boolean): boolean => {
    const recoveredTop = recoveredTopByChat.get(chatId);
    if (fromRecovery || recoveredTop == null || messageId > recoveredTop) return false;
    // `chat_profile` and `service` events persist without `message_id`, so check
    // the startup recovery key set in addition to `store.messageExists`.
    return recoveredMessageKeys.has(recoveredMessageKey(chatId, messageId))
      || store.messageExists(chatId, String(messageId));
  };

  const applyMemberRole = <T extends { chatId: string; sender?: TelegramUser }>(item: T): T => {
    if (!item.sender) return item;
    const nextSender = memberCache.applyToUser(item.chatId, item.sender);
    return nextSender !== item.sender ? { ...item, sender: nextSender } : item;
  };

  const applyReactionRoles = (
    chatId: string,
    changes: readonly TelegramReactionChange[],
  ): TelegramReactionChange[] =>
    changes.map(change => {
      if (!change.actor) return change;
      const nextActor = memberCache.applyToUser(chatId, change.actor);
      return nextActor !== change.actor ? { ...change, actor: nextActor } : change;
    });

  const resolveSenderAvatar = (
    msg: IngressTelegramMessage,
    avatarReady: boolean | undefined,
  ): IngressTelegramMessage => {
    if (!msg.sender || avatarReady !== false || msg.sender.avatarPhotoId === undefined)
      return msg;
    // Keep the last ready avatar for this chat when available; dropping it directly
    // would trigger a false `avatar="removed"` diff.
    const prior = getLru(lastReadyUserAvatar, userAvatarKey(msg.chatId, msg.sender.id));
    if (prior !== undefined)
      return { ...msg, sender: { ...msg.sender, avatarPhotoId: prior } };
    const rest = { ...msg.sender };
    delete rest.avatarPhotoId;
    return { ...msg, sender: rest };
  };

  const runRetryableOrDegrade = async <T>(params: {
    chatId: string;
    messageId: string;
    signal: AbortSignal;
    fromRecovery?: boolean;
    degradeMessage: string;
    run: () => Promise<T>;
    degrade: () => T;
  }): Promise<T> => {
    const fromRecovery = params.fromRecovery ?? false;
    try {
      return await retryTransient(() => params.run(), {
        maxRetries: fromRecovery ? RECOVERY_MAX_RETRIES : Infinity,
        baseDelayMs: 1_000,
        maxDelayMs: fromRecovery ? 15_000 : 30_000,
        ...(fromRecovery ? { maxRetryTimeMs: RECOVERY_MAX_RETRY_TIME_MS } : {}),
        signal: params.signal,
        shouldRetry: error => !isPermanentInboundError(error) && !isProgrammerError(error),
        getRetryAfterMs: getTelegramRetryAfterMs,
        onRetry: ({ error, attempt, delayMs }) => {
          log.withError(error).withFields({
            chatId: params.chatId,
            attempt,
            retryInMs: delayMs,
            ...(fromRecovery ? { fromRecovery: true } : {}),
          }).error('Inbound processing failed; retrying');
        },
      });
    } catch (error) {
      if (params.signal.aborted) throw error;
      if (isPermanentInboundError(error) || (fromRecovery && !isProgrammerError(error))) {
        log.withError(error).withFields({
          chatId: params.chatId,
          messageId: params.messageId,
          ...(fromRecovery ? { fromRecovery: true } : {}),
        }).warn(params.degradeMessage);
        return params.degrade();
      }
      throw error;
    }
  };

  const resolveTruncatedRichContent = async <T extends IngressTelegramMessage | IngressTelegramMessageEdit>(
    record: T,
    signal: AbortSignal,
    fromRecovery = false,
  ): Promise<T> => {
    if (!record.richContentTruncated) return record;
    const full = await runRetryableOrDegrade({
      chatId: record.chatId,
      messageId: String(record.messageId),
      signal,
      fromRecovery,
      degradeMessage: 'Failed to fetch full rich message content; preserving truncated message',
      run: () => raceWithAbort(userbot.fetchRichMessageContent(record.chatId, record.messageId), signal),
      degrade: () => undefined,
    });
    const resolved: T = { ...record };
    delete resolved.richContentTruncated;
    if (full) {
      resolved.text = full.text;
      resolved.richContent = full.richContent;
      if (full.attachments) resolved.attachments = full.attachments;
      else delete resolved.attachments;
    }
    return resolved;
  };

  const prepareEnrichedRecord = async <T extends IngressTelegramMessage | IngressTelegramMessageEdit>(
    rawRecord: T,
    options: {
      avatar?: InboundAvatarHint;
      fromRecovery?: boolean;
      getExtraSpans?: (resolved: T) => Array<{ text: string; entities?: MessageEntity[] }>;
    } = {},
  ): Promise<{ record: T; linkPreviews: ChatLinkPreview[]; avatarReady?: boolean; pendingWebPageId?: string }> => {
    const isConfigured = configuredChatIds.has(rawRecord.chatId);
    const memberRefreshPromise = isConfigured
      ? memberCache.ensureFresh(rawRecord.chatId)
      : Promise.resolve();
    const record = await resolveTruncatedRichContent(rawRecord, stopSignal, options.fromRecovery);
    const activeEnricher = isConfigured ? enricher : undefined;
    if (!activeEnricher) {
      const metadataPromise = runRetryableOrDegrade({
        chatId: record.chatId,
        messageId: String(record.messageId),
        signal: stopSignal,
        ...(options.fromRecovery ? { fromRecovery: true } : {}),
        degradeMessage: 'Metadata resolution degraded after non-retriable or recovery-bounded failure',
        run: () => metadataResolver.resolveMessageMetadata(record, stopSignal),
        degrade: () => record,
      });
      const [resolved] = await Promise.all([metadataPromise, memberRefreshPromise]);
      return { record: resolved, linkPreviews: [] };
    }

    const messageIdStr = String(record.messageId);
    const { hint, pendingTracker } = webPageTracker.createNativeWebPageHint(record.webPage, record.chatId, record.messageId);
    const bestEffortTarget: InboundBestEffortEnrichTarget = {
      chatId: record.chatId,
      messageId: messageIdStr,
      content: adaptMessageContent(record).content,
      ...(options.avatar ? { avatar: options.avatar } : {}),
      ...(hint ? { nativeWebPage: hint } : {}),
      linkPreviews: [],
    };

    const recordAbort = new AbortController();
    const recordSignal = AbortSignal.any([stopSignal, recordAbort.signal]);
    let lastResolved: T = record;
    const requiredPromise = runRetryableOrDegrade({
      chatId: record.chatId,
      messageId: messageIdStr,
      signal: recordSignal,
      ...(options.fromRecovery ? { fromRecovery: true } : {}),
      degradeMessage: 'Required inbound enrichment degraded after non-retriable or recovery-bounded failure',
      run: async () => {
        const resolved = await metadataResolver.resolveMessageMetadata(record, recordSignal);
        lastResolved = resolved;
        recordSignal.throwIfAborted();
        const mediaTarget: InboundRequiredEnrichTarget = {
          chatId: resolved.chatId,
          messageId: messageIdStr,
          attachments: resolved.attachments ?? [],
          customEmojis: collectCustomEmojis(
            resolved.text,
            resolved.entities,
            resolved.richContent,
            options.getExtraSpans?.(resolved),
            'initialReactions' in resolved ? resolved.initialReactions : undefined,
          ),
          downloadMedia: async (attachmentIndex, signal) => {
            try {
              return await userbot.downloadMessageMedia(resolved.chatId, resolved.messageId, attachmentIndex, signal);
            } catch (error) {
              if (isPermanentTelegramError(error))
                throw new NonRetriableEnrichmentError(error instanceof Error ? error.message : String(error), { cause: error });
              throw error;
            }
          },
          attachmentEnrichments: [],
        };
        await activeEnricher.enrichRequired(mediaTarget, recordSignal);
        if (!resolved.attachments) return resolved;
        return {
          ...resolved,
          attachments: mergeAttachmentEnrichments(resolved.attachments, mediaTarget.attachmentEnrichments),
        };
      },
      degrade: () => lastResolved,
    });

    const bestEffortPromise = activeEnricher.enrichBestEffort(bestEffortTarget, recordSignal);

    let enrichedRecord: T;
    try {
      [enrichedRecord] = await Promise.all([requiredPromise, bestEffortPromise, memberRefreshPromise]);
    } catch (error) {
      recordAbort.abort(error);
      void requiredPromise.catch(() => undefined);
      void bestEffortPromise.catch(() => undefined);
      throw error;
    }

    return {
      record: enrichedRecord,
      linkPreviews: bestEffortTarget.linkPreviews,
      ...(bestEffortTarget.avatarReady !== undefined ? { avatarReady: bestEffortTarget.avatarReady } : {}),
      ...(pendingTracker && !pendingTracker.wasConsumed() ? { pendingWebPageId: pendingTracker.webPageId } : {}),
    };
  };

  const prepareReaction = async (
    rawReaction: IngressTelegramReactionUpdate,
  ): Promise<Extract<PreparedItem, { kind: 'reaction' }>> => {
    const isConfigured = configuredChatIds.has(rawReaction.chatId);
    const memberRefreshPromise = isConfigured
      ? memberCache.ensureFresh(rawReaction.chatId)
      : Promise.resolve();

    const hasCustomEmojis = rawReaction.added.some(item => item.reaction.kind === 'custom_emoji')
      || rawReaction.removed.some(item => item.reaction.kind === 'custom_emoji');

    const resolveAndEnrich = async (): Promise<IngressTelegramReactionUpdate> => {
      if (!hasCustomEmojis) return rawReaction;
      let lastResolved = rawReaction;
      return await runRetryableOrDegrade({
        chatId: rawReaction.chatId,
        messageId: String(rawReaction.messageId),
        signal: stopSignal,
        degradeMessage: 'Reaction custom emoji enrichment degraded after non-retriable failure',
        run: async () => {
          const resolved = await metadataResolver.resolveReactionMetadata(rawReaction, stopSignal);
          lastResolved = resolved;
          stopSignal.throwIfAborted();
          if (isConfigured && enricher) {
            const mediaTarget: InboundRequiredEnrichTarget = {
              chatId: resolved.chatId,
              messageId: String(resolved.messageId),
              attachments: [],
              customEmojis: [
                ...collectReactionCustomEmojis(resolved.added),
                ...collectReactionCustomEmojis(resolved.removed),
              ],
              downloadMedia: async () => undefined,
              attachmentEnrichments: [],
            };
            await enricher.enrichRequired(mediaTarget, stopSignal);
          }
          return resolved;
        },
        degrade: () => lastResolved,
      });
    };

    const [resolvedReaction] = await Promise.all([resolveAndEnrich(), memberRefreshPromise]);
    return { kind: 'reaction', reaction: resolvedReaction };
  };

  const prepareInboundItem = async (
    item: Extract<InboundItem, { kind: 'message' | 'edit' | 'reaction' }>,
  ): Promise<PreparedItem | undefined> => {
    if (stopSignal.aborted) return undefined;

    if (item.kind === 'reaction')
      return await prepareReaction(item.reaction);

    if (item.kind === 'message') {
      const msg = item.message;
      if (isRecoveredDuplicate(msg.chatId, msg.messageId, item.fromRecovery))
        return undefined;

      const chatProfileAction = classifyChatProfileAction(msg);
      if (chatProfileAction) {
        const avatarPromise = chatProfileAction.kind === 'photo_edit' && chatProfileAction.photoId
          ? profileSync.enrichChatAvatar(msg.chatId, chatProfileAction.photoId)
          : Promise.resolve(undefined);
        const memberRefreshPromise = configuredChatIds.has(msg.chatId)
          ? memberCache.ensureFresh(msg.chatId)
          : Promise.resolve();
        const [avatarReady] = await Promise.all([avatarPromise, memberRefreshPromise]);
        return {
          kind: 'chat_profile',
          message: msg,
          action: chatProfileAction,
          ...(avatarReady !== undefined ? { avatarReady } : {}),
          ...(item.fromRecovery ? { fromRecovery: true } : {}),
        };
      }

      const isServiceMsg = adapter.adaptServiceEvent(msg) !== null;
      const avatarSender = !isServiceMsg && msg.sender ? msg.sender : undefined;
      const avatarPhotoId = avatarSender?.avatarPhotoId;
      const avatar: InboundAvatarHint | undefined = avatarSender && avatarPhotoId
        ? {
            photoId: avatarPhotoId,
            kind: 'user',
            download: signal => userbot.downloadUserProfilePhoto(avatarSender.id, {
              photoId: avatarPhotoId,
              ...(avatarSender.accessHash ? { accessHash: avatarSender.accessHash } : {}),
              signal,
            }),
          }
        : undefined;

      const prepared = await prepareEnrichedRecord(msg, {
        ...(avatar ? { avatar } : {}),
        ...(item.fromRecovery ? { fromRecovery: true } : {}),
        getExtraSpans: resolved => [
          ...(resolved.replyQuote ? [resolved.replyQuote] : []),
          ...(resolved.externalReply?.quote ? [resolved.externalReply.quote] : []),
        ],
      });
      return {
        kind: 'message',
        message: prepared.record,
        linkPreviews: prepared.linkPreviews,
        ...(prepared.avatarReady !== undefined ? { avatarReady: prepared.avatarReady } : {}),
        ...(item.fromRecovery ? { fromRecovery: true } : {}),
        ...(prepared.pendingWebPageId ? { pendingWebPageId: prepared.pendingWebPageId } : {}),
      };
    }

    const prepared = await prepareEnrichedRecord(item.edit);
    return {
      kind: 'edit',
      edit: prepared.record,
      linkPreviews: prepared.linkPreviews,
      ...(prepared.pendingWebPageId ? { pendingWebPageId: prepared.pendingWebPageId } : {}),
    };
  };

  const commitPrepared = async (prepared: PreparedItem, activeHandlers: ChatPlatformHandlers): Promise<void> => {
    if (prepared.kind === 'chat_profile') {
      const msg = applyMemberRole(prepared.message);
      if (isRecoveredDuplicate(msg.chatId, msg.messageId, prepared.fromRecovery))
        return;
      await profileSync.commitServiceAction(msg, prepared.action, prepared.avatarReady, activeHandlers);
      return;
    }

    if (prepared.kind === 'reaction') {
      const enriched: IngressTelegramReactionUpdate = {
        ...prepared.reaction,
        added: applyReactionRoles(prepared.reaction.chatId, prepared.reaction.added),
        removed: applyReactionRoles(prepared.reaction.chatId, prepared.reaction.removed),
      };
      const event = adapter.adaptReaction(enriched);
      const persisted = store.persistEvent(event);
      if (!configuredChatIds.has(enriched.chatId)) return;
      activeHandlers.onEvent(enriched.chatId, persisted.id, event);
      return;
    }

    if (prepared.kind === 'message') {
      const rawMsg = prepared.message;
      if (isRecoveredDuplicate(rawMsg.chatId, rawMsg.messageId, prepared.fromRecovery))
        return;

      const isConfigured = configuredChatIds.has(rawMsg.chatId);
      const withRoleBase = applyMemberRole(rawMsg);
      const withRole: IngressTelegramMessage = withRoleBase.initialReactions
        ? {
            ...withRoleBase,
            initialReactions: applyReactionRoles(withRoleBase.chatId, withRoleBase.initialReactions),
          }
        : withRoleBase;
      const serviceEvent = adapter.adaptServiceEvent(withRole);
      const trackAvatar = isConfigured
        && serviceEvent === null
        && withRole.sender != null;
      const msg = trackAvatar
        ? resolveSenderAvatar(withRole, prepared.avatarReady)
        : withRole;
      const event = serviceEvent ?? adapter.adaptMessage(msg, prepared.linkPreviews);
      const persisted = store.persistEvent(event);
      if (!isConfigured) return;
      if (trackAvatar && withRole.sender) {
        const key = userAvatarKey(withRole.chatId, withRole.sender.id);
        if (withRole.sender.avatarPhotoId === undefined)
          lastReadyUserAvatar.delete(key);
        else if (prepared.avatarReady === true)
          setLru(lastReadyUserAvatar, key, withRole.sender.avatarPhotoId, MAX_READY_USER_AVATARS);
      }
      if (serviceEvent === null && msg.sender?.id === botUserId)
        onBotSenderObserved?.(msg.chatId, msg.sender);
      if (persisted.deduplicatedEcho) return;
      if (prepared.pendingWebPageId)
        webPageTracker.registerLateWebPageIfNeeded(msg.chatId, msg.messageId, prepared.pendingWebPageId, activeHandlers);
      activeHandlers.onEvent(msg.chatId, persisted.id, event);
      return;
    }

    const edit = applyMemberRole(prepared.edit);
    const event = adapter.adaptEdit(edit, prepared.linkPreviews);
    const latest = store.loadLatestEventContent(edit.chatId, String(edit.messageId));
    // Telegram fires edit updates for reactions and link previews with unchanged content and attachments.
    if (
      latest
      && JSON.stringify(latest.content) === JSON.stringify(event.payload.content)
      && JSON.stringify(latest.attachments) === JSON.stringify(event.payload.attachments)
    ) {
      return;
    }

    const persisted = store.persistEvent(event);
    if (!configuredChatIds.has(edit.chatId)) return;
    if (prepared.pendingWebPageId)
      webPageTracker.registerLateWebPageIfNeeded(edit.chatId, edit.messageId, prepared.pendingWebPageId, activeHandlers);
    activeHandlers.onEvent(edit.chatId, persisted.id, event);
  };

  const persistDelete = (del: IngressTelegramMessageDelete): { id: number; event: ChatEvent } => {
    const event = adapter.adaptDelete(del);
    const persisted = store.persistEvent(event);
    return { id: persisted.id, event };
  };

  const enqueueChat = (chatId: string, item: InboundItem, activeHandlers: ChatPlatformHandlers): void => {
    if (stopSignal.aborted) return;
    const commitQueue = getCommitQueue(chatId);

    if (item.kind === 'delete') {
      void commitQueue.add(() => {
        const remainingIds = consumeUnrecordedDeletes(item.del.chatId, item.del.messageIds);
        if (remainingIds.length === 0) return;
        const persisted = persistDelete(
          remainingIds.length === item.del.messageIds.length
            ? item.del
            : { ...item.del, messageIds: remainingIds },
        );
        if (!configuredChatIds.has(item.del.chatId)) return;
        activeHandlers.onEvent(item.del.chatId, persisted.id, persisted.event);
      }).catch(error => {
        if (!stopSignal.aborted)
          log.withError(error).withFields({ chatId }).error('Inbound delete commit failed');
      });
      return;
    }

    if (item.kind === 'pinned_update') {
      void commitQueue.add(async () => {
        await profileSync.commitPinnedUpdate(item.update, activeHandlers);
      }).catch(error => {
        if (!stopSignal.aborted)
          log.withError(error).withFields({ chatId }).error('Inbound pinned update failed');
      });
      return;
    }

    // Start enrichment immediately in the bounded parallel pool while preserving
    // strict per-chat commit order via `commitQueue`.
    const preparedPromise = prepareLimit(async () => {
      try {
        return await prepareInboundItem(item);
      } catch (error) {
        if (stopSignal.aborted) return undefined;
        throw error;
      }
    });
    void preparedPromise.catch(() => undefined);

    void commitQueue.add(async () => {
      const prepared = await preparedPromise;
      if (!prepared || stopSignal.aborted) return;
      await commitPrepared(prepared, activeHandlers);
    }).catch(error => {
      if (!stopSignal.aborted)
        log.withError(error).withFields({ chatId }).error('Inbound processing failed with non-retriable error');
    });
  };

  const recoverMissedMessages = async (observedAtMs: number): Promise<InboundItem[]> => {
    const items: InboundItem[] = [];
    for (const [chatId, topId] of userbot.dialogTopMessageIds()) {
      if (!knownChats.has(chatId)) continue;
      const archivedTop = store.loadTopMessageId(chatId);
      if (archivedTop == null || topId <= archivedTop) continue;

      recoveredTopByChat.set(chatId, topId);
      log.withFields({ chatId, archivedTop, topId }).log('Recovering missed messages');
      const missed = await retryTransient(
        () => userbot.fetchMessageRange(chatId, archivedTop, topId),
        {
          maxRetries: 2,
          baseDelayMs: 500,
          maxDelayMs: 3_000,
          signal: stopSignal,
          shouldRetry: isTransientTelegramError,
          getRetryAfterMs: getTelegramRetryAfterMs,
          onRetry: ({ error, attempt, maxRetries, delayMs }) => {
            log.withError(error).withFields({ chatId, attempt, maxRetries, delayMs })
              .warn('Transient missed-message recovery error; retrying');
          },
        },
      );
      for (const msg of missed) {
        recoveredMessageKeys.add(recoveredMessageKey(chatId, msg.messageId));
        items.push({
          kind: 'message',
          chatId,
          message: captureIngressMetadata(msg, observedAtMs),
          fromRecovery: true,
        });
      }
    }
    return items;
  };

  return {
    enqueueChat,
    persistDelete,
    markSelfDeleted,
    recoverMissedMessages,
  };
};
