import { raceWithAbort, retryTransient } from '@cahciua/contracts';
import type {
  ChatEvent,
  ChatPlatform,
  ChatProfilePayload,
  RemoteStickerPack,
  StickerPackControl,
  StickerPackUpdatedPayload,
  WindowStickerPacksSnapshot,
} from '@cahciua/contracts';
import { toStickerPackSummaryEntry } from '@cahciua/db';
import type { StickerPackStore, StoredStickerPack } from '@cahciua/db';
import { callLlm } from '@cahciua/llm';
import type { LlmEndpoint } from '@cahciua/llm';
import { renderStickerPackSheets, summarizeStickerPack } from '@cahciua/media';
import type { Logger } from '@guiiai/logg';
import pLimit from 'p-limit';

import type { StickerPackServiceConfig } from './config/config';

const SYNC_CONCURRENCY = 3;

export interface StickerPackServiceDeps {
  readonly store: StickerPackStore;
  readonly platform: ChatPlatform;
  readonly config: StickerPackServiceConfig;
  readonly chatIds: readonly string[];
  readonly loadLatestGroupPackId: (chatId: string) => string | undefined;
  readonly persistChatEvent: (chatId: string, event: Omit<ChatEvent, 'chatId'>) => void;
  readonly logger: Logger;
}

export interface StickerPackService {
  readonly control: StickerPackControl;
  readonly buildWindowSnapshot: (chatId: string) => WindowStickerPacksSnapshot;
  readonly onChatProfile: (chatId: string, payload: ChatProfilePayload) => void;
  readonly syncTracked: () => Promise<void>;
  readonly startPolling: () => void;
  readonly stop: () => Promise<void>;
}

const describeStickerPackChanges = (
  prev: StoredStickerPack,
  next: RemoteStickerPack,
): string => {
  const parts: string[] = [];

  if (prev.title !== next.title)
    parts.push(`renamed from "${prev.title}" to "${next.title}"`);

  const nextThumb = next.thumbVersion ?? null;
  if (prev.thumbVersion !== nextThumb)
    parts.push('icon updated');

  const prevByDoc = new Map(prev.stickers.map(s => [s.documentId, s]));
  const nextByDoc = new Map(next.stickers.map(s => [s.documentId, s]));

  let added = 0;
  let removed = 0;
  let emojiEdited = 0;
  for (const [docId, s] of nextByDoc) {
    const old = prevByDoc.get(docId);
    if (!old) added++;
    else if ((old.emoji ?? '') !== (s.emoji ?? '')) emojiEdited++;
  }
  for (const docId of prevByDoc.keys()) {
    if (!nextByDoc.has(docId)) removed++;
  }

  if (added > 0) parts.push(`added ${added} ${added === 1 ? 'sticker' : 'stickers'}`);
  if (removed > 0) parts.push(`removed ${removed} ${removed === 1 ? 'sticker' : 'stickers'}`);
  if (emojiEdited > 0) parts.push(`updated ${emojiEdited} sticker ${emojiEdited === 1 ? 'emoji' : 'emojis'}`);

  const prevCommonOrder = prev.stickers.filter(s => nextByDoc.has(s.documentId)).map(s => s.documentId);
  const nextCommonOrder = next.stickers.filter(s => prevByDoc.has(s.documentId)).map(s => s.documentId);
  const reordered = prevCommonOrder.length === nextCommonOrder.length
    && prevCommonOrder.some((id, i) => id !== nextCommonOrder[i]);
  if (reordered) parts.push('reordered stickers');

  return parts.length > 0 ? parts.join(', ') : 'updated';
};

export const describeStickerPackChangesForTesting = describeStickerPackChanges;

const toStickerPackRecordList = (pack: RemoteStickerPack) =>
  pack.stickers.map(({ download: _download, ...sticker }) => sticker);

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type StickerPackUpdatedBase = DistributiveOmit<StickerPackUpdatedPayload, 'type' | 'group'>;

export const createStickerPackService = (deps: StickerPackServiceDeps): StickerPackService => {
  const { store, platform, config } = deps;
  const log = deps.logger.withContext('sticker-packs');

  // Seed eagerly before `platform.start()` so post-persist `onChatProfile` callbacks
  // always compare against the pre-event group pack.
  const groupPackByChat = new Map<string, string | undefined>();
  for (const chatId of deps.chatIds)
    groupPackByChat.set(chatId, deps.loadLatestGroupPackId(chatId));

  const inflightSyncs = new Map<string, { promise: Promise<StoredStickerPack | null>; broadcastChanges: boolean }>();
  const pollController = new AbortController();
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let live = false;
  let stopped = false;

  const chatsUsingGroupPack = (packId: string): Set<string> => {
    const set = new Set<string>();
    for (const chatId of deps.chatIds) {
      if (groupPackByChat.get(chatId) === packId) set.add(chatId);
    }
    return set;
  };

  const emitPackUpdated = (
    chatIds: Iterable<string>,
    groupChats: ReadonlySet<string>,
    payloadBase: StickerPackUpdatedBase,
  ): void => {
    const now = Date.now();
    const timestampSec = Math.floor(now / 1000);
    const utcOffsetMin = -new Date(now).getTimezoneOffset();
    for (const chatId of chatIds) {
      deps.persistChatEvent(chatId, {
        receivedAtMs: now,
        timestampSec,
        utcOffsetMin,
        payload: {
          type: 'sticker_pack_updated',
          ...payloadBase,
          ...(groupChats.has(chatId) ? { group: true as const } : {}),
        },
      });
    }
  };

  const requireFetchStickerPack = () => {
    if (!platform.fetchStickerPack)
      throw new Error(`Platform "${platform.channelName}" does not support fetching sticker packs.`);
    return platform.fetchStickerPack;
  };

  const requireSummaryModel = (): LlmEndpoint => {
    if (!config.summaryModel)
      throw new Error('Sticker pack summarization requires `stickerPacks.summaryModel` (or a chat `imageToText.model`) to be configured.');
    return config.summaryModel;
  };

  const syncPackInternal = async (
    packId: string,
    options: {
      readonly shouldBroadcast: () => boolean;
      readonly signal: AbortSignal;
    },
  ): Promise<StoredStickerPack | null> => {
    const fetchPack = requireFetchStickerPack();
    const existing = store.load(packId);
    const fetched = await retryTransient(
      () => fetchPack(packId, existing?.remoteHash),
      {
        maxRetries: 2,
        baseDelayMs: 500,
        maxDelayMs: 3_000,
        signal: options.signal,
        onRetry: ({ error, attempt, maxRetries, delayMs }) => {
          log.withError(error).withFields({ packId, attempt, maxRetries, delayMs })
            .warn('Transient sticker pack fetch error; retrying');
        },
      },
    );
    options.signal.throwIfAborted();

    if (fetched.status === 'not_modified') {
      if (!existing)
        throw new Error(`Platform returned not_modified for unstored sticker pack "${packId}"`);
      store.touchSyncedAt(packId);
      return existing;
    }

    if (fetched.status === 'not_found') {
      if (existing) {
        const groupChats = chatsUsingGroupPack(existing.packId);
        const targetChats = existing.favorite ? new Set(deps.chatIds) : groupChats;
        for (const chatId of groupChats)
          groupPackByChat.set(chatId, undefined);
        store.deletePack(existing.packId);
        if (options.shouldBroadcast() && targetChats.size > 0) {
          emitPackUpdated(targetChats, groupChats, {
            packId: existing.packId,
            title: existing.title,
            changes: 'pack deleted or no longer available',
            deleted: true,
          });
        }
        log.withFields({ packId: existing.packId }).warn('Tracked sticker pack no longer exists on Telegram');
      }
      return null;
    }

    const { pack } = fetched;
    const summaryModel = requireSummaryModel();
    const sheets = await renderStickerPackSheets({
      pack,
      maxAnimationFrames: config.maxAnimationFrames,
      signal: options.signal,
      logger: deps.logger,
    });
    options.signal.throwIfAborted();

    const stickers = toStickerPackRecordList(pack);
    const animatedCount = stickers.filter(s => s.format !== 'static').length;
    const summary = await summarizeStickerPack({
      caller: {
        model: summaryModel.model,
        call: async ({ system, prompt, signal, label }) => {
          const result = await callLlm({
            endpoint: summaryModel,
            system,
            prompt,
            signal,
            logger: deps.logger,
            label,
          });
          return result.text;
        },
      },
      packId: pack.packId,
      title: pack.title,
      stickerCount: stickers.length,
      animatedCount,
      sheets,
      signal: options.signal,
      logger: deps.logger,
    });
    options.signal.throwIfAborted();

    const prevForDiff = store.load(pack.packId);
    const saved = store.saveSynced({
      packId: pack.packId,
      title: pack.title,
      remoteHash: pack.hash,
      thumbVersion: pack.thumbVersion ?? null,
      stickers,
      animatedCount,
      summary,
      sheets,
    });

    log.withFields({
      packId: saved.packId,
      title: saved.title,
      stickers: saved.stickers.length,
      animated: saved.animatedCount,
      pages: saved.pageCount,
      updated: Boolean(prevForDiff),
    }).log('Sticker pack synced');

    if (prevForDiff && options.shouldBroadcast()) {
      const changes = describeStickerPackChanges(prevForDiff, pack);
      const groupChats = chatsUsingGroupPack(saved.packId);
      const targetChats = saved.favorite ? new Set(deps.chatIds) : groupChats;
      if (targetChats.size > 0) {
        emitPackUpdated(targetChats, groupChats, {
          packId: saved.packId,
          title: saved.title,
          stickerCount: saved.stickers.length,
          animatedCount: saved.animatedCount,
          pageCount: saved.pageCount,
          summary: saved.summary,
          changes,
        });
      }
    }

    return saved;
  };

  const runSingleFlightSync = async (
    packId: string,
    options: {
      readonly broadcastChanges: boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<StoredStickerPack | null> => {
    options.signal?.throwIfAborted();
    let flight = inflightSyncs.get(packId);
    if (flight) {
      if (options.broadcastChanges) flight.broadcastChanges = true;
    } else {
      const entry = {
        broadcastChanges: options.broadcastChanges,
        promise: Promise.resolve<StoredStickerPack | null>(null),
      };
      entry.promise = syncPackInternal(packId, {
        shouldBroadcast: () => entry.broadcastChanges,
        signal: pollController.signal,
      }).finally(() => {
        if (inflightSyncs.get(packId) === entry) inflightSyncs.delete(packId);
      });
      // Prevent unhandled rejection when callers detach on their own AbortSignal.
      void entry.promise.catch(() => undefined);
      inflightSyncs.set(packId, entry);
      flight = entry;
    }
    return await raceWithAbort(flight.promise, options.signal);
  };

  const syncTracked = async (): Promise<void> => {
    const { signal } = pollController;
    if (stopped || !platform.fetchStickerPack || !config.summaryModel) return;

    const packIds = new Set<string>(store.listFavoritePackIds());
    for (const chatId of deps.chatIds) {
      const groupPackId = groupPackByChat.get(chatId);
      if (groupPackId) packIds.add(groupPackId);
    }
    if (packIds.size === 0) return;

    const limit = pLimit(SYNC_CONCURRENCY);
    await Promise.all([...packIds].map(packId => limit(async () => {
      if (stopped || signal.aborted) return;
      try {
        await runSingleFlightSync(packId, { broadcastChanges: true, signal });
      } catch (error) {
        if (!stopped && !signal.aborted)
          log.withError(error).withFields({ packId }).warn('Tracked sticker pack sync failed');
      }
    })));
  };

  const buildWindowSnapshot = (chatId: string): WindowStickerPacksSnapshot => {
    const groupPackId = groupPackByChat.get(chatId);
    const storedGroup = groupPackId ? store.load(groupPackId) : null;
    const groupPack = storedGroup ? toStickerPackSummaryEntry(storedGroup) : undefined;
    const favorites = store.listFavoritesPage({
      offset: 0,
      limit: config.windowLimit,
      ...(groupPack ? { excludePackId: groupPack.packId } : {}),
    });
    return {
      ...(groupPack ? { groupPack } : {}),
      favorites,
    };
  };

  const onChatProfile = (chatId: string, payload: ChatProfilePayload): void => {
    const prevPackId = groupPackByChat.get(chatId);
    const nextPackId = payload.profile.groupStickerPackId;
    groupPackByChat.set(chatId, nextPackId);

    const shouldBroadcast = live || payload.origin === 'live';
    if (!nextPackId || nextPackId === prevPackId || !shouldBroadcast) return;
    if (stopped || !platform.fetchStickerPack || !config.summaryModel) return;

    void runSingleFlightSync(nextPackId, {
      broadcastChanges: false,
      signal: pollController.signal,
    }).then(
      pack => {
        if (!pack || stopped) return;
        emitPackUpdated([chatId], new Set([chatId]), {
          packId: pack.packId,
          title: pack.title,
          stickerCount: pack.stickers.length,
          animatedCount: pack.animatedCount,
          pageCount: pack.pageCount,
          summary: pack.summary,
          changes: 'set as group sticker pack',
        });
      },
      error => {
        if (!stopped && !pollController.signal.aborted)
          log.withError(error).withFields({ chatId, packId: nextPackId }).warn('Group sticker pack sync failed');
      },
    );
  };

  const ensurePackLoaded = async (packId: string, signal?: AbortSignal): Promise<StoredStickerPack> => {
    const stored = store.load(packId);
    if (stored) return stored;
    const synced = await runSingleFlightSync(packId, { broadcastChanges: false, signal });
    if (!synced)
      throw new Error(`Sticker pack "${packId}" was not found on Telegram.`);
    return synced;
  };

  const control: StickerPackControl = {
    async addFavorite(packId, signal) {
      const prior = store.load(packId);
      const synced = await runSingleFlightSync(packId, {
        broadcastChanges: prior?.favorite === true,
        signal,
      });
      if (!synced)
        throw new Error(`Sticker pack "${packId}" was not found on Telegram.`);
      const { changed, pack } = store.setFavorite(synced.packId, true);
      if (!pack)
        throw new Error(`Sticker pack "${synced.packId}" disappeared while marking favorite`);
      if (changed) {
        emitPackUpdated(deps.chatIds, chatsUsingGroupPack(pack.packId), {
          packId: pack.packId,
          title: pack.title,
          stickerCount: pack.stickers.length,
          animatedCount: pack.animatedCount,
          pageCount: pack.pageCount,
          summary: pack.summary,
          changes: 'added to favorites',
        });
      }
      return {
        ...toStickerPackSummaryEntry(pack),
        alreadyFavorited: !changed,
      };
    },

    removeFavorite(packId) {
      const res = store.setFavorite(packId, false);
      if (res.changed && res.pack) {
        emitPackUpdated(deps.chatIds, chatsUsingGroupPack(res.pack.packId), {
          packId: res.pack.packId,
          title: res.pack.title,
          changes: 'removed from favorites',
          removed: true,
        });
      }
      return { removed: res.changed };
    },

    listFavorites(offset, limit) {
      return store.listFavoritesPage({ offset, limit });
    },

    async viewPack(packId, page, signal) {
      const pack = await ensurePackLoaded(packId, signal);
      if (page < 1 || page > pack.pageCount) {
        throw new Error(
          `Page ${page} is out of range for sticker pack "${pack.packId}" (valid pages: 1..${pack.pageCount}).`,
        );
      }
      const sheet = store.loadSheet(pack.packId, page);
      if (!sheet)
        throw new Error(`Rendered sheet page ${page} for sticker pack "${pack.packId}" is missing.`);

      return {
        ...sheet,
        packId: pack.packId,
        title: pack.title,
        pageCount: pack.pageCount,
      };
    },

    async resolvePackSticker(packId, index, signal) {
      const pack = await ensurePackLoaded(packId, signal);
      const sticker = pack.stickers.find(s => s.index === index);
      if (!sticker) {
        throw new Error(
          `Sticker #${index} is out of range for pack "${pack.packId}" (valid range: 1..${pack.stickers.length}).`,
        );
      }
      return {
        packId: pack.packId,
        title: pack.title,
        sticker,
      };
    },

    recordPackUsed(packId) {
      store.markUsed(packId);
    },
  };

  return {
    control,
    buildWindowSnapshot,
    onChatProfile,
    syncTracked,
    startPolling() {
      if (stopped || pollTimer !== null) return;
      live = true;
      pollTimer = setInterval(() => {
        void syncTracked();
      }, config.syncIntervalMs);
      pollTimer.unref();
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      pollController.abort();
      await Promise.allSettled([...inflightSyncs.values()].map(f => f.promise));
    },
  };
};
