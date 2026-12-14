import type {
  InboundAvatarHint,
  MediaDescriber,
  ProfileAvatar,
} from '@cahciua/contracts';
import type { Logger } from '@guiiai/logg';
import pLimit from 'p-limit';

import type { BestEffortEnrichStage } from './enrichment-pipeline';

const DEFAULT_AVATAR_TIMEOUT_MS = 3_000;
const DEFAULT_AVATAR_CONCURRENCY = 3;

interface AvatarEnricherDeps {
  loadAvatar: (photoId: string) => ProfileAvatar | null;
  persistAvatar: (record: ProfileAvatar) => void;
  media: Pick<MediaDescriber, 'enrichImageBuffer' | 'ensureImageDescription'>;
  logger: Logger;
  timeoutMs?: number;
}

export interface AvatarEnricher {
  readonly stage: BestEffortEnrichStage;
  readonly enrichAvatar: (params: {
    chatId: string;
    avatar: InboundAvatarHint;
    signal?: AbortSignal;
  }) => Promise<boolean>;
}

const avatarCaption = (kind: 'user' | 'chat'): string =>
  kind === 'chat' ? 'Chat profile avatar' : 'User profile avatar';

const combineSignal = (timeoutMs: number, parent?: AbortSignal): AbortSignal => {
  const timeout = AbortSignal.timeout(timeoutMs);
  return parent ? AbortSignal.any([parent, timeout]) : timeout;
};

const raceWithSignal = async <T>(promise: Promise<T>, signal: AbortSignal): Promise<T> => {
  if (signal.aborted) throw signal.reason;
  let onAbort!: () => void;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
};

export const createAvatarEnricher = (
  deps: AvatarEnricherDeps,
): AvatarEnricher => {
  const log = deps.logger.withContext('inbound-enrich');
  const timeoutMs = deps.timeoutMs ?? DEFAULT_AVATAR_TIMEOUT_MS;
  const limit = pLimit(DEFAULT_AVATAR_CONCURRENCY);
  const inflight = new Map<string, { chatId: string; promise: Promise<ProfileAvatar | null> }>();

  const ensureDescription = async (
    chatId: string,
    thumbnailWebp: string,
    caption: string,
    signal: AbortSignal,
  ): Promise<void> => {
    if (signal.aborted) throw signal.reason;
    await raceWithSignal(
      deps.media.ensureImageDescription({
        chatId,
        thumbnailWebp,
        caption,
        signal,
      }),
      signal,
    );
  };

  const enrichCore = async (
    chatId: string,
    avatarHint: InboundAvatarHint,
    signal: AbortSignal,
  ): Promise<boolean> => {
    const { photoId } = avatarHint;
    const caption = avatarCaption(avatarHint.kind);

    if (signal.aborted) throw signal.reason;

    const cached = deps.loadAvatar(photoId);
    if (cached) {
      await ensureDescription(chatId, cached.thumbnailWebp, caption, signal);
      return true;
    }

    let entry = inflight.get(photoId);
    if (!entry) {
      const originChatId = chatId;
      const promise = limit(async (): Promise<ProfileAvatar | null> => {
        const downloadSignal = AbortSignal.timeout(timeoutMs);
        const buffer = await raceWithSignal(avatarHint.download(downloadSignal), downloadSignal);
        if (!buffer) return null;
        const enriched = await deps.media.enrichImageBuffer({
          chatId: originChatId,
          buffer,
          caption,
          signal: downloadSignal,
        });
        const record: ProfileAvatar = {
          photoId,
          thumbnailWebp: enriched.thumbnailWebp,
          width: enriched.width,
          height: enriched.height,
        };
        deps.persistAvatar(record);
        return record;
      });
      // Silence rejection if the shared task settles after all callers detached on abort/timeout.
      void promise.catch(() => undefined);
      entry = { chatId: originChatId, promise };
      inflight.set(photoId, entry);
      const cleanup = (): void => { inflight.delete(photoId); };
      void promise.then(cleanup, cleanup);
    }

    const avatar = await raceWithSignal(entry.promise, signal);
    if (!avatar) return false;

    if (entry.chatId !== chatId)
      await ensureDescription(chatId, avatar.thumbnailWebp, caption, signal);
    return true;
  };

  const stage: BestEffortEnrichStage = {
    name: 'avatar',
    enrich: async (target, signal) => {
      if (!target.avatar) return;
      // Any early exit, timeout, or failure must leave `avatarReady === false` so
      // callers withhold unready `avatarPhotoId`s, preserving KV-cache prefix immutability.
      target.avatarReady = false;
      const effectiveSignal = combineSignal(timeoutMs, signal);
      target.avatarReady = await enrichCore(target.chatId, target.avatar, effectiveSignal);
    },
  };

  const enrichAvatar: AvatarEnricher['enrichAvatar'] = async ({ chatId, avatar, signal }) => {
    const effectiveSignal = combineSignal(timeoutMs, signal);
    try {
      return await enrichCore(chatId, avatar, effectiveSignal);
    } catch (error) {
      if (!signal?.aborted) {
        log.withError(error).withFields({
          stage: 'avatar',
          chatId,
          photoId: avatar.photoId,
          kind: avatar.kind,
        }).warn('Best-effort avatar enrichment failed; continuing without it');
      }
      return false;
    }
  };

  return { stage, enrichAvatar };
};
