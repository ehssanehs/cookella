/**
 * Opens the SQLite database used by the public discovery pages.
 *
 * This is the only place the page tree constructs a `node:sqlite` handle. It
 * reads `COOKELLA_DB` when set and otherwise opens `<cwd>/data/cookella.db`,
 * creating the directory when missing. No SQL is issued here beyond the
 * connection pragmas.
 */
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** Resolves the database file path from `COOKELLA_DB` or the default data dir. */
export function resolveDiscoveryDatabasePath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const configured = env.COOKELLA_DB;
  if (typeof configured === 'string' && configured.trim() !== '') {
    return resolve(configured.trim());
  }
  return resolve(process.cwd(), 'data', 'cookella.db');
}

/** Opens the configured database with foreign keys enabled. */
export function openDiscoveryDatabase(dbPath?: string): DatabaseSync {
  const file = dbPath ?? resolveDiscoveryDatabasePath();
  if (file !== ':memory:') {
    mkdirSync(dirname(file), { recursive: true });
  }
  const db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA foreign_keys = ON');
  return db;
}

/**
 * Runs `loader` against the configured database and closes the handle
 * afterwards, even when the loader throws.
 */
export function withDiscoveryDatabase<T>(
  loader: (db: DatabaseSync) => T,
  dbPath?: string,
): T {
  const db = openDiscoveryDatabase(dbPath);
  try {
    return loader(db);
  } finally {
    db.close();
  }
}
