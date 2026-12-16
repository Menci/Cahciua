import type { ChatEvent, ChatPlatform, RemoteStickerPack, RemoteStickerPackFetchResult } from '@cahciua/contracts';
import { createDatabase, createStickerPackStore, runMigrations } from '@cahciua/db';
import type { LlmEndpoint } from '@cahciua/llm';
import { createLogg, LogLevel } from '@guiiai/logg';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mockSummarize = vi.fn<() => Promise<string>>();

vi.mock('@cahciua/media', async () => {
  const actual = await vi.importActual<typeof import('@cahciua/media')>('@cahciua/media');
  return {
    ...actual,
    renderStickerPackSheets: async ({ pack }: { pack: RemoteStickerPack }) => [{
      page: 1,
      width: 1132,
      height: 360,
      stickerNumbers: pack.stickers.map(s => s.index),
      imageWebp: Buffer.from(`sheet:${pack.packId}:${pack.hash}`).toString('base64'),
    }],
    summarizeStickerPack: (...args: unknown[]) => mockSummarize(...(args as [])),
  };
});

import { createStickerPackService, describeStickerPackChangesForTesting } from './sticker-packs';

const logger = createLogg('sticker-packs-test').withLogLevel(LogLevel.Error);

const dummyEndpoint: LlmEndpoint = {
  apiFormat: 'openai-chat',
  model: 'vision-test',
  apiBaseUrl: 'https://example.invalid/v1',
  apiKey: 'k',
};

describe('sticker pack service', () => {
  afterEach(() => {
    mockSummarize.mockReset();
  });

  it('describes rename, icon update, add/remove, emoji edit, and reorder diffs', () => {
    const prev = {
      packId: 'p1',
      title: 'Old Title',
      remoteHash: 1,
      thumbVersion: 1,
      stickers: [
        { index: 1, documentId: 'd1', format: 'static' as const, emoji: '😀' },
        { index: 2, documentId: 'd2', format: 'static' as const, emoji: '😎' },
        { index: 3, documentId: 'd3', format: 'static' as const, emoji: '🔥' },
      ],
      animatedCount: 0,
      pageCount: 1,
      summary: 'old',
      favorite: true,
      favoritedAt: 1,
      lastUsedAt: null,
      syncedAt: 1,
      updatedAt: 1,
    };
    const next: RemoteStickerPack = {
      packId: 'p1',
      title: 'New Title',
      hash: 2,
      thumbVersion: 2,
      stickers: [
        { index: 1, documentId: 'd2', format: 'static', emoji: '😎', download: async () => Buffer.alloc(0) },
        { index: 2, documentId: 'd1', format: 'static', emoji: '😂', download: async () => Buffer.alloc(0) },
        { index: 3, documentId: 'd4', format: 'static', emoji: '🎉', download: async () => Buffer.alloc(0) },
      ],
    };

    const changes = describeStickerPackChangesForTesting(prev, next);
    expect(changes).toContain('renamed from "Old Title" to "New Title"');
    expect(changes).toContain('icon updated');
    expect(changes).toContain('added 1 sticker');
    expect(changes).toContain('removed 1 sticker');
    expect(changes).toContain('updated 1 sticker emoji');
    expect(changes).toContain('reordered stickers');
  });

  it('summarizes on add, pins group pack before favorites, broadcasts updates, and handles deletion', async () => {
    const db = createDatabase(':memory:', logger);
    runMigrations(db, logger);
    const store = createStickerPackStore(db);
    const png1 = Buffer.from('img1');
    const png2 = Buffer.from('img2');

    const remotePacks = new Map<string, RemoteStickerPack | null>([
      ['grp_pack', {
        packId: 'grp_pack',
        title: 'Group Pack',
        hash: 10,
        stickers: [{ index: 1, documentId: 'g1', format: 'static', emoji: '🏠', download: async () => png1 }],
      }],
      ['fav_pack', {
        packId: 'fav_pack',
        title: 'Fav Pack',
        hash: 20,
        stickers: [{ index: 1, documentId: 'f1', format: 'static', emoji: '⭐', download: async () => png2 }],
      }],
    ]);

    const fetchStickerPack = vi.fn(async (packId: string, knownHash?: number): Promise<RemoteStickerPackFetchResult> => {
      const pack = remotePacks.get(packId);
      if (!pack) return { status: 'not_found' };
      if (knownHash !== undefined && knownHash === pack.hash) return { status: 'not_modified' };
      return { status: 'ok', pack };
    });

    const platform = {
      channelName: 'telegram',
      botUserId: 'bot',
      fetchStickerPack,
    } as unknown as ChatPlatform;

    const emitted: Array<{ chatId: string; event: Omit<ChatEvent, 'chatId'> }> = [];
    let summarySeq = 0;
    mockSummarize.mockImplementation(async () => `Summary #${++summarySeq}`);

    const service = createStickerPackService({
      store,
      platform,
      config: {
        summaryModel: dummyEndpoint,
        windowLimit: 8,
        syncIntervalMs: 30 * 60 * 1_000,
        maxAnimationFrames: 5,
      },
      chatIds: ['-1001', '-1002'],
      loadLatestGroupPackId: chatId => (chatId === '-1001' ? 'grp_pack' : undefined),
      persistChatEvent: (chatId, event) => { emitted.push({ chatId, event }); },
      logger,
    });

    await service.syncTracked();

    const added = await service.control.addFavorite('fav_pack');
    expect(added).toMatchObject({ packId: 'fav_pack', summary: 'Summary #2', alreadyFavorited: false });
    expect(emitted).toHaveLength(2);
    expect(emitted.map(e => e.chatId).sort()).toEqual(['-1001', '-1002']);
    for (const entry of emitted) {
      expect(entry.event.payload).toMatchObject({
        type: 'sticker_pack_updated',
        packId: 'fav_pack',
        title: 'Fav Pack',
        stickerCount: 1,
        animatedCount: 0,
        pageCount: 1,
        summary: 'Summary #2',
        changes: 'added to favorites',
      });
    }

    emitted.length = 0;
    const addedAgain = await service.control.addFavorite('fav_pack');
    expect(addedAgain).toMatchObject({ packId: 'fav_pack', alreadyFavorited: true });
    expect(emitted).toHaveLength(0);

    await service.control.addFavorite('grp_pack');
    expect(mockSummarize).toHaveBeenCalledTimes(2);
    expect(emitted).toHaveLength(2);
    expect(emitted.find(e => e.chatId === '-1001')?.event.payload).toMatchObject({
      type: 'sticker_pack_updated',
      packId: 'grp_pack',
      changes: 'added to favorites',
      group: true,
    });
    expect((emitted.find(e => e.chatId === '-1002')?.event.payload as { group?: boolean }).group).toBeUndefined();

    emitted.length = 0;
    expect(service.control.removeFavorite('fav_pack')).toEqual({ removed: true });
    expect(emitted).toHaveLength(2);
    for (const entry of emitted) {
      expect(entry.event.payload).toMatchObject({
        type: 'sticker_pack_updated',
        packId: 'fav_pack',
        title: 'Fav Pack',
        changes: 'removed from favorites',
        removed: true,
      });
    }
    emitted.length = 0;
    expect(service.control.removeFavorite('fav_pack')).toEqual({ removed: false });
    expect(emitted).toHaveLength(0);

    await service.control.addFavorite('fav_pack');
    emitted.length = 0;

    const snapChat1 = service.buildWindowSnapshot('-1001');
    expect(snapChat1.groupPack?.packId).toBe('grp_pack');
    expect(snapChat1.favorites.packs.map(p => p.packId)).toEqual(['fav_pack']);
    expect(snapChat1.favorites.total).toBe(1);

    const snapChat2 = service.buildWindowSnapshot('-1002');
    expect(snapChat2.groupPack).toBeUndefined();
    expect(snapChat2.favorites.packs.map(p => p.packId).sort()).toEqual(['fav_pack', 'grp_pack']);

    remotePacks.set('grp_pack', {
      packId: 'grp_pack',
      title: 'Group Pack v2',
      hash: 11,
      stickers: [
        { index: 1, documentId: 'g1', format: 'static', emoji: '🏠', download: async () => png1 },
        { index: 2, documentId: 'g2', format: 'static', emoji: '🎉', download: async () => png2 },
      ],
    });
    await service.syncTracked();
    expect(emitted).toHaveLength(2);
    expect(emitted.find(e => e.chatId === '-1001')?.event.payload).toMatchObject({
      type: 'sticker_pack_updated',
      packId: 'grp_pack',
      title: 'Group Pack v2',
      stickerCount: 2,
      summary: 'Summary #3',
      group: true,
    });
    expect(emitted.find(e => e.chatId === '-1002')?.event.payload).toMatchObject({
      type: 'sticker_pack_updated',
      packId: 'grp_pack',
      title: 'Group Pack v2',
    });
    expect((emitted.find(e => e.chatId === '-1002')?.event.payload as { group?: boolean }).group).toBeUndefined();

    emitted.length = 0;
    remotePacks.set('fav_pack', null);
    await service.syncTracked();
    expect(store.load('fav_pack')).toBeNull();
    expect(emitted).toHaveLength(2);
    expect(emitted[0]!.event.payload).toMatchObject({
      type: 'sticker_pack_updated',
      packId: 'fav_pack',
      deleted: true,
    });

    // Deleting a tracked group pack clears groupPackByChat and DB row so subsequent syncs do not re-emit deleted: true.
    emitted.length = 0;
    remotePacks.set('grp_pack', null);
    await service.syncTracked();
    expect(store.load('grp_pack')).toBeNull();
    expect(service.buildWindowSnapshot('-1001').groupPack).toBeUndefined();
    expect(emitted.some(e => e.chatId === '-1001' && 'deleted' in e.event.payload && e.event.payload.deleted)).toBe(true);
    emitted.length = 0;
    await service.syncTracked();
    expect(emitted).toHaveLength(0);

    emitted.length = 0;
    remotePacks.set('grp_pack_new', {
      packId: 'grp_pack_new',
      title: 'New Group Pack',
      hash: 30,
      stickers: [{ index: 1, documentId: 'ng1', format: 'static', emoji: '🆕', download: async () => png1 }],
    });
    service.startPolling();
    service.onChatProfile('-1002', {
      type: 'chat_profile',
      origin: 'sync',
      profile: { groupStickerPackId: 'grp_pack_new' },
    });
    await vi.waitFor(() => {
      expect(emitted).toHaveLength(1);
    });
    expect(emitted[0]).toMatchObject({
      chatId: '-1002',
      event: {
        payload: {
          type: 'sticker_pack_updated',
          packId: 'grp_pack_new',
          title: 'New Group Pack',
          changes: 'set as group sticker pack',
          group: true,
        },
      },
    });
    expect(service.buildWindowSnapshot('-1002').groupPack?.packId).toBe('grp_pack_new');

    await service.stop();
  });
});
