import type { RuntimeConfig } from '@cahciua/contracts';
import { execa } from 'execa';

export const createWorkspaceFileReader = (runtime: RuntimeConfig) => async (
  path: string,
  signal?: AbortSignal,
): Promise<Buffer> => {
  const cmd = runtime.readFile;
  try {
    const { stdout } = await execa(cmd[0]!, [...cmd.slice(1), path], {
      timeout: 60_000,
      maxBuffer: runtime.readFileSizeLimit,
      encoding: 'buffer',
      stdin: 'ignore',
      ...(signal ? { cancelSignal: signal } : {}),
    });
    return Buffer.from(stdout);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to read file "${path}": ${detail}`, { cause: error });
  }
};
