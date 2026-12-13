import type { MediaDescription } from '@cahciua/contracts';
import { eq } from 'drizzle-orm';

import type { DB } from './client';
import { mediaDescriptions } from './schema';

export const loadMediaDescription = (db: DB, hash: string): MediaDescription | null => {
  const row = db.select().from(mediaDescriptions)
    .where(eq(mediaDescriptions.hash, hash))
    .limit(1)
    .get();
  return row
    ? {
        hash: row.hash,
        altText: row.altText,
        ...(row.stickerSetName ? { stickerSetName: row.stickerSetName } : {}),
      }
    : null;
};

export const persistMediaDescription = (db: DB, record: MediaDescription): void => {
  db.insert(mediaDescriptions)
    .values({
      hash: record.hash,
      altText: record.altText,
      stickerSetName: record.stickerSetName ?? null,
      createdAt: Date.now(),
    })
    .onConflictDoUpdate({
      target: mediaDescriptions.hash,
      set: {
        altText: record.altText,
        stickerSetName: record.stickerSetName ?? null,
      },
    })
    .run();
};
