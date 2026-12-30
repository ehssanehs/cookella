/**
 * SQLite persistence for spam control and moderation quarantine.
 *
 * Owns two tables, created idempotently so the repository works with a fresh
 * database as well as the project's migrated SQLite file:
 *
 *  - `spam_content_log`      — append-only log of every user submission or
 *                              comment inspected by `SpamGuard`. Feeds the
 *                              repeat-submission and posting-velocity checks.
 *  - `moderation_quarantine` — flagged items held for moderator review. Rows
 *                              are never deleted by the gate: flagged content
 *                              stays visible to moderators until one approves
 *                              or rejects it, and the decision (who, when,
 *                              optional note) is recorded on the same row.
 *
 * The repository implements the `SpamStore` contract used by
 * `src/server/domain/security/spam.ts` and adds the moderator-facing query
 * and review operations. It only ever touches the `DatabaseSync` handle it is
 * given; it never opens or closes connections itself.
 */
import type { DatabaseSync } from 'node:sqlite';

import {
  QUARANTINE_STATUSES,
  type QuarantineRecord,
  type QuarantineStatus,
  type SpamContentLogEntry,
  type SpamSignalHit,
  type SpamStore,
  type StoredSpamContentEntry,
} from '../domain/security/spam.ts';

/** Table holding flagged content awaiting or having received review. */
export const MODERATION_QUARANTINE_TABLE = 'moderation_quarantine';

/** Table holding the per-author content log used by spam heuristics. */
export const SPAM_CONTENT_LOG_TABLE = 'spam_content_log';

/** DDL for both tables and their lookup indexes. */
export const MODERATION_DDL = `
CREATE TABLE IF NOT EXISTS ${MODERATION_QUARANTINE_TABLE} (
  id TEXT PRIMARY KEY,
  content_type TEXT NOT NULL,
  content_id TEXT NOT NULL,
  author_id TEXT NOT NULL,
  content_excerpt TEXT NOT NULL,
  content_fingerprint TEXT NOT NULL,
  reasons TEXT NOT NULL,
  signals TEXT NOT NULL,
  score REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'quarantined'
    CHECK (status IN ('quarantined', 'approved', 'rejected')),
  created_at TEXT NOT NULL,
  reviewed_at TEXT,
  reviewed_by TEXT,
  review_note TEXT
);
CREATE INDEX IF NOT EXISTS idx_moderation_quarantine_status
  ON ${MODERATION_QUARANTINE_TABLE} (status, created_at);
CREATE INDEX IF NOT EXISTS idx_moderation_quarantine_author
  ON ${MODERATION_QUARANTINE_TABLE} (author_id, created_at);
CREATE INDEX IF NOT EXISTS idx_moderation_quarantine_content
  ON ${MODERATION_QUARANTINE_TABLE} (content_type, content_id);

CREATE TABLE IF NOT EXISTS ${SPAM_CONTENT_LOG_TABLE} (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  author_id TEXT NOT NULL,
  content_type TEXT NOT NULL,
  content_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  link_count INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_spam_content_log_author_time
  ON ${SPAM_CONTENT_LOG_TABLE} (author_id, created_at);
CREATE INDEX IF NOT EXISTS idx_spam_content_log_fingerprint
  ON ${SPAM_CONTENT_LOG_TABLE} (author_id, content_type, fingerprint, created_at);
`;

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

export type ModerationErrorCode =
  | 'INVALID_QUARANTINE_RECORD'
  | 'QUARANTINE_NOT_FOUND'
  | 'QUARANTINE_ALREADY_REVIEWED'
  | 'INVALID_REVIEW_ACTION'
  | 'MODERATOR_REQUIRED';

/** Typed error for invalid moderation operations. */
export class ModerationError extends Error {
  readonly code: ModerationErrorCode;

  constructor(code: ModerationErrorCode, message: string) {
    super(message);
    this.name = 'ModerationError';
    this.code = code;
  }
}

export function isModerationError(error: unknown): error is ModerationError {
  return error instanceof ModerationError;
}

/* -------------------------------------------------------------------------- */
/* Row mapping                                                                */
/* -------------------------------------------------------------------------- */

interface QuarantineRow {
  id: string;
  content_type: string;
  content_id: string;
  author_id: string;
  content_excerpt: string;
  content_fingerprint: string;
  reasons: string;
  signals: string;
  score: number;
  status: string;
  created_at: string;
  reviewed_at: string | null;
  reviewed_by: string | null;
  review_note: string | null;
}

interface ContentLogRow {
  id: number;
  author_id: string;
  content_type: string;
  content_id: string;
  fingerprint: string;
  link_count: number;
  created_at: string;
}

function isQuarantineStatus(value: unknown): value is QuarantineStatus {
  return typeof value === 'string' && (QUARANTINE_STATUSES as readonly string[]).includes(value);
}

function parseReasons(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
      throw new Error('not a string array');
    }
    return parsed as string[];
  } catch {
    throw new ModerationError(
      'INVALID_QUARANTINE_RECORD',
      'Stored quarantine reasons are not a valid JSON string array.',
    );
  }
}

function parseSignals(raw: string): SpamSignalHit[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error('not an array');
    return parsed as SpamSignalHit[];
  } catch {
    throw new ModerationError(
      'INVALID_QUARANTINE_RECORD',
      'Stored quarantine signals are not valid JSON.',
    );
  }
}

function rowToQuarantine(row: QuarantineRow): QuarantineRecord {
  if (!isQuarantineStatus(row.status)) {
    throw new ModerationError(
      'INVALID_QUARANTINE_RECORD',
      `Stored quarantine status is invalid: ${String(row.status)}.`,
    );
  }
  return {
    id: row.id,
    contentType: row.content_type,
    contentId: row.content_id,
    authorId: row.author_id,
    contentExcerpt: row.content_excerpt,
    contentFingerprint: row.content_fingerprint,
    reasons: parseReasons(row.reasons),
    signals: parseSignals(row.signals),
    score: Number(row.score),
    status: row.status,
    createdAt: row.created_at,
    reviewedAt: row.reviewed_at,
    reviewedBy: row.reviewed_by,
    reviewNote: row.review_note,
  };
}

function rowToContentLog(row: ContentLogRow): StoredSpamContentEntry {
  return {
    id: Number(row.id),
    authorId: row.author_id,
    contentType: row.content_type,
    contentId: row.content_id,
    fingerprint: row.fingerprint,
    linkCount: Number(row.link_count),
    createdAt: row.created_at,
  };
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ModerationError(
      'INVALID_QUARANTINE_RECORD',
      `${label} must be a non-empty string.`,
    );
  }
  return value;
}

/* -------------------------------------------------------------------------- */
/* Query options and results                                                  */
/* -------------------------------------------------------------------------- */

export type QuarantineStatusFilter = QuarantineStatus | 'all';

export interface ModeratorQueueOptions {
  /** Defaults to `'quarantined'` (the pending review queue). */
  status?: QuarantineStatusFilter;
  contentType?: string;
  authorId?: string;
  /** Defaults to 50; clamped to 1..200. */
  limit?: number;
  /** Defaults to 0. */
  offset?: number;
  /** Defaults to `'newest'`. */
  order?: 'newest' | 'oldest';
}

export interface ModeratorQueuePage {
  items: QuarantineRecord[];
  total: number;
  limit: number;
  offset: number;
  status: QuarantineStatusFilter;
}

export interface ReviewQuarantineInput {
  action: 'approve' | 'reject';
  moderatorId: string;
  note?: string | null;
}

export interface ModerationRepositoryOptions {
  /** Injectable clock (epoch ms) used for review timestamps. */
  now?: () => number;
}

const DEFAULT_QUEUE_LIMIT = 50;
const MAX_QUEUE_LIMIT = 200;

/* -------------------------------------------------------------------------- */
/* Repository                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * SQLite-backed moderation repository over an open `node:sqlite` handle.
 * Satisfies `SpamStore` so it can be handed directly to `SpamGuard`.
 */
export class ModerationRepository implements SpamStore {
  private readonly db: DatabaseSync;
  private readonly now: () => number;

  constructor(db: DatabaseSync, options: ModerationRepositoryOptions = {}) {
    this.db = db;
    this.now = options.now ?? Date.now;
    this.db.exec(MODERATION_DDL);
  }

  /* ---------------------------- SpamStore -------------------------------- */

  /** Appends one logged content fingerprint for an author. */
  recordContent(entry: SpamContentLogEntry): void {
    if (entry === null || typeof entry !== 'object') {
      throw new TypeError('Content log entry must be an object.');
    }
    if (
      typeof entry.authorId !== 'string' ||
      typeof entry.contentType !== 'string' ||
      typeof entry.contentId !== 'string' ||
      typeof entry.fingerprint !== 'string' ||
      typeof entry.createdAt !== 'string' ||
      typeof entry.linkCount !== 'number'
    ) {
      throw new TypeError('Content log entry has missing or invalid fields.');
    }
    this.db
      .prepare(
        `INSERT INTO ${SPAM_CONTENT_LOG_TABLE}
          (author_id, content_type, content_id, fingerprint, link_count, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.authorId,
        entry.contentType,
        entry.contentId,
        entry.fingerprint,
        entry.linkCount,
        entry.createdAt,
      );
  }

  /** Returns an author's logged content with `created_at >= sinceIso`, oldest first. */
  listContentSince(authorId: string, sinceIso: string): StoredSpamContentEntry[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM ${SPAM_CONTENT_LOG_TABLE}
         WHERE author_id = ? AND created_at >= ?
         ORDER BY created_at ASC, id ASC`,
      )
      .all(authorId, sinceIso) as unknown as ContentLogRow[];
    return rows.map(rowToContentLog);
  }

  /** Inserts a quarantine record produced by `SpamGuard`. */
  insertQuarantine(record: QuarantineRecord): void {
    if (record === null || typeof record !== 'object') {
      throw new ModerationError(
        'INVALID_QUARANTINE_RECORD',
        'Quarantine record must be an object.',
      );
    }
    const id = requireString(record.id, 'id');
    const contentType = requireString(record.contentType, 'contentType');
    const contentId = requireString(record.contentId, 'contentId');
    const authorId = requireString(record.authorId, 'authorId');
    if (typeof record.contentExcerpt !== 'string') {
      throw new ModerationError('INVALID_QUARANTINE_RECORD', 'contentExcerpt must be a string.');
    }
    if (typeof record.contentFingerprint !== 'string') {
      throw new ModerationError(
        'INVALID_QUARANTINE_RECORD',
        'contentFingerprint must be a string.',
      );
    }
    if (!Array.isArray(record.reasons) || record.reasons.some((r) => typeof r !== 'string')) {
      throw new ModerationError(
        'INVALID_QUARANTINE_RECORD',
        'reasons must be an array of strings.',
      );
    }
    if (!Array.isArray(record.signals)) {
      throw new ModerationError('INVALID_QUARANTINE_RECORD', 'signals must be an array.');
    }
    if (typeof record.score !== 'number' || !Number.isFinite(record.score)) {
      throw new ModerationError('INVALID_QUARANTINE_RECORD', 'score must be a finite number.');
    }
    if (!isQuarantineStatus(record.status)) {
      throw new ModerationError(
        'INVALID_QUARANTINE_RECORD',
        `Invalid quarantine status: ${String(record.status)}.`,
      );
    }
    requireString(record.createdAt, 'createdAt');

    this.db
      .prepare(
        `INSERT INTO ${MODERATION_QUARANTINE_TABLE} (
          id, content_type, content_id, author_id, content_excerpt,
          content_fingerprint, reasons, signals, score, status, created_at,
          reviewed_at, reviewed_by, review_note
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        contentType,
        contentId,
        authorId,
        record.contentExcerpt,
        record.contentFingerprint,
        JSON.stringify(record.reasons),
        JSON.stringify(record.signals),
        record.score,
        record.status,
        record.createdAt,
        record.reviewedAt,
        record.reviewedBy,
        record.reviewNote,
      );
  }

  /* ------------------------- Moderator queries --------------------------- */

  /** Returns one quarantine record by id, or `null`. */
  findById(id: string): QuarantineRecord | null {
    if (typeof id !== 'string' || id === '') return null;
    const row = this.db
      .prepare(`SELECT * FROM ${MODERATION_QUARANTINE_TABLE} WHERE id = ?`)
      .get(id) as QuarantineRow | undefined;
    return row === undefined ? null : rowToQuarantine(row);
  }

  /**
   * Moderator review queue. By default lists every pending (`quarantined`)
   * item, newest first; pass `status: 'all'` to include reviewed items.
   */
  listForModerators(options: ModeratorQueueOptions = {}): ModeratorQueuePage {
    const status = options.status ?? 'quarantined';
    if (status !== 'all' && !isQuarantineStatus(status)) {
      throw new ModerationError(
        'INVALID_QUARANTINE_RECORD',
        `Invalid status filter: ${String(status)}.`,
      );
    }

    let limit = options.limit ?? DEFAULT_QUEUE_LIMIT;
    if (!Number.isFinite(limit) || limit < 1) limit = DEFAULT_QUEUE_LIMIT;
    limit = Math.min(Math.floor(limit), MAX_QUEUE_LIMIT);
    let offset = options.offset ?? 0;
    if (!Number.isFinite(offset) || offset < 0) offset = 0;
    offset = Math.floor(offset);

    const where: string[] = [];
    const params: Array<string | number> = [];
    if (status !== 'all') {
      where.push('status = ?');
      params.push(status);
    }
    if (typeof options.contentType === 'string' && options.contentType !== '') {
      where.push('content_type = ?');
      params.push(options.contentType);
    }
    if (typeof options.authorId === 'string' && options.authorId !== '') {
      where.push('author_id = ?');
      params.push(options.authorId);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const direction = options.order === 'oldest' ? 'ASC' : 'DESC';

    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS total FROM ${MODERATION_QUARANTINE_TABLE} ${whereSql}`)
      .get(...params) as { total: number } | undefined;
    const total = Number(totalRow?.total ?? 0);

    const rows = this.db
      .prepare(
        `SELECT * FROM ${MODERATION_QUARANTINE_TABLE}
         ${whereSql}
         ORDER BY created_at ${direction}, id ${direction}
         LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as unknown as QuarantineRow[];

    return {
      items: rows.map(rowToQuarantine),
      total,
      limit,
      offset,
      status,
    };
  }

  /**
   * Approves or rejects a pending quarantine item. Only a `quarantined` row
   * can be reviewed; a second review throws `QUARANTINE_ALREADY_REVIEWED`.
   */
  reviewQuarantine(id: string, input: ReviewQuarantineInput): QuarantineRecord {
    if (input === null || typeof input !== 'object') {
      throw new ModerationError('INVALID_REVIEW_ACTION', 'Review input must be an object.');
    }
    const action = input.action;
    if (action !== 'approve' && action !== 'reject') {
      throw new ModerationError(
        'INVALID_REVIEW_ACTION',
        `Review action must be 'approve' or 'reject', got ${String(action)}.`,
      );
    }
    if (typeof input.moderatorId !== 'string' || input.moderatorId.trim() === '') {
      throw new ModerationError('MODERATOR_REQUIRED', 'A moderatorId is required to review.');
    }
    if (typeof id !== 'string' || id === '') {
      throw new ModerationError('QUARANTINE_NOT_FOUND', 'A quarantine id is required.');
    }

    const existing = this.findById(id);
    if (existing === null) {
      throw new ModerationError('QUARANTINE_NOT_FOUND', `Quarantine item ${id} does not exist.`);
    }
    if (existing.status !== 'quarantined') {
      throw new ModerationError(
        'QUARANTINE_ALREADY_REVIEWED',
        `Quarantine item ${id} was already ${existing.status}.`,
      );
    }

    const reviewedAt = new Date(this.now()).toISOString();
    const nextStatus: QuarantineStatus = action === 'approve' ? 'approved' : 'rejected';
    const note =
      typeof input.note === 'string' && input.note.trim() !== '' ? input.note.trim() : null;

    const result = this.db
      .prepare(
        `UPDATE ${MODERATION_QUARANTINE_TABLE}
         SET status = ?, reviewed_at = ?, reviewed_by = ?, review_note = ?
         WHERE id = ? AND status = 'quarantined'`,
      )
      .run(nextStatus, reviewedAt, input.moderatorId.trim(), note, id);

    if (Number(result.changes) !== 1) {
      throw new ModerationError(
        'QUARANTINE_ALREADY_REVIEWED',
        `Quarantine item ${id} was reviewed concurrently.`,
      );
    }

    const updated = this.findById(id);
    if (updated === null) {
      throw new ModerationError('QUARANTINE_NOT_FOUND', `Quarantine item ${id} disappeared.`);
    }
    return updated;
  }

  /** Counts quarantine records in each status. */
  countByStatus(): Record<QuarantineStatus, number> {
    const counts: Record<QuarantineStatus, number> = {
      quarantined: 0,
      approved: 0,
      rejected: 0,
    };
    const rows = this.db
      .prepare(
        `SELECT status, COUNT(*) AS total FROM ${MODERATION_QUARANTINE_TABLE} GROUP BY status`,
      )
      .all() as unknown as Array<{ status: string; total: number }>;
    for (const row of rows) {
      if (isQuarantineStatus(row.status)) counts[row.status] = Number(row.total);
    }
    return counts;
  }
}
