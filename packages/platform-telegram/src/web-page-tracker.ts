import { mergeLinkPreviews } from '@cahciua/contracts';
import type {
  ChatPlatformHandlers,
  InboundEnrichmentPipeline,
  NativeWebPageData,
  NativeWebPageHint,
  PlatformStore,
} from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';
import type { LimitFunction } from 'p-limit';
import type PQueue from 'p-queue';

import type { TelegramMessageAdapter } from './adaptation';
import { captureIngressMetadata } from './ingress-meta';
import type { TelegramWebPage, TelegramWebPageReady } from './message';
import type { UserbotClient } from './userbot';

type ResolvedTelegramWebPage = Exclude<TelegramWebPage, { kind: 'pending' }>;

const WEB_PAGE_TRACKER_TTL_MS = 60_000;

export interface WebPageTrackerDeps {
  readonly userbot: UserbotClient;
  readonly store: PlatformStore;
  readonly enricher?: InboundEnrichmentPipeline;
  readonly adapter: TelegramMessageAdapter;
  readonly prepareLimit: LimitFunction;
  readonly getCommitQueue: (chatId: string) => PQueue;
  readonly stopSignal: AbortSignal;
  readonly logger: Logger;
}

export interface PendingWebPageTracker {
  readonly webPageId: string;
  readonly wasConsumed: () => boolean;
}

export interface WebPageTracker {
  readonly handleWebPageUpdate: (webPage: TelegramWebPage, activeHandlers: ChatPlatformHandlers) => void;
  readonly createNativeWebPageHint: (
    webPage: TelegramWebPage | undefined,
    chatId: string,
    messageId: number,
  ) => { hint?: NativeWebPageHint; pendingTracker?: PendingWebPageTracker };
  readonly registerLateWebPageIfNeeded: (
    chatId: string,
    messageId: number,
    webPageId: string,
    activeHandlers: ChatPlatformHandlers,
  ) => void;
  readonly clear: () => void;
}

/**
 * Coordinates pending and late-arriving Telegram `UpdateWebPage` /
 * `UpdateChannelWebPage` resolutions with in-flight message enrichment and
 * post-commit `message_enrich` events.
 */
export const createWebPageTracker = (deps: WebPageTrackerDeps): WebPageTracker => {
  const { userbot, store, enricher, adapter, prepareLimit, getCommitQueue, stopSignal, logger: log } = deps;

  const recentWebPages = new Map<string, { webPage: ResolvedTelegramWebPage; expiresAt: number }>();
  const webPageWaiters = new Map<string, Set<(webPage: ResolvedTelegramWebPage) => void>>();
  const lateWebPageTargets = new Map<string, Map<string, { chatId: string; messageId: number; expiresAt: number }>>();

  const pruneMaps = (now: number): void => {
    for (const [id, entry] of recentWebPages) {
      if (entry.expiresAt <= now) recentWebPages.delete(id);
    }
    for (const [id, targets] of lateWebPageTargets) {
      for (const [key, entry] of targets) {
        if (entry.expiresAt <= now) targets.delete(key);
      }
      if (targets.size === 0) lateWebPageTargets.delete(id);
    }
  };

  const toNativeWebPageData = (
    page: TelegramWebPageReady,
    chatId: string,
    messageId: number,
  ): NativeWebPageData => ({
    url: page.url,
    ...(page.displayUrl ? { displayUrl: page.displayUrl } : {}),
    ...(page.siteName ? { siteName: page.siteName } : {}),
    ...(page.title ? { title: page.title } : {}),
    ...(page.description ? { description: page.description } : {}),
    ...(page.author ? { author: page.author } : {}),
    ...(page.hasPhoto
      ? { downloadPhoto: () => userbot.downloadWebPagePhoto(chatId, messageId, page.id) }
      : {}),
  });

  const dispatchLateWebPageEnrich = (
    chatId: string,
    messageId: number,
    page: TelegramWebPageReady,
    activeHandlers: ChatPlatformHandlers,
  ): void => {
    if (!enricher) return;

    const messageIdStr = String(messageId);
    const nativePage = toNativeWebPageData(page, chatId, messageId);
    const enrichPromise = prepareLimit(async () => {
      if (stopSignal.aborted) return null;
      try {
        return await enricher.enrichLateWebPage({
          chatId,
          page: nativePage,
          signal: stopSignal,
        });
      } catch (error) {
        if (!stopSignal.aborted)
          log.withError(error).withFields({ chatId, messageId: messageIdStr }).warn('Late web page enrichment failed');
        return null;
      }
    });
    void enrichPromise.catch(() => null);

    const queue = getCommitQueue(chatId);
    void queue.add(async () => {
      const preview = await enrichPromise;
      if (!preview || stopSignal.aborted) return;

      const existing = store.loadMessageLinkPreviews(chatId, messageIdStr);
      const merged = mergeLinkPreviews(existing, [preview]);
      if (!merged.changed) return;

      const event = adapter.adaptMessageEnrich(captureIngressMetadata({
        chatId,
        messageId: messageIdStr,
        linkPreviews: [preview],
      }));
      const persisted = store.persistEvent(event);
      activeHandlers.onEvent(chatId, persisted.id, event);
    }).catch(error => {
      if (!stopSignal.aborted)
        log.withError(error).withFields({ chatId, messageId: messageIdStr }).error('Failed to commit late web page enrichment');
    });
  };

  const handleWebPageUpdate = (webPage: TelegramWebPage, activeHandlers: ChatPlatformHandlers): void => {
    if (stopSignal.aborted) return;
    const now = Date.now();
    pruneMaps(now);

    if (webPage.kind === 'pending') return;

    recentWebPages.set(webPage.id, { webPage, expiresAt: now + WEB_PAGE_TRACKER_TTL_MS });

    const waiters = webPageWaiters.get(webPage.id);
    if (waiters) {
      webPageWaiters.delete(webPage.id);
      for (const resolve of waiters) resolve(webPage);
    }

    const lateTargets = lateWebPageTargets.get(webPage.id);
    if (lateTargets) {
      lateWebPageTargets.delete(webPage.id);
      if (webPage.kind === 'ready') {
        for (const lateTarget of lateTargets.values())
          dispatchLateWebPageEnrich(lateTarget.chatId, lateTarget.messageId, webPage, activeHandlers);
      }
    }
  };

  const createNativeWebPageHint = (
    webPage: TelegramWebPage | undefined,
    chatId: string,
    messageId: number,
  ): { hint?: NativeWebPageHint; pendingTracker?: PendingWebPageTracker } => {
    if (!webPage) return {};

    // UpdateChannelWebPage/UpdateWebPage can arrive before prepare runs (e.g. while held at startup or waiting on prepareLimit).
    const recent = webPage.kind === 'pending' ? recentWebPages.get(webPage.id) : undefined;
    const effective = recent && recent.expiresAt > Date.now() ? recent.webPage : webPage;
    if (effective.kind === 'ready')
      return { hint: { kind: 'ready', page: toNativeWebPageData(effective, chatId, messageId) } };
    if (effective.kind === 'empty') return {};

    let consumed = false;
    const waitForUpdate = (signal: AbortSignal): Promise<NativeWebPageData | null> => {
      const hit = recentWebPages.get(effective.id);
      if (hit && hit.expiresAt > Date.now()) {
        consumed = true;
        return Promise.resolve(
          hit.webPage.kind === 'ready' ? toNativeWebPageData(hit.webPage, chatId, messageId) : null,
        );
      }
      const effectiveSignal = AbortSignal.any([signal, stopSignal]);
      if (effectiveSignal.aborted) return Promise.resolve(null);

      return new Promise<NativeWebPageData | null>(resolve => {
        const settle = (updated: ResolvedTelegramWebPage): void => {
          effectiveSignal.removeEventListener('abort', onAbort);
          consumed = true;
          resolve(updated.kind === 'ready' ? toNativeWebPageData(updated, chatId, messageId) : null);
        };
        const onAbort = (): void => {
          const set = webPageWaiters.get(effective.id);
          set?.delete(settle);
          if (set?.size === 0) webPageWaiters.delete(effective.id);
          resolve(null);
        };
        effectiveSignal.addEventListener('abort', onAbort, { once: true });
        let set = webPageWaiters.get(effective.id);
        if (!set) {
          set = new Set();
          webPageWaiters.set(effective.id, set);
        }
        set.add(settle);
      });
    };

    return {
      hint: {
        kind: 'pending',
        ...(effective.url ? { url: effective.url } : {}),
        waitForUpdate,
      },
      pendingTracker: {
        webPageId: effective.id,
        wasConsumed: () => consumed,
      },
    };
  };

  const registerLateWebPageIfNeeded = (
    chatId: string,
    messageId: number,
    webPageId: string,
    activeHandlers: ChatPlatformHandlers,
  ): void => {
    const now = Date.now();
    pruneMaps(now);
    const recent = recentWebPages.get(webPageId);
    if (recent) {
      if (recent.webPage.kind === 'ready')
        dispatchLateWebPageEnrich(chatId, messageId, recent.webPage, activeHandlers);
      return;
    }
    let targets = lateWebPageTargets.get(webPageId);
    if (!targets) {
      targets = new Map();
      lateWebPageTargets.set(webPageId, targets);
    }
    targets.set(`${chatId}:${messageId}`, { chatId, messageId, expiresAt: now + WEB_PAGE_TRACKER_TTL_MS });
  };

  const clear = (): void => {
    webPageWaiters.clear();
    lateWebPageTargets.clear();
    recentWebPages.clear();
  };

  return {
    handleWebPageUpdate,
    createNativeWebPageHint,
    registerLateWebPageIfNeeded,
    clear,
  };
};
