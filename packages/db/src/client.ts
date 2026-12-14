import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Logger } from '@guiiai/logg';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';

import * as schema from './schema';

const findMigrationsFolder = (): string => {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '../drizzle'),
    resolve(here, '../packages/db/drizzle'),
    resolve(process.cwd(), 'packages/db/drizzle'),
  ];
  for (const dir of candidates) {
    if (existsSync(resolve(dir, 'meta/_journal.json'))) return dir;
  }
  return candidates[0]!;
};

export const createDatabase = (dbPath: string, logger: Logger) => {
  const log = logger.withContext('db');
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
  const sqlite = new Database(dbPath);
  sqlite.pragma('busy_timeout = 5000');
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('synchronous = NORMAL');
  sqlite.pragma('foreign_keys = ON');
  log.withFields({ path: dbPath }).log('Database opened');
  return drizzle(sqlite, { schema });
};

export type DB = ReturnType<typeof createDatabase>;

export const inTransaction = <T>(db: DB, fn: () => T): T =>
  db.$client.transaction(fn)();

export const runMigrations = (db: DB, logger: Logger): void => {
  const log = logger.withContext('db');
  // SQLite ignores PRAGMA foreign_keys = OFF inside transactions; disable it
  // before Drizzle begins its migration transaction so future table rebuilds
  // neither abort on FK checks nor cascade-delete child rows.
  db.$client.pragma('foreign_keys = OFF');
  try {
    migrate(db, { migrationsFolder: findMigrationsFolder() });
  } finally {
    db.$client.pragma('foreign_keys = ON');
  }
  log.log('Migrations applied');
};
