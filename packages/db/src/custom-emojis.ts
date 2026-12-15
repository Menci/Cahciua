import type { CustomEmojiAsset } from '@cahciua/contracts';
import { eq } from 'drizzle-orm';

import type { DB } from './client';
import { customEmojis } from './schema';

export const loadCustomEmoji = (db: DB, customEmojiId: string): CustomEmojiAsset | null => {
  const row = db.select().from(customEmojis)
    .where(eq(customEmojis.customEmojiId, customEmojiId))
    .limit(1)
    .get();
  if (!row) return null;

  if (row.status === 'error') {
    if (!row.error)
      throw new Error(`Corrupt custom_emojis error row for ${customEmojiId}: missing error`);
    return {
      customEmojiId: row.customEmojiId,
      status: 'error',
      ...(row.pack ? { pack: row.pack } : {}),
      ...(row.packId ? { packId: row.packId } : {}),
      error: row.error,
    };
  }

  if (!row.thumbnailWebp || row.width == null || row.height == null)
    throw new Error(`Corrupt custom_emojis ready row for ${customEmojiId}: missing thumbnail fields`);

  return {
    customEmojiId: row.customEmojiId,
    status: 'ready',
    thumbnailWebp: row.thumbnailWebp,
    width: row.width,
    height: row.height,
    ...(row.pack ? { pack: row.pack } : {}),
    ...(row.packId ? { packId: row.packId } : {}),
    ...(row.durationSec != null ? { durationSec: row.durationSec } : {}),
    ...(row.frameTimestamps && row.frameTimestamps.length > 0 ? { frameTimestamps: row.frameTimestamps } : {}),
  };
};

export const persistCustomEmoji = (db: DB, record: CustomEmojiAsset): void => {
  const values = record.status === 'ready'
    ? {
        customEmojiId: record.customEmojiId,
        status: 'ready' as const,
        thumbnailWebp: record.thumbnailWebp,
        width: record.width,
        height: record.height,
        pack: record.pack ?? null,
        packId: record.packId ?? null,
        durationSec: record.durationSec ?? null,
        frameTimestamps: record.frameTimestamps ? [...record.frameTimestamps] : null,
        error: null,
        createdAt: Date.now(),
      }
    : {
        customEmojiId: record.customEmojiId,
        status: 'error' as const,
        thumbnailWebp: null,
        width: null,
        height: null,
        pack: record.pack ?? null,
        packId: record.packId ?? null,
        durationSec: null,
        frameTimestamps: null,
        error: record.error,
        createdAt: Date.now(),
      };

  db.insert(customEmojis)
    .values(values)
    .onConflictDoUpdate({
      target: customEmojis.customEmojiId,
      set: {
        status: values.status,
        thumbnailWebp: values.thumbnailWebp,
        width: values.width,
        height: values.height,
        pack: values.pack,
        packId: values.packId,
        durationSec: values.durationSec,
        frameTimestamps: values.frameTimestamps,
        error: values.error,
      },
    })
    .run();
};
