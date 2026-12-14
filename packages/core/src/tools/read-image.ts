import type { InputPart } from '@cahciua/llm';
import sharp from 'sharp';
import * as v from 'valibot';

import { createTool } from './create-tool';
import type { CahciuaTool } from './types';

const prepareImage = async (buffer: Buffer, detail: 'low' | 'high'): Promise<Buffer> => {
  const maxEdge = detail === 'high' ? 1024 : 512;
  return await sharp(buffer)
    .resize(maxEdge, maxEdge, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 85 })
    .toBuffer();
};

export const createReadImageTool = (deps: {
  downloadAttachment: (fileId: string) => Promise<Buffer>;
  readFile: (path: string) => Promise<Buffer>;
  resolveImageToText?: (buffer: Buffer, detail: 'low' | 'high') => Promise<string>;
}): CahciuaTool => createTool({
  name: 'read_image',
  description: 'Read and analyze an image from either a chat attachment or the filesystem.',
  schema: v.object({
    file_id: v.optional(v.pipe(
      v.string(),
      v.description('The `file-id` from an `<attachment>`, `<image>`, or `<sticker>` element (including link preview images and avatars). Typical formats: `number:number`, `number:lp:number`, `user-avatar:uid:photoId`, or `chat-avatar:chatId:photoId`.'),
    )),
    path: v.optional(v.pipe(
      v.string(),
      v.description('Filesystem path to a local image file.'),
    )),
    detail: v.optional(v.pipe(
      v.picklist(['low', 'high']),
      v.description('Resolution level. Use "high" to read fine details or text in the image. Default: low.'),
    )),
  }),
  execute: async ({ file_id, path, detail: rawDetail }) => {
    const detail: 'low' | 'high' = rawDetail === 'high' ? 'high' : 'low';

    if ((!file_id && !path) || (file_id && path))
      return { content: JSON.stringify({ error: 'Provide exactly one of file_id or path.' }), requiresFollowUp: true };

    const buffer = file_id
      ? await deps.downloadAttachment(file_id)
      : await deps.readFile(path!);

    try {
      await sharp(buffer).metadata();
    } catch {
      return { content: JSON.stringify({ error: 'File is not a valid image.' }), requiresFollowUp: true };
    }

    const resizedBuffer = await prepareImage(buffer, detail);

    if (deps.resolveImageToText) {
      const description = await deps.resolveImageToText(resizedBuffer, detail);
      return { content: JSON.stringify({ ok: true, description }), requiresFollowUp: true };
    }

    return {
      content: [{ kind: 'image', data: resizedBuffer, mimeType: 'image/webp', detail }] satisfies InputPart[],
      requiresFollowUp: true,
    };
  },
});
