/**
 * Ordered, idempotent SQL migration runner for Cookella's single SQLite file.
 *
 * Migrations are plain `.sql` files in one directory. They are applied in
 * ascending filename order, each inside its own transaction. Every applied
 * file is recorded in `schema_migrations` together with its SHA-256 checksum
 * and an ISO timestamp.
 *
 * Guarantees:
 *  - Re-running the runner is a no-op for already-applied versions.
 *  - Editing an already-applied file is refused (checksum mismatch).
 *  - A previously unapplied file that sorts before an applied version is
 *    refused (out-of-order migration).
 *  - An applied version whose file has disappeared is refused.
 *  - A failing migration is rolled back completely: its changes never become
 *    visible and no row for it is left in `schema_migrations`.
 *
 * The module uses only Node built-ins (`node:sqlite`, `node:crypto`,
 * `node:fs`) and performs no network or external process access.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

/** Name of the bookkeeping table created by the runner. */
export const MIGRATIONS_TABLE = 'schema_migrations' as const;

/**
 * Default directory holding the project's versioned `.sql` files.
 * The canonical schema lives in `src/db/migrations/`; this module sits in
 * `src/lib/db/`, so the path is resolved relative to it.
 */
export const DEFAULT_MIGRATIONS_DIR = fileURLToPath(
  new URL('../../db/migrations/', import.meta.url),
);

/** SQL used to create the bookkeeping table (idempotent). */
export const CREATE_MIGRATIONS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  filename TEXT NOT NULL UNIQUE,
  checksum TEXT NOT NULL,
  applied_at TEXT NOT NULL
)
`.trim();

const MIGRATION_EXTENSION = '.sql';

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

export type MigrationErrorCode =
  | 'MIGRATION_CHECKSUM_MISMATCH'
  | 'MIGRATION_OUT_OF_ORDER'
  | 'MIGRATION_FILE_MISSING'
  | 'MIGRATION_EXECUTION_FAILED'
  | 'MIGRATION_INVALID_FILENAME'
  | 'MIGRATION_DIRECTORY_NOT_FOUND';

/** Base class for every error raised by the migration runner. */
export class MigrationError extends Error {
  readonly code: MigrationErrorCode;

  constructor(code: MigrationErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'MigrationError';
    this.code = code;
  }
}

/** Raised when an applied migration file's content no longer matches its checksum. */
export class MigrationChecksumMismatchError extends MigrationError {
  readonly version: string;
  readonly filename: string;
  readonly expectedChecksum: string;
  readonly actualChecksum: string;

  constructor(params: {
    version: string;
    filename: string;
    expectedChecksum: string;
    actualChecksum: string;
  }) {
    super(
      'MIGRATION_CHECKSUM_MISMATCH',
      `Migration ${params.filename} has been modified after it was applied ` +
        `(expected checksum ${params.expectedChecksum}, found ${params.actualChecksum}). ` +
        'Migrations are immutable; add a new migration instead.',
    );
    this.name = 'MigrationChecksumMismatchError';
    this.version = params.version;
    this.filename = params.filename;
    this.expectedChecksum = params.expectedChecksum;
    this.actualChecksum = params.actualChecksum;
  }
}

/** Raised when an unapplied migration sorts before an already-applied version. */
export class MigrationOutOfOrderError extends MigrationError {
  readonly version: string;
  readonly filename: string;
  readonly lastAppliedVersion: string;

  constructor(params: { version: string; filename: string; lastAppliedVersion: string }) {
    super(
      'MIGRATION_OUT_OF_ORDER',
      `Migration ${params.filename} is out of order: it sorts before already-applied ` +
        `version ${params.lastAppliedVersion}. Migrations must be applied in ascending filename order.`,
    );
    this.name = 'MigrationOutOfOrderError';
    this.version = params.version;
    this.filename = params.filename;
    this.lastAppliedVersion = params.lastAppliedVersion;
  }
}

/** Raised when a recorded migration no longer has a matching file on disk. */
export class MigrationFileMissingError extends MigrationError {
  readonly version: string;

  constructor(params: { version: string }) {
    super(
      'MIGRATION_FILE_MISSING',
      `Applied migration ${params.version} is recorded in ${MIGRATIONS_TABLE} ` +
        'but its SQL file is missing from the migrations directory.',
    );
    this.name = 'MigrationFileMissingError';
    this.version = params.version;
  }
}

/** Raised when executing a migration's SQL fails; the transaction has been rolled back. */
export class MigrationExecutionError extends MigrationError {
  readonly version: string;
  readonly filename: string;

  constructor(params: { version: string; filename: string; cause: unknown }) {
    const detail =
      params.cause instanceof Error ? params.cause.message : String(params.cause);
    super(
      'MIGRATION_EXECUTION_FAILED',
      `Migration ${params.filename} failed and was rolled back: ${detail}`,
      { cause: params.cause },
    );
    this.name = 'MigrationExecutionError';
    this.version = params.version;
    this.filename = params.filename;
  }
}

/** Raised when a `.sql` filename cannot yield a usable version identifier. */
export class MigrationInvalidFilenameError extends MigrationError {
  readonly filename: string;

  constructor(filename: string) {
    super(
      'MIGRATION_INVALID_FILENAME',
      `Migration filename ${JSON.stringify(filename)} is invalid: ` +
        'the part before ".sql" must be non-empty and contain no whitespace.',
    );
    this.name = 'MigrationInvalidFilenameError';
    this.filename = filename;
  }
}

/** Raised when the configured migrations directory does not exist. */
export class MigrationDirectoryNotFoundError extends MigrationError {
  readonly directory: string;

  constructor(directory: string) {
    super(
      'MIGRATION_DIRECTORY_NOT_FOUND',
      `Migrations directory does not exist: ${directory}`,
    );
    this.name = 'MigrationDirectoryNotFoundError';
    this.directory = directory;
  }
}

/** Type guard that recognises any error thrown intentionally by this module. */
export function isMigrationError(value: unknown): value is MigrationError {
  return value instanceof MigrationError;
}

/* -------------------------------------------------------------------------- */
/* Types                                                                      */
/* -------------------------------------------------------------------------- */

export interface MigrationFile {
  /** Filename without the `.sql` extension; primary key in schema_migrations. */
  readonly version: string;
  /** Basename including `.sql`, e.g. `0001_init.sql`. */
  readonly filename: string;
  /** Absolute path to the file on disk. */
  readonly path: string;
  /** Raw UTF-8 SQL text. */
  readonly sql: string;
  /** Hex SHA-256 of the raw file bytes. */
  readonly checksum: string;
}

export interface AppliedMigration {
  readonly version: string;
  readonly filename: string;
  readonly checksum: string;
  readonly appliedAt: string;
}

export interface MigrationResult {
  /** Migrations applied during this invocation, in ascending order. */
  readonly applied: readonly AppliedMigration[];
  /** Versions that were already applied and therefore skipped. */
  readonly skipped: readonly string[];
  /** Every migration recorded in schema_migrations after this run, in insertion order. */
  readonly all: readonly AppliedMigration[];
}

export interface MigrationRunnerOptions {
  /** Directory containing `.sql` files. Defaults to the bundled migrations directory. */
  readonly migrationsDir?: string;
  /** Clock used for `applied_at`; injectable for deterministic tests. */
  readonly now?: () => Date;
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

/** Deterministic, locale-independent ascending comparison by UTF-16 code units. */
function compareCodePoints(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/** SHA-256 checksum (lowercase hex) of a migration file's raw bytes or text. */
export function computeChecksum(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * Lists the `.sql` migration files in a directory, sorted in ascending
 * filename order. Sub-directories and non-`.sql` entries are ignored.
 */
export function listMigrationFiles(migrationsDir: string = DEFAULT_MIGRATIONS_DIR): MigrationFile[] {
  if (!existsSync(migrationsDir) || !statSync(migrationsDir).isDirectory()) {
    throw new MigrationDirectoryNotFoundError(migrationsDir);
  }

  const filenames = readdirSync(migrationsDir)
    .filter((entry) => {
      if (!entry.toLowerCase().endsWith(MIGRATION_EXTENSION)) return false;
      const fullPath = path.join(migrationsDir, entry);
      try {
        return statSync(fullPath).isFile();
      } catch {
        return false;
      }
    })
    .sort(compareCodePoints);

  return filenames.map((filename) => {
    const version = filename.slice(0, -MIGRATION_EXTENSION.length);
    if (version.length === 0 || /\s/.test(version)) {
      throw new MigrationInvalidFilenameError(filename);
    }
    const fullPath = path.join(migrationsDir, filename);
    const bytes = readFileSync(fullPath);
    return {
      version,
      filename,
      path: fullPath,
      sql: bytes.toString('utf8'),
      checksum: computeChecksum(bytes),
    };
  });
}

/** Ensures the bookkeeping table exists. Safe to call repeatedly. */
export function ensureMigrationsTable(db: DatabaseSync): void {
  db.exec(CREATE_MIGRATIONS_TABLE_SQL);
}

/**
 * Returns every row in `schema_migrations` in insertion order (rowid order),
 * which is the order in which the runner applied them.
 */
export function getAppliedMigrations(db: DatabaseSync): AppliedMigration[] {
  ensureMigrationsTable(db);
  const rows = db
    .prepare(
      `SELECT version, filename, checksum, applied_at AS appliedAt
         FROM ${MIGRATIONS_TABLE}
        ORDER BY rowid ASC`,
    )
    .all() as Array<{
    version: string;
    filename: string;
    checksum: string;
    appliedAt: string;
  }>;

  return rows.map((row) => ({
    version: String(row.version),
    filename: String(row.filename),
    checksum: String(row.checksum),
    appliedAt: String(row.appliedAt),
  }));
}

/**
 * Applies all pending migrations in ascending filename order.
 *
 * The check phase runs completely before any SQL is executed, so an edited or
 * out-of-order history fails fast without touching the database. Each pending
 * migration then runs in its own transaction; a failure rolls that migration
 * back and stops the run, leaving earlier successful migrations applied.
 */
export function runMigrations(
  db: DatabaseSync,
  options: MigrationRunnerOptions = {},
): MigrationResult {
  const migrationsDir = options.migrationsDir ?? DEFAULT_MIGRATIONS_DIR;
  const clock = options.now ?? (() => new Date());

  ensureMigrationsTable(db);

  const files = listMigrationFiles(migrationsDir);
  const filesByVersion = new Map(files.map((file) => [file.version, file]));
  const filesByFilename = new Map(files.map((file) => [file.filename, file]));

  const alreadyApplied = getAppliedMigrations(db);
  const appliedByVersion = new Map<string, AppliedMigration>();

  let lastAppliedFile: MigrationFile | undefined;
  for (const row of alreadyApplied) {
    const file = filesByVersion.get(row.version) ?? filesByFilename.get(row.filename);
    if (file === undefined) {
      throw new MigrationFileMissingError({ version: row.version });
    }
    if (file.checksum !== row.checksum) {
      throw new MigrationChecksumMismatchError({
        version: row.version,
        filename: file.filename,
        expectedChecksum: row.checksum,
        actualChecksum: file.checksum,
      });
    }
    appliedByVersion.set(row.version, row);
    lastAppliedFile = file;
  }

  // Determine the highest applied version in filename order, not insertion
  // order, so a tampered or manually edited bookkeeping table is also caught.
  let highestAppliedVersion: string | undefined;
  for (const row of alreadyApplied) {
    if (
      highestAppliedVersion === undefined ||
      compareCodePoints(row.version, highestAppliedVersion) > 0
    ) {
      highestAppliedVersion = row.version;
    }
  }

  const pending: MigrationFile[] = [];
  for (const file of files) {
    if (appliedByVersion.has(file.version)) continue;
    if (
      highestAppliedVersion !== undefined &&
      compareCodePoints(file.version, highestAppliedVersion) < 0
    ) {
      throw new MigrationOutOfOrderError({
        version: file.version,
        filename: file.filename,
        lastAppliedVersion: lastAppliedFile?.version ?? highestAppliedVersion,
      });
    }
    pending.push(file);
  }

  const appliedNow: AppliedMigration[] = [];
  for (const file of pending) {
    const appliedAt = clock().toISOString();
    const insert = db.prepare(
      `INSERT INTO ${MIGRATIONS_TABLE} (version, filename, checksum, applied_at)
       VALUES (?, ?, ?, ?)`,
    );

    // `exec('BEGIN IMMEDIATE')` starts a write transaction; every statement of
    // the migration and the bookkeeping insert share it, so a failure in
    // either rolls the whole version back.
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(file.sql);
      insert.run(file.version, file.filename, file.checksum, appliedAt);
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // If SQLite already rolled back (e.g. ON CONFLICT ROLLBACK), the
        // connection is clean; the original error is what matters.
      }
      if (error instanceof MigrationError) throw error;
      throw new MigrationExecutionError({
        version: file.version,
        filename: file.filename,
        cause: error,
      });
    }

    appliedNow.push({
      version: file.version,
      filename: file.filename,
      checksum: file.checksum,
      appliedAt,
    });
  }

  const all = getAppliedMigrations(db);
  return {
    applied: appliedNow,
    skipped: alreadyApplied.map((row) => row.version),
    all,
  };
}

/**
 * Convenience helper for scripts: opens a SQLite file, runs migrations and
 * closes the connection. Returns the result from {@link runMigrations}.
 */
export function migrateDatabaseFile(
  databasePath: string,
  options: MigrationRunnerOptions = {},
): MigrationResult {
  if (databasePath !== ':memory:') {
    mkdirSync(path.dirname(path.resolve(databasePath)), { recursive: true });
  }

  const db = new DatabaseSync(databasePath);
  try {
    db.exec('PRAGMA foreign_keys = ON');
    return runMigrations(db, options);
  } finally {
    db.close();
  }
}
