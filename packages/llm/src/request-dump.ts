import { mkdirSync, writeFileSync } from 'node:fs';

const DUMP_DIR = '/tmp/cahciua';

export const dumpLlmPayload = (dumpId: string | undefined, suffix: string, body: unknown): void => {
  if (!dumpId) return;
  mkdirSync(DUMP_DIR, { recursive: true });
  writeFileSync(`${DUMP_DIR}/${dumpId}.${suffix}.json`, JSON.stringify(body, null, 2));
};
