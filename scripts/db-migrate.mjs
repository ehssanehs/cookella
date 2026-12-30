#!/usr/bin/env node
/**
 * Applies pending SQL migrations to the Cookella database file.
 *
 * Usage: node scripts/node-run.mjs scripts/db-migrate.mjs [--db path]
 * Default target: data/cookella.db (overridable with COOKELLA_DB).
 */
import { fileURLToPath } from 'node:url';
import { migrateDatabaseFile } from '../src/lib/db/migrator.ts';

function parseArgs(argv) {
  let dbPath = process.env.COOKELLA_DB ?? 'data/cookella.db';
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--db' && argv[i + 1] !== undefined) {
      dbPath = argv[i + 1];
      i += 1;
    }
  }
  return { dbPath };
}

const isMain = process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === process.argv[1];

if (isMain) {
  const { dbPath } = parseArgs(process.argv.slice(2));
  try {
    const result = migrateDatabaseFile(dbPath);
    process.stdout.write(
      `${JSON.stringify(
        {
          database: dbPath,
          applied: result.applied.map((row) => row.filename),
          skipped: result.skipped,
        },
        null,
        2,
      )}\n`,
    );
  } catch (error) {
    process.stderr.write(
      `db:migrate failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
