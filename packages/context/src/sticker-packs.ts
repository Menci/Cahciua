import type {
  StickerPackListPage,
  StickerPackSummaryEntry,
  WindowStickerPacksSnapshot,
} from '@cahciua/contracts';

import { el, renderXmlText } from './xml';
import type { XmlElement } from './xml';

const renderStickerPackEntryXml = (entry: StickerPackSummaryEntry, group?: true): XmlElement =>
  el('pack', {
    id: entry.packId,
    title: entry.title,
    stickers: entry.stickerCount,
    animated: entry.animatedCount,
    pages: entry.pageCount,
    group,
  }, entry.summary);

const renderStickerPacksElement = (
  page: Pick<StickerPackListPage, 'total' | 'skipped' | 'shown' | 'omitted'>,
  children: readonly XmlElement[],
): XmlElement =>
  el('sticker-packs', {
    total: page.total,
    skipped: page.skipped,
    shown: page.shown,
    omitted: page.omitted,
  }, children, { block: true });

export const renderWindowStickerPacksXml = (
  snapshot: WindowStickerPacksSnapshot,
): XmlElement | null => {
  if (!snapshot.groupPack && snapshot.favorites.packs.length === 0 && snapshot.favorites.total === 0)
    return null;

  const children: XmlElement[] = [
    ...(snapshot.groupPack ? [renderStickerPackEntryXml(snapshot.groupPack, true)] : []),
    ...snapshot.favorites.packs.map(entry => renderStickerPackEntryXml(entry)),
  ];
  return renderStickerPacksElement(snapshot.favorites, children);
};

export const renderStickerPackListXml = (page: StickerPackListPage): string =>
  renderXmlText(renderStickerPacksElement(
    page,
    page.packs.map(entry => renderStickerPackEntryXml(entry)),
  ));
