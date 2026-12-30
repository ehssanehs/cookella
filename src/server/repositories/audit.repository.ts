/**
 * Audit trail for privileged admin actions (PRD section 23.1).
 *
 * Backs the `audit_log` table created by migration 0007 and, for databases
 * that have not run that migration, creates the same table idempotently. Each
 * admin repository appends one row inside the same savepoint as the change it
 * describes, so a failed write never leaves an orphan audit entry and a
 * successful write is always traceable (actor, action, entity, before/after
 * snapshots, timestamp).
 */
import type { DatabaseSync } from 'node:sqlite';

import { isoNow } from './sql-utils.ts';

export const AUDIT_LOG_TABLE = 'audit_log';

/** Idempotent DDL matching migration 0007. */
export const AUDIT_LOG_DDL = `
CREATE TABLE IF NOT EXISTS ${AUDIT_LOG_TABLE} (
  id INTEGER PRIMARY KEY,
  actor_id INTEGER,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT,
  before_state TEXT,
  after_state TEXT,
  ip_address TEXT,
  user_agent TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_audit_log_actor_id ON ${AUDIT_LOG_TABLE} (actor_id);
CREATE INDEX IF NOT EXISTS idx_audit_log_entity ON ${AUDIT_LOG_TABLE} (entity_type, entity_id);
CREATE INDEX IF NOT EXISTS idx_audit_log_created_at ON ${AUDIT_LOG_TABLE} (created_at);
`;

export interface AuditLogEntryInput {
  readonly actorId: number | null;
  readonly action: string;
  readonly entityType: string;
  readonly entityId?: string | number | null;
  readonly beforeState?: unknown;
  readonly afterState?: unknown;
  readonly ipAddress?: string | null;
  readonly userAgent?: string | null;
  readonly createdAt?: string;
}

export interface AuditLogEntry {
  readonly id: number;
  readonly actorId: number | null;
  readonly action: string;
  readonly entityType: string;
  readonly entityId: string | null;
  readonly beforeState: unknown;
  readonly afterState: unknown;
  readonly createdAt: string;
}

export interface AuditLogFilter {
  readonly actorId?: number;
  readonly action?: string;
  readonly entityType?: string;
  readonly entityId?: string;
  readonly limit?: number;
}

interface AuditLogRow {
  id: number;
  actor_id: number | null;
  action: string;
  entity_type: string;
  entity_id: string | null;
  before_state: string | null;
  after_state: string | null;
  created_at: string;
}

function parseSnapshot(raw: string | null): unknown {
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function serializeSnapshot(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

function rowToEntry(row: AuditLogRow): AuditLogEntry {
  return {
    id: Number(row.id),
    actorId: row.actor_id === null ? null : Number(row.actor_id),
    action: String(row.action),
    entityType: String(row.entity_type),
    entityId: row.entity_id === null ? null : String(row.entity_id),
    beforeState: parseSnapshot(row.before_state),
    afterState: parseSnapshot(row.after_state),
    createdAt: String(row.created_at),
  };
}

/** Ensures the `audit_log` table exists on the supplied connection. */
export function ensureAuditLogTable(db: DatabaseSync): void {
  db.exec(AUDIT_LOG_DDL);
}

/** Appends one audit row and returns its row id. */
export function appendAuditLog(
  db: DatabaseSync,
  entry: AuditLogEntryInput,
  now: () => Date = () => new Date(),
): number {
  const result = db
    .prepare(
      `INSERT INTO ${AUDIT_LOG_TABLE}
         (actor_id, action, entity_type, entity_id, before_state, after_state,
          ip_address, user_agent, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      entry.actorId,
      entry.action,
      entry.entityType,
      entry.entityId === undefined || entry.entityId === null
        ? null
        : String(entry.entityId),
      serializeSnapshot(entry.beforeState),
      serializeSnapshot(entry.afterState),
      entry.ipAddress ?? null,
      entry.userAgent ?? null,
      entry.createdAt ?? isoNow(now),
    );
  return Number(result.lastInsertRowid);
}

/** Lists audit entries newest first, optionally filtered. */
export function listAuditLog(
  db: DatabaseSync,
  filter: AuditLogFilter = {},
): AuditLogEntry[] {
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (filter.actorId !== undefined) {
    clauses.push('actor_id = ?');
    params.push(filter.actorId);
  }
  if (filter.action !== undefined) {
    clauses.push('action = ?');
    params.push(filter.action);
  }
  if (filter.entityType !== undefined) {
    clauses.push('entity_type = ?');
    params.push(filter.entityType);
  }
  if (filter.entityId !== undefined) {
    clauses.push('entity_id = ?');
    params.push(filter.entityId);
  }
  const where = clauses.length === 0 ? '' : `WHERE ${clauses.join(' AND ')}`;
  const rawLimit = filter.limit === undefined ? 100 : Math.floor(filter.limit);
  const limit = Number.isFinite(rawLimit)
    ? Math.min(Math.max(rawLimit, 1), 500)
    : 100;
  const rows = db
    .prepare(
      `SELECT id, actor_id, action, entity_type, entity_id, before_state,
              after_state, created_at
         FROM ${AUDIT_LOG_TABLE}
         ${where}
        ORDER BY id DESC
        LIMIT ?`,
    )
    .all(...params, limit) as unknown as AuditLogRow[];
  return rows.map(rowToEntry);
}
