#!/usr/bin/env node
/**
 * Cookella database backup.
 *
 * Copies the live SQLite database into a timestamped file inside a backup
 * directory and proves the copy is readable with SQLite's own
 * `PRAGMA integrity_check` before reporting success.
 *
 * Guarantees:
 *  - The snapshot is produced with `VACUUM INTO`, so pages still sitting in
 *    the write-ahead log are included and the backup is a single,
 *    self-contained database file (no `-wal` / `-shm` sidecars needed).
 *  - The timestamp is taken from an injectable clock so the filename is
 *    deterministic in tests. A numeric suffix is appended if two backups are
 *    requested within the same millisecond, so an existing backup is never
 *    overwritten.
 *  - A backup that fails the integrity check is removed and reported as a
 *    typed `BackupIntegrityError`; no corrupt backup file is left behind.
 *  - Every failure is a typed `BackupError` subclass with a stable `code`.
 *
 * This module uses only Node built-ins (`node:sqlite`, `node:fs`, `node:path`,
 * `node:url`). It opens no sockets and makes no requests.
 *
 * CLI:
 *   node scripts/backup.ts [--db <path>] [--dir <path>]
 *
 * Defaults: `data/cookella.db` and `data/backups/` under the project root.
 * Prints a JSON report on stdout and exits 0 on success, 1 on failure.
 */
import {
  existsSync,
  mkdirSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

/* -------------------------------------------------------------------------- */
/* Defaults                                                                   */
/* -------------------------------------------------------------------------- */

/** Project root, derived from this file's location (`<root>/scripts/`). */
export const PROJECT_ROOT = fileURLToPath(new URL('../', import.meta.url));

/** Default live database file. */
export const DEFAULT_DB_PATH = path.join(PROJECT_ROOT, 'data', 'cookella.db');

/** Default directory that receives timestamped backups. */
export const DEFAULT_BACKUP_DIR = path.join(PROJECT_ROOT, 'data', 'backups');

/** Prefix shared by every generated backup filename. */
export const BACKUP_FILENAME_PREFIX = 'cookella-';

/** Suffix shared by every generated backup filename. */
export const BACKUP_FILENAME_SUFFIX = '.db';

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

export type BackupErrorCode =
  | 'BACKUP_SOURCE_NOT_FOUND'
  | 'BACKUP_INTEGRITY_FAILED'
  | 'BACKUP_FAILED';

/** Base class for every error raised by the backup module. */
export class BackupError extends Error {
  readonly code: BackupErrorCode;

  constructor(
    code: BackupErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'BackupError';
    this.code = code;
  }
}

/** Raised when the live database file to back up does not exist. */
export class BackupSourceNotFoundError extends BackupError {
  readonly dbPath: string;

  constructor(params: { dbPath: string }) {
    super(
      'BACKUP_SOURCE_NOT_FOUND',
      `Cannot back up: database file not found at ${params.dbPath}.`,
    );
    this.name = 'BackupSourceNotFoundError';
    this.dbPath = params.dbPath;
  }
}

/** Raised when the produced backup fails SQLite's integrity check. */
export class BackupIntegrityError extends BackupError {
  readonly backupPath: string;
  readonly details: readonly string[];

  constructor(params: { backupPath: string; details: readonly string[] }) {
    super(
      'BACKUP_INTEGRITY_FAILED',
      `Backup at ${params.backupPath} failed the integrity check: ` +
        `${params.details.join('; ') || 'unknown failure'}.`,
    );
    this.name = 'BackupIntegrityError';
    this.backupPath = params.backupPath;
    this.details = [...params.details];
  }
}

/** Raised when SQLite could not produce the backup copy. */
export class BackupFailedError extends BackupError {
  readonly dbPath: string;

  constructor(params: { dbPath: string; cause: unknown }) {
    const reason =
      params.cause instanceof Error ? params.cause.message : String(params.cause);
    super(
      'BACKUP_FAILED',
      `Failed to back up ${params.dbPath}: ${reason}.`,
      { cause: params.cause },
    );
    this.name = 'BackupFailedError';
    this.dbPath = params.dbPath;
  }
}

/** Type guard for any error raised by the backup module. */
export function isBackupError(error: unknown): error is BackupError {
  return error instanceof BackupError;
}

/* -------------------------------------------------------------------------- */
/* Integrity check                                                            */
/* -------------------------------------------------------------------------- */

/** Result of running SQLite's `PRAGMA integrity_check` against a file. */
export interface IntegrityCheckResult {
  /** True only when SQLite returned the single row `ok`. */
  readonly ok: boolean;
  /** Raw result rows; `['ok']` for a healthy database. */
  readonly messages: readonly string[];
}

/**
 * Opens `dbPath` read-only and runs `PRAGMA integrity_check`.
 *
 * Throws the underlying SQLite error when the file cannot be opened or is not
 * a database at all; callers that need to distinguish "corrupt" from other
 * failures should catch and wrap it.
 */
export function checkDatabaseIntegrity(dbPath: string): IntegrityCheckResult {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare('PRAGMA integrity_check').all();
    const messages = rows.map((row) => {
      const value = Object.values(row)[0];
      return String(value);
    });
    const ok = messages.length === 1 && messages[0] === 'ok';
    return { ok, messages };
  } finally {
    db.close();
  }
}

/* -------------------------------------------------------------------------- */
/* Filename and arguments                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Converts an ISO timestamp into a filesystem-safe token, e.g.
 * `2026-12-29T21:57:00.000Z` becomes `2026-12-29T21-57-00-000Z`.
 */
export function timestampToken(date: Date): string {
  return date.toISOString().replace(/[:.]/g, '-');
}

/** Builds the timestamped backup filename for a given clock reading. */
export function backupFilename(date: Date): string {
  return `${BACKUP_FILENAME_PREFIX}${timestampToken(date)}${BACKUP_FILENAME_SUFFIX}`;
}

/* -------------------------------------------------------------------------- */
/* Backup                                                                     */
/* -------------------------------------------------------------------------- */

export interface BackupOptions {
  /** Live database file. Defaults to `data/cookella.db` under the project root. */
  dbPath?: string;
  /** Directory for the snapshot. Defaults to `data/backups/`. */
  backupDir?: string;
  /** Clock used for the filename timestamp. Defaults to `() => new Date()`. */
  now?: () => Date;
}

export interface BackupResult {
  /** Absolute path of the created backup file. */
  readonly backupPath: string;
  /** Basename of the created backup file. */
  readonly filename: string;
  /** ISO timestamp embedded in the filename. */
  readonly createdAt: string;
  /** Size of the backup file in bytes. */
  readonly sizeBytes: number;
  /** Always `'ok'`: a backup that fails the check is deleted and throws. */
  readonly integrity: 'ok';
  /** Source database the snapshot was taken from. */
  readonly sourceDbPath: string;
}

function quoteSqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function resolveUniqueBackupPath(directory: string, baseName: string): string {
  const first = path.join(directory, baseName);
  if (!existsSync(first)) return first;

  const stem = baseName.slice(0, -BACKUP_FILENAME_SUFFIX.length);
  let counter = 1;
  for (;;) {
    const candidate = path.join(
      directory,
      `${stem}-${counter}${BACKUP_FILENAME_SUFFIX}`,
    );
    if (!existsSync(candidate)) return candidate;
    counter += 1;
  }
}

/**
 * Creates a timestamped, integrity-checked copy of the SQLite database.
 *
 * @throws {BackupSourceNotFoundError} when the live database file is missing.
 * @throws {BackupIntegrityError} when the copy fails `PRAGMA integrity_check`.
 * @throws {BackupFailedError} when SQLite cannot write the copy.
 */
export function backupDatabase(options: BackupOptions = {}): BackupResult {
  const dbPath = path.resolve(options.dbPath ?? DEFAULT_DB_PATH);
  const backupDir = path.resolve(options.backupDir ?? DEFAULT_BACKUP_DIR);
  const now = options.now ?? (() => new Date());

  if (!existsSync(dbPath)) {
    throw new BackupSourceNotFoundError({ dbPath });
  }

  mkdirSync(backupDir, { recursive: true });

  const createdAtDate = now();
  const createdAt = createdAtDate.toISOString();
  const backupPath = resolveUniqueBackupPath(
    backupDir,
    backupFilename(createdAtDate),
  );

  // VACUUM INTO produces a consistent, fully-checkpointed single-file copy
  // and takes a snapshot that includes pages still in the write-ahead log.
  let source: DatabaseSync | undefined;
  try {
    source = new DatabaseSync(dbPath, { readOnly: true });
    source.exec(`VACUUM INTO ${quoteSqlString(backupPath)}`);
  } catch (cause) {
    rmSync(backupPath, { force: true });
    throw new BackupFailedError({ dbPath, cause });
  } finally {
    source?.close();
  }

  let integrity: IntegrityCheckResult;
  try {
    integrity = checkDatabaseIntegrity(backupPath);
  } catch (cause) {
    rmSync(backupPath, { force: true });
    const details = [
      cause instanceof Error ? cause.message : String(cause),
    ];
    throw new BackupIntegrityError({ backupPath, details });
  }

  if (!integrity.ok) {
    rmSync(backupPath, { force: true });
    throw new BackupIntegrityError({
      backupPath,
      details: integrity.messages,
    });
  }

  const sizeBytes = statSync(backupPath).size;
  return {
    backupPath,
    filename: path.basename(backupPath),
    createdAt,
    sizeBytes,
    integrity: 'ok',
    sourceDbPath: dbPath,
  };
}

/* -------------------------------------------------------------------------- */
/* CLI                                                                        */
/* -------------------------------------------------------------------------- */

export interface BackupCliOptions {
  dbPath?: string;
  backupDir?: string;
}

/** Parses the backup CLI arguments. Throws a `BackupError` on bad usage. */
export function parseBackupArgs(argv: readonly string[]): BackupCliOptions {
  const parsed: BackupCliOptions = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--db' || arg === '--dir') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new BackupError(
          'BACKUP_FAILED',
          `Missing value for ${arg}. Usage: backup [--db <path>] [--dir <path>]`,
        );
      }
      if (arg === '--db') parsed.dbPath = value;
      else parsed.backupDir = value;
      index += 1;
    } else if (arg !== undefined && arg.startsWith('--db=')) {
      parsed.dbPath = arg.slice('--db='.length);
    } else if (arg !== undefined && arg.startsWith('--dir=')) {
      parsed.backupDir = arg.slice('--dir='.length);
    } else {
      throw new BackupError(
        'BACKUP_FAILED',
        `Unknown argument: ${arg}. Usage: backup [--db <path>] [--dir <path>]`,
      );
    }
  }
  return parsed;
}

/** Runs the backup CLI. Returns the process exit code. */
export function runBackupCli(argv: readonly string[]): number {
  try {
    const args = parseBackupArgs(argv);
    const options: BackupOptions = {};
    if (args.dbPath !== undefined) options.dbPath = args.dbPath;
    if (args.backupDir !== undefined) options.backupDir = args.backupDir;
    const result = backupDatabase(options);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  } catch (error) {
    if (isBackupError(error)) {
      process.stderr.write(`backup failed [${error.code}]: ${error.message}\n`);
    } else {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`backup failed: ${message}\n`);
    }
    return 1;
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  process.exitCode = runBackupCli(process.argv.slice(2));
}
