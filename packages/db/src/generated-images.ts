import type { GeneratedImageStore, SaveGeneratedImageInput, StoredGeneratedImage } from '@cahciua/contracts';
import { and, eq } from 'drizzle-orm';

import type { DB } from './client';
import { generatedImages } from './schema';

export const saveGeneratedImage = (
  db: DB,
  chatId: string,
  input: SaveGeneratedImageInput,
): { readonly id: number; readonly byteLength: number } => {
  const byteLength = input.data.byteLength;
  const res = db.insert(generatedImages).values({
    chatId,
    model: input.model,
    mimeType: input.mimeType,
    width: input.width,
    height: input.height,
    hasAlpha: input.hasAlpha,
    data: input.data,
    byteLength,
    createdAt: Date.now(),
  }).run();
  return { id: Number(res.lastInsertRowid), byteLength };
};

export const loadGeneratedImage = (
  db: DB,
  chatId: string,
  id: number,
): StoredGeneratedImage | null => {
  const row = db.select()
    .from(generatedImages)
    .where(and(eq(generatedImages.chatId, chatId), eq(generatedImages.id, id)))
    .limit(1)
    .get();
  if (!row) return null;
  return {
    id: row.id,
    model: row.model,
    mimeType: row.mimeType,
    width: row.width,
    height: row.height,
    hasAlpha: row.hasAlpha,
    data: row.data,
    byteLength: row.byteLength,
    createdAt: row.createdAt,
  };
};

export const createGeneratedImageStore = (db: DB, chatId: string): GeneratedImageStore => ({
  save: input => saveGeneratedImage(db, chatId, input),
  load: id => loadGeneratedImage(db, chatId, id),
});
