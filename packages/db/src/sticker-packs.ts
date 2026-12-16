import type {
  StickerPackListPage,
  StickerPackSheet,
  StickerPackSticker,
  StickerPackSummaryEntry,
} from '@cahciua/contracts';
import { and, asc, desc, eq, ne, sql } from 'drizzle-orm';

import { inTransaction } from './client';
import type { DB } from './client';
import { stickerPacks, stickerPackSheets } from './schema';

export interface StoredStickerPack {
  readonly packId: string;
  readonly title: string;
  readonly remoteHash: number;
  readonly thumbVersion: number | null;
  readonly stickers: readonly StickerPackSticker[];
  readonly animatedCount: number;
  readonly pageCount: number;
  readonly summary: string;
  readonly favorite: boolean;
  readonly favoritedAt: number | null;
  readonly lastUsedAt: number | null;
  readonly syncedAt: number;
  readonly updatedAt: number;
}

export interface SaveSyncedStickerPackInput {
  readonly packId: string;
  readonly title: string;
  readonly remoteHash: number;
  readonly thumbVersion?: number | null;
  readonly stickers: readonly StickerPackSticker[];
  readonly animatedCount: number;
  readonly summary: string;
  readonly sheets: readonly StickerPackSheet[];
  readonly favorite?: boolean;
}

export interface StickerPackStore {
  readonly load: (packId: string) => StoredStickerPack | null;
  readonly loadSheet: (packId: string, page: number) => StickerPackSheet | null;
  readonly saveSynced: (input: SaveSyncedStickerPackInput) => StoredStickerPack;
  readonly touchSyncedAt: (packId: string) => void;
  readonly setFavorite: (packId: string, favorite: boolean) => { readonly changed: boolean; readonly pack: StoredStickerPack | null };
  readonly deletePack: (packId: string) => boolean;
  readonly markUsed: (packId: string) => boolean;
  readonly listFavoritesPage: (options: {
    readonly offset: number;
    readonly limit: number;
    readonly excludePackId?: string;
  }) => StickerPackListPage;
  readonly listFavoritePackIds: () => string[];
}

const toStoredPack = (row: typeof stickerPacks.$inferSelect): StoredStickerPack => ({
  packId: row.packId,
  title: row.title,
  remoteHash: row.remoteHash,
  thumbVersion: row.thumbVersion,
  stickers: row.stickers,
  animatedCount: row.animatedCount,
  pageCount: row.pageCount,
  summary: row.summary,
  favorite: row.favorite,
  favoritedAt: row.favoritedAt,
  lastUsedAt: row.lastUsedAt,
  syncedAt: row.syncedAt,
  updatedAt: row.updatedAt,
});

export const toStickerPackSummaryEntry = (
  pack: StoredStickerPack,
): StickerPackSummaryEntry => ({
  packId: pack.packId,
  title: pack.title,
  stickerCount: pack.stickers.length,
  animatedCount: pack.animatedCount,
  pageCount: pack.pageCount,
  summary: pack.summary,
});

export const createStickerPackStore = (db: DB): StickerPackStore => {
  const load = (packId: string): StoredStickerPack | null => {
    const row = db.select().from(stickerPacks)
      .where(eq(stickerPacks.packId, packId))
      .limit(1)
      .get();
    return row ? toStoredPack(row) : null;
  };

  return {
    load,

    loadSheet(packId: string, page: number): StickerPackSheet | null {
      const row = db.select().from(stickerPackSheets)
        .where(and(eq(stickerPackSheets.packId, packId), eq(stickerPackSheets.page, page)))
        .limit(1)
        .get();
      if (!row) return null;
      return {
        page: row.page,
        width: row.width,
        height: row.height,
        stickerNumbers: row.stickerNumbers,
        imageWebp: row.imageWebp,
      };
    },

    saveSynced(input: SaveSyncedStickerPackInput): StoredStickerPack {
      if (input.sheets.length === 0)
        throw new Error(`Sticker pack "${input.packId}" must have at least one rendered sheet.`);
      return inTransaction(db, () => {
        const now = Date.now();
        const existing = load(input.packId);
        const favorite = input.favorite ?? existing?.favorite ?? false;
        const favoritedAt = favorite
          ? (existing?.favoritedAt ?? now)
          : null;
        const pageCount = input.sheets.length;

        db.insert(stickerPacks)
          .values({
            packId: input.packId,
            title: input.title,
            remoteHash: input.remoteHash,
            thumbVersion: input.thumbVersion ?? null,
            stickers: [...input.stickers],
            animatedCount: input.animatedCount,
            pageCount,
            summary: input.summary,
            favorite,
            favoritedAt,
            lastUsedAt: null,
            syncedAt: now,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: stickerPacks.packId,
            set: {
              title: input.title,
              remoteHash: input.remoteHash,
              thumbVersion: input.thumbVersion ?? null,
              stickers: [...input.stickers],
              animatedCount: input.animatedCount,
              pageCount,
              summary: input.summary,
              favorite,
              favoritedAt,
              syncedAt: now,
              updatedAt: now,
            },
          })
          .run();

        db.delete(stickerPackSheets)
          .where(eq(stickerPackSheets.packId, input.packId))
          .run();

        for (const sheet of input.sheets) {
          db.insert(stickerPackSheets).values({
            packId: input.packId,
            page: sheet.page,
            width: sheet.width,
            height: sheet.height,
            stickerNumbers: [...sheet.stickerNumbers],
            imageWebp: sheet.imageWebp,
            updatedAt: now,
          }).run();
        }

        return load(input.packId)!;
      });
    },

    touchSyncedAt(packId: string): void {
      db.update(stickerPacks)
        .set({ syncedAt: Date.now() })
        .where(eq(stickerPacks.packId, packId))
        .run();
    },

    setFavorite(packId: string, favorite: boolean) {
      return inTransaction(db, () => {
        const existing = load(packId);
        if (!existing) return { changed: false, pack: null };
        if (existing.favorite === favorite) return { changed: false, pack: existing };
        const now = Date.now();
        db.update(stickerPacks)
          .set({
            favorite,
            favoritedAt: favorite ? now : null,
            updatedAt: now,
          })
          .where(eq(stickerPacks.packId, packId))
          .run();
        return { changed: true, pack: load(packId) };
      });
    },

    deletePack(packId: string): boolean {
      const res = db.delete(stickerPacks)
        .where(eq(stickerPacks.packId, packId))
        .run();
      return res.changes > 0;
    },

    markUsed(packId: string): boolean {
      const res = db.update(stickerPacks)
        .set({ lastUsedAt: Date.now() })
        .where(and(eq(stickerPacks.packId, packId), eq(stickerPacks.favorite, true)))
        .run();
      return res.changes > 0;
    },

    listFavoritesPage({ offset, limit, excludePackId }): StickerPackListPage {
      if (!Number.isInteger(offset) || offset < 0)
        throw new RangeError(`Sticker pack list offset must be a non-negative integer, got ${offset}`);
      if (!Number.isInteger(limit) || limit < 0)
        throw new RangeError(`Sticker pack list limit must be a non-negative integer, got ${limit}`);
      const whereClause = excludePackId
        ? and(eq(stickerPacks.favorite, true), ne(stickerPacks.packId, excludePackId))
        : eq(stickerPacks.favorite, true);

      const countRow = db
        .select({ count: sql<number>`count(*)` })
        .from(stickerPacks)
        .where(whereClause)
        .get();
      const total = countRow!.count;

      const recencyOrder = sql`coalesce(${stickerPacks.lastUsedAt}, ${stickerPacks.favoritedAt}, 0)`;
      const rows = db.select().from(stickerPacks)
        .where(whereClause)
        .orderBy(desc(recencyOrder), asc(stickerPacks.packId))
        .limit(limit)
        .offset(offset)
        .all();

      const skipped = Math.min(offset, total);
      const shown = rows.length;
      const omitted = total - skipped - shown;
      return {
        packs: rows.map(row => toStickerPackSummaryEntry(toStoredPack(row))),
        total,
        skipped,
        shown,
        omitted,
      };
    },

    listFavoritePackIds(): string[] {
      const rows = db.select({ packId: stickerPacks.packId })
        .from(stickerPacks)
        .where(eq(stickerPacks.favorite, true))
        .orderBy(asc(stickerPacks.packId))
        .all();
      return rows.map(r => r.packId);
    },
  };
};
