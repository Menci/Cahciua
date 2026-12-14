import { ExecaError, execa } from 'execa';
import * as v from 'valibot';

import { createTool } from './create-tool';
import type { CahciuaTool } from './types';
import type { RuntimeConfig } from '../config/config';

const DOWNLOAD_TIMEOUT_MS = 60_000;

export const createDownloadFileTool = (deps: {
  downloadAttachment: (fileId: string) => Promise<Buffer>;
  runtime: RuntimeConfig;
}): CahciuaTool => createTool({
  name: 'download_file',
  description: 'Download a file attachment from the chat.',
  schema: v.object({
    file_id: v.pipe(
      v.string(),
      v.description('The `file-id` attribute of an `<attachment>` or `<image>` element (including link preview images and avatars). Typical formats: `number:number`, `number:lp:number`, `user-avatar:uid:photoId`, or `chat-avatar:chatId:photoId`.'),
    ),
    path: v.pipe(
      v.string(),
      v.description('Destination file path in the workspace.'),
    ),
  }),
  execute: async ({ file_id, path }) => {
    const buffer = await deps.downloadAttachment(file_id);

    if (buffer.length > deps.runtime.writeFileSizeLimit) {
      return {
        content: JSON.stringify({ error: `File too large: ${buffer.length} bytes exceeds limit of ${deps.runtime.writeFileSizeLimit} bytes.` }),
        requiresFollowUp: true,
      };
    }

    const writeCmd = deps.runtime.writeFile;
    try {
      await execa(writeCmd[0]!, [...writeCmd.slice(1), path], {
        input: buffer,
        timeout: DOWNLOAD_TIMEOUT_MS,
        maxBuffer: 1024,
      });
    } catch (error) {
      const stderr = error instanceof ExecaError && typeof error.stderr === 'string'
        ? error.stderr
        : '';
      const detail = stderr !== '' ? stderr : (error instanceof Error ? error.message : String(error));
      throw new Error(`Failed to write file: ${detail}`, { cause: error });
    }

    return {
      content: JSON.stringify({ ok: true, path, size: buffer.length }),
      requiresFollowUp: true,
    };
  },
});
