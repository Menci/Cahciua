export type StickerMediaFormat = 'static' | 'animated' | 'video';

export interface StickerPackSticker {
  /** 1-based position within the sticker pack. */
  readonly index: number;
  readonly documentId: string;
  readonly format: StickerMediaFormat;
  readonly emoji?: string;
  readonly width?: number;
  readonly height?: number;
  readonly durationSec?: number;
}

export interface StickerPackSheet {
  /** 1-based page number. */
  readonly page: number;
  readonly width: number;
  readonly height: number;
  readonly stickerNumbers: readonly number[];
  /** Base64-encoded WebP contact sheet image. */
  readonly imageWebp: string;
}

export interface StickerPackSummaryEntry {
  readonly packId: string;
  readonly title: string;
  readonly stickerCount: number;
  readonly animatedCount: number;
  readonly pageCount: number;
  readonly summary: string;
}

export interface StickerPackListPage {
  readonly packs: readonly StickerPackSummaryEntry[];
  readonly total: number;
  readonly skipped: number;
  readonly shown: number;
  readonly omitted: number;
}

/**
 * Frozen window-start snapshot stored on `chat_windows` so mid-window usage
 * reordering never mutates the KV-cache prefix.
 */
export interface WindowStickerPacksSnapshot {
  readonly groupPack?: StickerPackSummaryEntry;
  readonly favorites: StickerPackListPage;
}

export interface StickerPackViewPage extends StickerPackSheet {
  readonly packId: string;
  readonly title: string;
  readonly pageCount: number;
}

export interface ResolvedPackSticker {
  readonly packId: string;
  readonly title: string;
  readonly sticker: StickerPackSticker;
}

/** Tool-facing sticker pack contract implemented by `StickerPackService`. */
export interface StickerPackControl {
  readonly addFavorite: (
    packId: string,
    signal?: AbortSignal,
  ) => Promise<StickerPackSummaryEntry & { readonly alreadyFavorited: boolean }>;
  readonly removeFavorite: (packId: string) => { readonly removed: boolean };
  readonly listFavorites: (offset: number, limit: number) => StickerPackListPage;
  readonly viewPack: (packId: string, page: number, signal?: AbortSignal) => Promise<StickerPackViewPage>;
  readonly resolvePackSticker: (packId: string, index: number, signal?: AbortSignal) => Promise<ResolvedPackSticker>;
  readonly recordPackUsed: (packId: string) => void;
}
