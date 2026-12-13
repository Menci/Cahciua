import { existsSync } from 'node:fs';

import { Format, initLogger, LogLevel, useLogger } from '@guiiai/logg';

import { migrateV2ToV3 } from '@cahciua/db';

const [oldPath, newPath] = process.argv.slice(2);
if (!oldPath || !newPath) {
  console.error('Usage: pnpm db:migrate-v3 <old-v2.db> <new-v3.db>');
  process.exit(1);
}
if (!existsSync(oldPath)) {
  console.error(`Source database not found: ${oldPath}`);
  process.exit(1);
}
if (existsSync(newPath)) {
  console.error(`Target database already exists (refusing to overwrite): ${newPath}`);
  process.exit(1);
}

initLogger(LogLevel.Log, Format.Pretty);
const logger = useLogger('migrate-v3');
const stats = await migrateV2ToV3(oldPath, newPath, logger);
logger.withFields(stats).log('Migration v2 -> v3 complete');
