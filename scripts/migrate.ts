import { Format, initLogger, LogLevel, useGlobalLogger } from '@guiiai/logg';

import { loadConfig } from '@cahciua/core';
import { createDatabase, runMigrations } from '@cahciua/db';

initLogger(LogLevel.Log, Format.Pretty);
const logger = useGlobalLogger('migrate');

const dbPath = process.argv[2] ?? loadConfig().database.path;
const db = createDatabase(dbPath, logger);
try {
  runMigrations(db, logger);
} finally {
  db.$client.close();
}
