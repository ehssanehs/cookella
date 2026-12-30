#!/usr/bin/env node
/**
 * Cookella database restore.
 *
 * Replaces the live SQLite database with a previously created backup, but
 * only after the backup has been proven to be a complete, healthy Cookella
 * database. On any failure the live database is left byte-for-byte untouched.
 *
 * Guarantees:
 *  - The backup file must exist, be non-empty, and pass SQLite's
 *    `PRAGMA integrity_check`; otherwise a typed `RestoreBackupNotFoundError`
 *    or `RestoreBackupCorruptError` is thrown before the live database is
 *    touched.
 *  - The backup is copied to a temporary file in the live database's own
 *    directory, the copy is integrity-checked again (catching a backup that
 *    changed between check and copy), and only then atomically renamed over
 *    the live database. A crash or error during staging leaves the live
 *    database in place.
 *  - Stale `-wal`, `-shm` and `-journal` sidecars belonging to the replaced
 *    database are removed after the swap so no old log can be replayed onto
 *    the restored file.
 *  - Callers must close any open connections to the live database before
 *    restoring; open handles keep pointing at the replaced file.
 *
 * This module uses only Node built-ins (`node:sqlite`, `node:fs`, `node:path`,
 * `node:crypto`, `node:url`). It opens no sockets and makes no requests.
 *
 * CLI:
 *   node scripts/restore.ts <backup-file> [--db <path>]
 *   node scripts/restore.ts --backup <backup-file> [--db <path>]
 *
 * Defaults: `data/cookella.db` under the project root as the live database.
 * Prints a JSON report on stdout and exits 0 on success, 1 on failure.
 */
import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_DB_PATH,
  checkDatabaseIntegrity,
} from './backup.ts';

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

export type RestoreErrorCode =
  | 'RESTORE_BACKUP_NOT_FOUND'
  | 'RESTORE_BACKUP_CORRUPT'
  | 'RESTORE_FAILED';

/** Base class for every error raised by the restore module. */
export class RestoreError extends Error {
  readonly code: RestoreErrorCode;

  constructor(
    code: RestoreErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'RestoreError';
    this.code = code;
  }
}

/** Raised when the backup file does not exist or is not a regular file. */
export class RestoreBackupNotFoundError extends RestoreError {
  readonly backupPath: string;

  constructor(params: { backupPath: string }) {
    super(
      'RESTORE_BACKUP_NOT_FOUND',
      `Cannot restore: backup file not found at ${params.backupPath || '(empty path)'}.`,
    );
    this.name = 'RestoreBackupNotFoundError';
    this.backupPath = params.backupPath;
  }
}

/** Raised when the backup file is empty, unreadable as SQLite, or fails the integrity check. */
export class RestoreBackupCorruptError extends RestoreError {
  readonly backupPath: string;
  readonly details: readonly string[];

  constructor(params: { backupPath: string; details: readonly string[] }) {
    super(
      'RESTORE_BACKUP_CORRUPT',
      `Cannot restore: backup at ${params.backupPath} is corrupt or unusable: ` +
        `${params.details.join('; ') || 'unknown failure'}. ` +
        'The live database was not modified.',
    );
    this.name = 'RestoreBackupCorruptError';
    this.backupPath = params.backupPath;
    this.details = [...params.details];
  }
}

/** Raised when staging or swapping the verified backup over the live file fails. */
export class RestoreFailedError extends RestoreError {
  readonly dbPath: string;
  readonly backupPath: string;

  constructor(params: { dbPath: string; backupPath: string; cause: unknown }) {
    const reason =
      params.cause instanceof Error ? params.cause.message : String(params.cause);
    super(
      'RESTORE_FAILED',
      `Failed to restore ${params.backupPath} over ${params.dbPath}: ${reason}.`,
      { cause: params.cause },
    );
    this.name = 'RestoreFailedError';
    this.dbPath = params.dbPath;
    this.backupPath = params.backupPath;
  }
}

/** Type guard for any error raised by the restore module. */
export function isRestoreError(error: unknown): error is RestoreError {
  return error instanceof RestoreError;
}

/* -------------------------------------------------------------------------- */
/* Restore                                                                    */
/* -------------------------------------------------------------------------- */

/** Sidecar files that must not survive a restore of the main database file. */
export const SQLITE_SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'] as const;

export interface RestoreOptions {
  /** Backup file produced by the backup script. Required. */
  backupPath: string;
  /** Live database file to replace. Defaults to `data/cookella.db`. */
  dbPath?: string;
  /** Clock used for the report timestamp. Defaults to `() => new Date()`. */
  now?: () => Date;
}

export interface RestoreResult {
  /** Absolute path of the backup that was restored. */
  readonly backupPath: string;
  /** Absolute path of the live database that was replaced. */
  readonly dbPath: string;
  /** Size of the restored database file in bytes. */
  readonly sizeBytes: number;
  /** Always `'ok'`. */
  readonly integrity: 'ok';
  /** ISO timestamp of the completed restore. */
  readonly restoredAt: string;
  /** Sidecar files of the previous database that were removed. */
  readonly removedSidecars: readonly string[];
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Verifies a candidate backup file and throws the appropriate typed error.
 * Never touches the live database.
 */
function assertHealthyBackup(backupPath: string): number {
  let info;
  try {
    info = statSync(backupPath);
  } catch {
    throw new RestoreBackupNotFoundError({ backupPath });
  }
  if (!info.isFile()) {
    throw new RestoreBackupNotFoundError({ backupPath });
  }
  if (info.size === 0) {
    throw new RestoreBackupCorruptError({
      backupPath,
      details: ['backup file is empty'],
    });
  }

  let integrity;
  try {
    integrity = checkDatabaseIntegrity(backupPath);
  } catch (error) {
    throw new RestoreBackupCorruptError({
      backupPath,
      details: [describeError(error)],
    });
  }
  if (!integrity.ok) {
    throw new RestoreBackupCorruptError({
      backupPath,
      details: integrity.messages,
    });
  }
  return info.size;
}

/**
 * Restores `backupPath` over the live database at `dbPath`.
 *
 * The live database is replaced atomically only after the backup passed the
 * integrity check twice. Any error raised before the final rename leaves the
 * live database untouched.
 *
 * @throws {RestoreBackupNotFoundError} when the backup file is missing.
 * @throws {RestoreBackupCorruptError} when the backup is empty or corrupt.
 * @throws {RestoreFailedError} when staging or swapping the file fails.
 */
export function restoreDatabase(options: RestoreOptions): RestoreResult {
  const rawBackupPath = options.backupPath;
  if (typeof rawBackupPath !== 'string' || rawBackupPath.trim() === '') {
    throw new RestoreBackupNotFoundError({ backupPath: '' });
  }

  const backupPath = path.resolve(rawBackupPath);
  const dbPath = path.resolve(options.dbPath ?? DEFAULT_DB_PATH);
  const now = options.now ?? (() => new Date());

  const sizeBytes = assertHealthyBackup(backupPath);

  const targetDir = path.dirname(dbPath);
  mkdirSync(targetDir, { recursive: true });

  // Stage the copy beside the live database so the final rename stays on one
  // filesystem and is therefore atomic.
  const tempPath = path.join(
    targetDir,
    `.${path.basename(dbPath)}.restore-${randomUUID()}.tmp`,
  );

  try {
    copyFileSync(backupPath, tempPath);
  } catch (cause) {
    rmSync(tempPath, { force: true });
    throw new RestoreFailedError({ dbPath, backupPath, cause });
  }

  // Re-check the staged copy: guards against the backup changing between the
  // first check and the copy, and against a short write.
  try {
    const staged = checkDatabaseIntegrity(tempPath);
    if (!staged.ok) {
      throw new RestoreBackupCorruptError({
        backupPath,
        details: staged.messages,
      });
    }
  } catch (error) {
    rmSync(tempPath, { force: true });
    if (isRestoreError(error)) throw error;
    throw new RestoreBackupCorruptError({
      backupPath,
      details: [describeError(error)],
    });
  }

  try {
    renameSync(tempPath, dbPath);
  } catch (cause) {
    rmSync(tempPath, { force: true });
    throw new RestoreFailedError({ dbPath, backupPath, cause });
  }

  const removedSidecars: string[] = [];
  try {
    for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
      const sidecar = `${dbPath}${suffix}`;
      rmSync(sidecar, { force: true });
      removedSidecars.push(sidecar);
    }
  } catch (cause) {
    throw new RestoreFailedError({ dbPath, backupPath, cause });
  }

  return {
    backupPath,
    dbPath,
    sizeBytes,
    integrity: 'ok',
    restoredAt: now().toISOString(),
    removedSidecars,
  };
}

/* -------------------------------------------------------------------------- */
/* CLI                                                                        */
/* -------------------------------------------------------------------------- */

export interface RestoreCliOptions {
  backupPath: string;
  dbPath?: string;
}

/** Parses the restore CLI arguments. Throws a `RestoreError` on bad usage. */
export function parseRestoreArgs(argv: readonly string[]): RestoreCliOptions {
  let backupPath: string | undefined;
  let dbPath: string | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--backup' || arg === '--db') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new RestoreFailedError({
          dbPath: dbPath ?? DEFAULT_DB_PATH,
          backupPath: backupPath ?? '',
          cause: new Error(
            `Missing value for ${arg}. Usage: restore <backup-file> [--db <path>]`,
          ),
        });
      }
      if (arg === '--backup') backupPath = value;
      else dbPath = value;
      index += 1;
    } else if (arg !== undefined && arg.startsWith('--backup=')) {
      backupPath = arg.slice('--backup='.length);
    } else if (arg !== undefined && arg.startsWith('--db=')) {
      dbPath = arg.slice('--db='.length);
    } else if (arg !== undefined && !arg.startsWith('--') && backupPath === undefined) {
      backupPath = arg;
    } else {
      throw new RestoreFailedError({
        dbPath: dbPath ?? DEFAULT_DB_PATH,
        backupPath: backupPath ?? '',
        cause: new Error(
          `Unknown argument: ${arg}. Usage: restore <backup-file> [--db <path>]`,
        ),
      });
    }
  }

  if (backupPath === undefined || backupPath.trim() === '') {
    throw new RestoreBackupNotFoundError({ backupPath: backupPath ?? '' });
  }

  const parsed: RestoreCliOptions = { backupPath };
  if (dbPath !== undefined) parsed.dbPath = dbPath;
  return parsed;
}

/** Runs the restore CLI. Returns the process exit code. */
export function runRestoreCli(argv: readonly string[]): number {
  try {
    const args = parseRestoreArgs(argv);
    const options: RestoreOptions = { backupPath: args.backupPath };
    if (args.dbPath !== undefined) options.dbPath = args.dbPath;
    const result = restoreDatabase(options);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  } catch (error) {
    if (isRestoreError(error)) {
      process.stderr.write(
        `restore failed [${error.code}]: ${error.message}\n`,
      );
    } else {
      process.stderr.write(`restore failed: ${describeError(error)}\n`);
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
  process.exitCode = runRestoreCli(process.argv.slice(2));
}
