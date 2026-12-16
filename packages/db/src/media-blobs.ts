import { imageCacheKey } from '@cahciua/contracts';
import { eq } from 'drizzle-orm';

import type { DB } from './client';
import { mediaBlobs } from './schema';

export const loadMediaBlob = (db: DB, hash: string): Buffer | null => {
  const row = db.select({ dataWebp: mediaBlobs.dataWebp })
    .from(mediaBlobs)
    .where(eq(mediaBlobs.hash, hash))
    .limit(1)
    .get();
  if (!row) return null;
  return Buffer.isBuffer(row.dataWebp) ? row.dataWebp : Buffer.from(row.dataWebp);
};

export const persistMediaBlob = (db: DB, dataWebp: Buffer): string => {
  const hash = imageCacheKey(dataWebp);
  db.insert(mediaBlobs)
    .values({ hash, dataWebp, createdAt: Date.now() })
    .onConflictDoNothing({ target: mediaBlobs.hash })
    .run();
  return hash;
};
