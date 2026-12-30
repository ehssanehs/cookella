/**
 * Small SQLite helpers shared by the admin repositories.
 *
 * `withSavepoint` gives every multi-statement administrative write all-or-
 * nothing semantics (the config row and its audit entry, a module reorder and
 * its audit entry, ...) and composes safely inside an outer transaction
 * because it uses named savepoints rather than `BEGIN`.
 */
import type { DatabaseSync } from 'node:sqlite';

let savepointCounter = 0;

/** Runs `fn` inside a uniquely named savepoint, rolling back on any throw. */
export function withSavepoint<T>(db: DatabaseSync, fn: () => T): T {
  savepointCounter += 1;
  const name = `cookella_sp_${savepointCounter}`;
  db.exec(`SAVEPOINT ${name}`);
  try {
    const result = fn();
    db.exec(`RELEASE ${name}`);
    return result;
  } catch (error) {
    try {
      db.exec(`ROLLBACK TO ${name}`);
      db.exec(`RELEASE ${name}`);
    } catch {
      // The original error is the useful one; never mask it with a rollback
      // failure.
    }
    throw error;
  }
}

/** Returns the current UTC time as an ISO-8601 string. */
export function isoNow(now: () => Date = () => new Date()): string {
  const value = now();
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

/** True when `value` is a plain object record (not null, not an array). */
export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    !(value instanceof Date)
  );
}
