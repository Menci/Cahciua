import { and, eq } from 'drizzle-orm';

import type { DB } from './client';
import { toolOutputs } from './schema';

export interface SavedToolOutput {
  id: number;
  byteLength: number;
  totalLines: number;
}

export interface ToolOutputSlice {
  id: number;
  toolName: string;
  content: string;
  totalChars: number;
  byteLength: number;
  offset: number;
  nextOffset: number;
  hasMore: boolean;
}

const graphemeSegmenter = new Intl.Segmenter('und', { granularity: 'grapheme' });

const countLines = (text: string): number => {
  if (text.length === 0) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) lines++;
  }
  return text.charCodeAt(text.length - 1) === 10 ? lines - 1 : lines;
};

const sliceGraphemes = (
  text: string,
  offsetChars: number,
  limitChars: number,
  maxBytes?: number,
): { content: string; totalChars: number; offset: number; nextOffset: number; hasMore: boolean } => {
  let count = 0;
  let takenChars = 0;
  let takenBytes = 0;
  let startIndex = text.length;
  let endIndex = text.length;
  let sliceClosed = false;

  for (const { segment, index } of graphemeSegmenter.segment(text)) {
    if (count === offsetChars) {
      startIndex = index;
      endIndex = index;
    }
    if (count >= offsetChars && !sliceClosed) {
      if (takenChars >= limitChars) {
        sliceClosed = true;
      } else {
        const segBytes = Buffer.byteLength(segment, 'utf8');
        if (maxBytes !== undefined && takenChars > 0 && takenBytes + segBytes > maxBytes) {
          sliceClosed = true;
        } else {
          takenChars++;
          takenBytes += segBytes;
          endIndex = index + segment.length;
        }
      }
    }
    count++;
  }

  const clampedOffset = Math.min(offsetChars, count);
  const nextOffset = clampedOffset + takenChars;
  return {
    content: text.slice(startIndex, endIndex),
    totalChars: count,
    offset: clampedOffset,
    nextOffset,
    hasMore: nextOffset < count,
  };
};

export const saveToolOutput = (
  db: DB,
  chatId: string,
  toolName: string,
  content: string,
): SavedToolOutput => {
  const byteLength = Buffer.byteLength(content, 'utf8');
  const res = db.insert(toolOutputs).values({
    chatId,
    toolName,
    content,
    byteLength,
    createdAt: Date.now(),
  }).run();
  return {
    id: Number(res.lastInsertRowid),
    byteLength,
    totalLines: countLines(content),
  };
};

export const readToolOutputSlice = (
  db: DB,
  chatId: string,
  id: number,
  offsetChars: number,
  limitChars: number,
  maxBytes?: number,
): ToolOutputSlice | null => {
  const row = db.select({
    id: toolOutputs.id,
    toolName: toolOutputs.toolName,
    content: toolOutputs.content,
    byteLength: toolOutputs.byteLength,
  }).from(toolOutputs)
    .where(and(eq(toolOutputs.chatId, chatId), eq(toolOutputs.id, id)))
    .limit(1)
    .get();
  if (!row) return null;

  const sliced = sliceGraphemes(row.content, offsetChars, limitChars, maxBytes);
  return {
    id: row.id,
    toolName: row.toolName,
    content: sliced.content,
    totalChars: sliced.totalChars,
    byteLength: row.byteLength,
    offset: sliced.offset,
    nextOffset: sliced.nextOffset,
    hasMore: sliced.hasMore,
  };
};
