import { raceWithAbort, retryTransient } from '@cahciua/contracts';
import type {
  InboundAvatarHint,
  ProfileAvatar,
} from '@cahciua/contracts';
import { generateThumbnail } from '@cahciua/media';
import type { Logger } from '@guiiai/logg';
import pLimit from 'p-limit';

import type { BestEffortEnrichStage } from './enrichment-pipeline';

const DEFAULT_AVATAR_TIMEOUT_MS = 5_000;
const DEFAULT_AVATAR_CONCURRENCY = 3;
const DEFAULT_AVATAR_MAX_RETRIES = 2;
const DEFAULT_AVATAR_RETRY_BASE_DELAY_MS = 500;
const DEFAULT_AVATAR_RETRY_MAX_DELAY_MS = 3_000;

interface AvatarEnricherDeps {
  loadAvatar: (photoId: string) => ProfileAvatar | null;
  persistAvatar: (record: ProfileAvatar) => void;
  logger: Logger;
  timeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
}

export interface AvatarEnricher {
  readonly stage: BestEffortEnrichStage;
  readonly enrichAvatar: (params: {
    chatId: string;
    avatar: InboundAvatarHint;
    signal?: AbortSignal;
  }) => Promise<boolean>;
  readonly stop: () => Promise<void>;
}

export const createAvatarEnricher = (
  deps: AvatarEnricherDeps,
): AvatarEnricher => {
  const log = deps.logger.withContext('inbound-enrich');
  const timeoutMs = deps.timeoutMs ?? DEFAULT_AVATAR_TIMEOUT_MS;
  const maxRetries = deps.maxRetries ?? DEFAULT_AVATAR_MAX_RETRIES;
  const retryBaseDelayMs = deps.retryBaseDelayMs ?? Math.min(DEFAULT_AVATAR_RETRY_BASE_DELAY_MS, timeoutMs);
  const limit = pLimit(DEFAULT_AVATAR_CONCURRENCY);
  const inflight = new Map<string, Promise<ProfileAvatar | null>>();
  const stopController = new AbortController();

  const enrichCore = async (
    avatarHint: InboundAvatarHint,
    signal?: AbortSignal,
  ): Promise<boolean> => {
    const { photoId } = avatarHint;

    stopController.signal.throwIfAborted();
    signal?.throwIfAborted();

    if (deps.loadAvatar(photoId))
      return true;

    let promise = inflight.get(photoId);
    if (!promise) {
      promise = limit(() =>
        retryTransient(async () => {
          const downloadSignal = AbortSignal.any([stopController.signal, AbortSignal.timeout(timeoutMs)]);
          const buffer = await raceWithAbort(avatarHint.download(downloadSignal), downloadSignal);
          if (!buffer) return null;
          downloadSignal.throwIfAborted();
          const { thumbnailWebp, width, height } = await generateThumbnail(buffer);
          downloadSignal.throwIfAborted();
          const record: ProfileAvatar = {
            photoId,
            thumbnailWebp,
            width,
            height,
          };
          deps.persistAvatar(record);
          return record;
        }, {
          maxRetries,
          baseDelayMs: retryBaseDelayMs,
          maxDelayMs: DEFAULT_AVATAR_RETRY_MAX_DELAY_MS,
          signal: stopController.signal,
          onRetry: ({ error, attempt, maxRetries: totalRetries, delayMs }) => {
            log.withError(error).withFields({
              stage: 'avatar',
              photoId,
              kind: avatarHint.kind,
              attempt,
              maxRetries: totalRetries,
              delayMs,
            }).warn('Transient avatar enrichment error; retrying');
          },
        }));
      // Silence rejection if the shared task settles after all callers detached on abort/timeout.
      void promise.catch(() => undefined);
      inflight.set(photoId, promise);
      const cleanup = (): void => { inflight.delete(photoId); };
      void promise.then(cleanup, cleanup);
    }

    const waitSignal = signal
      ? AbortSignal.any([stopController.signal, signal])
      : stopController.signal;
    const avatar = await raceWithAbort(promise, waitSignal);
    return avatar !== null;
  };

  const stage: BestEffortEnrichStage = {
    name: 'avatar',
    enrich: async (target, signal) => {
      if (!target.avatar) return;
      // Any early exit, timeout, or failure must leave `avatarReady === false` so
      // callers withhold unready `avatarPhotoId`s, preserving KV-cache prefix immutability.
      target.avatarReady = false;
      target.avatarReady = await enrichCore(target.avatar, signal);
    },
  };

  const enrichAvatar: AvatarEnricher['enrichAvatar'] = async ({ chatId, avatar, signal }) => {
    try {
      return await enrichCore(avatar, signal);
    } catch (error) {
      if (!signal?.aborted && !stopController.signal.aborted) {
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

  const stop = async (): Promise<void> => {
    if (!stopController.signal.aborted) stopController.abort();
    await Promise.allSettled([...inflight.values()]);
  };

  return { stage, enrichAvatar, stop };
};
