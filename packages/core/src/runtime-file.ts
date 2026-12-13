import { execFile } from 'node:child_process';

import type { RuntimeConfig } from './config/config';

export const createWorkspaceFileReader = (runtime: RuntimeConfig) => async (path: string): Promise<Buffer> =>
  await new Promise<Buffer>((resolve, reject) => {
    const cmd = runtime.readFile;
    const child = execFile(
      cmd[0]!,
      [...cmd.slice(1), path],
      { timeout: 60_000, maxBuffer: runtime.readFileSizeLimit, encoding: null },
      (error, stdout) => {
        if (error) reject(new Error(`Failed to read file "${path}": ${error.message}`));
        else resolve(stdout);
      },
    );
    if (!child.stdin) throw new Error('Runtime read command has no stdin stream');
    child.stdin.end();
  });
