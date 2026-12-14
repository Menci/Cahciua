import type { ProfileAvatar } from '@cahciua/contracts';
import { eq } from 'drizzle-orm';

import type { DB } from './client';
import { avatars } from './schema';

export const loadAvatar = (db: DB, photoId: string): ProfileAvatar | null => {
  const row = db.select().from(avatars)
    .where(eq(avatars.photoId, photoId))
    .limit(1)
    .get();
  return row
    ? {
        photoId: row.photoId,
        thumbnailWebp: row.thumbnailWebp,
        width: row.width,
        height: row.height,
      }
    : null;
};

export const persistAvatar = (db: DB, record: ProfileAvatar): void => {
  db.insert(avatars)
    .values({
      photoId: record.photoId,
      thumbnailWebp: record.thumbnailWebp,
      width: record.width,
      height: record.height,
      createdAt: Date.now(),
    })
    .onConflictDoNothing({ target: avatars.photoId })
    .run();
};
