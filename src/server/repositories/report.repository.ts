/**
 * Unified reporting and moderation-queue persistence (PRD sections 16, 19,
 * 20 and 21).
 *
 * Owns the canonical `reports` table declared by migration 0003 and extends
 * it idempotently with the columns the moderation queue needs (severity,
 * collapsed duplicate counter, resolution action, escalation flag and update
 * timestamp). The extension uses `ALTER TABLE ... ADD COLUMN` guarded by
 * `PRAGMA table_info`, so databases migrated before this module existed keep
 * their data and fresh databases work without a new migration file.
 *
 * Responsibilities:
 *  - creating reports for every supported target type (recipe, review,
 *    comment, submission, user, collection) with a reason category, optional
 *    detail text and a severity derived from the reason,
 *  - collapsing duplicate reports filed by the same reporter on the same
 *    target into one row with an incremented `report_count`,
 *  - listing the moderator queue ordered by severity (critical first) and
 *    then age (oldest first), with status/target/reason/severity/reporter
 *    filters and pagination,
 *  - hiding a reported target: records it in `moderation_hidden_content` and
 *    updates the canonical row (recipe archived + soft-deleted, review
 *    hidden, comment deleted, submission archived, user suspended, collection
 *    made private) so every existing public query stops returning it,
 *  - public and moderator listings over the same targets so hidden content
 *    disappears from public queries while moderators still see it.
 *
 * The repository only ever touches the `DatabaseSync` handle it is given.
 */
import type { DatabaseSync } from 'node:sqlite';

import { isoNow, isPlainObject, withSavepoint } from './sql-utils.ts';

export const REPORTS_TABLE = 'reports';
export const MODERATION_HIDDEN_CONTENT_TABLE = 'moderation_hidden_content';

/* -------------------------------------------------------------------------- */
/* Enumerations                                                               */
/* -------------------------------------------------------------------------- */

export const REPORT_TARGET_TYPES = [
  'recipe',
  'review',
  'comment',
  'submission',
  'user',
  'collection',
] as const;
export type ReportTargetType = (typeof REPORT_TARGET_TYPES)[number];

export const REPORT_REASONS = [
  'wrong_instructions',
  'missing_ingredient',
  'spam',
  'abuse',
  'copyright',
  'safety',
  'inaccurate_allergen',
  'other',
] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

export const REPORT_SEVERITIES = ['low', 'medium', 'high', 'critical'] as const;
export type ReportSeverity = (typeof REPORT_SEVERITIES)[number];

export const SEVERITY_RANK: Readonly<Record<ReportSeverity, number>> = Object.freeze({
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
});

export const REPORT_STATUSES = ['open', 'reviewing', 'resolved', 'dismissed'] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];

export const REPORT_QUEUE_STATUS_FILTERS = [
  'active',
  'open',
  'reviewing',
  'resolved',
  'dismissed',
  'all',
] as const;
export type ReportQueueStatusFilter = (typeof REPORT_QUEUE_STATUS_FILTERS)[number];

export const RESOLUTION_ACTIONS = [
  'dismiss',
  'hide_content',
  'warn_user',
  'escalate',
] as const;
export type ResolutionAction = (typeof RESOLUTION_ACTIONS)[number];

export const MAX_REPORT_DETAILS_LENGTH = 2000;
export const MAX_RESOLUTION_NOTE_LENGTH = 2000;

/** Severity assigned to a freshly filed report based on its reason category. */
export function severityForReason(reason: ReportReason): ReportSeverity {
  switch (reason) {
    case 'safety':
      return 'critical';
    case 'inaccurate_allergen':
    case 'abuse':
    case 'copyright':
      return 'high';
    case 'wrong_instructions':
    case 'missing_ingredient':
      return 'medium';
    case 'spam':
    case 'other':
    default:
      return 'low';
  }
}

/** Returns the more severe of two severities. */
export function maxSeverity(a: ReportSeverity, b: ReportSeverity): ReportSeverity {
  return SEVERITY_RANK[a] >= SEVERITY_RANK[b] ? a : b;
}

export function isReportTargetType(value: unknown): value is ReportTargetType {
  return typeof value === 'string' && (REPORT_TARGET_TYPES as readonly string[]).includes(value);
}

export function isReportReason(value: unknown): value is ReportReason {
  return typeof value === 'string' && (REPORT_REASONS as readonly string[]).includes(value);
}

export function isReportSeverity(value: unknown): value is ReportSeverity {
  return typeof value === 'string' && (REPORT_SEVERITIES as readonly string[]).includes(value);
}

export function isReportStatus(value: unknown): value is ReportStatus {
  return typeof value === 'string' && (REPORT_STATUSES as readonly string[]).includes(value);
}

export function isReportQueueStatusFilter(value: unknown): value is ReportQueueStatusFilter {
  return (
    typeof value === 'string' &&
    (REPORT_QUEUE_STATUS_FILTERS as readonly string[]).includes(value)
  );
}

export function isResolutionAction(value: unknown): value is ResolutionAction {
  return typeof value === 'string' && (RESOLUTION_ACTIONS as readonly string[]).includes(value);
}

/* -------------------------------------------------------------------------- */
/* Schema                                                                     */
/* -------------------------------------------------------------------------- */

/** Base DDL mirroring migration 0003 for databases created from a bare handle. */
export const REPORTS_BASE_DDL = `
CREATE TABLE IF NOT EXISTS ${REPORTS_TABLE} (
  id INTEGER PRIMARY KEY,
  reporter_id INTEGER REFERENCES users (id) ON DELETE SET NULL,
  target_type TEXT NOT NULL
    CHECK (target_type IN ('recipe', 'review', 'comment', 'submission', 'user', 'collection')),
  target_id INTEGER NOT NULL,
  reason TEXT NOT NULL
    CHECK (reason IN ('wrong_instructions', 'missing_ingredient', 'spam', 'abuse',
                      'copyright', 'safety', 'inaccurate_allergen', 'other')),
  details TEXT,
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'reviewing', 'resolved', 'dismissed')),
  resolution_note TEXT,
  handled_by INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_reports_target ON ${REPORTS_TABLE} (target_type, target_id);
CREATE INDEX IF NOT EXISTS idx_reports_status ON ${REPORTS_TABLE} (status);
CREATE INDEX IF NOT EXISTS idx_reports_reporter_id ON ${REPORTS_TABLE} (reporter_id);
`;

/** Columns added to `reports` beyond migration 0003. */
const REPORT_EXTENSION_COLUMNS: ReadonlyArray<{ name: string; ddl: string }> = [
  { name: 'severity', ddl: "severity TEXT NOT NULL DEFAULT 'low'" },
  { name: 'report_count', ddl: 'report_count INTEGER NOT NULL DEFAULT 1' },
  { name: 'resolution_action', ddl: 'resolution_action TEXT' },
  { name: 'escalated', ddl: 'escalated INTEGER NOT NULL DEFAULT 0' },
  { name: 'updated_at', ddl: 'updated_at TEXT' },
];

/** DDL for the hidden-content marker table. */
export const MODERATION_HIDDEN_DDL = `
CREATE TABLE IF NOT EXISTS ${MODERATION_HIDDEN_CONTENT_TABLE} (
  target_type TEXT NOT NULL
    CHECK (target_type IN ('recipe', 'review', 'comment', 'submission', 'user', 'collection')),
  target_id INTEGER NOT NULL,
  report_id INTEGER,
  hidden_by INTEGER,
  reason TEXT,
  hidden_at TEXT NOT NULL,
  PRIMARY KEY (target_type, target_id)
);
CREATE INDEX IF NOT EXISTS idx_moderation_hidden_report
  ON ${MODERATION_HIDDEN_CONTENT_TABLE} (report_id);
`;

/** Idempotently creates/extends the reporting schema on a connection. */
export function ensureReportingSchema(db: DatabaseSync): void {
  db.exec(REPORTS_BASE_DDL);
  const columns = db.prepare(`PRAGMA table_info(${REPORTS_TABLE})`).all() as unknown as Array<{
    name: string;
  }>;
  const existing = new Set(columns.map((column) => String(column.name)));
  for (const column of REPORT_EXTENSION_COLUMNS) {
    if (!existing.has(column.name)) {
      db.exec(`ALTER TABLE ${REPORTS_TABLE} ADD COLUMN ${column.ddl}`);
    }
  }
  db.exec(MODERATION_HIDDEN_DDL);
}

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

export type ReportErrorCode =
  | 'INVALID_REPORT'
  | 'INVALID_TARGET_TYPE'
  | 'INVALID_TARGET_ID'
  | 'INVALID_REASON'
  | 'INVALID_DETAILS'
  | 'INVALID_FILTER'
  | 'INVALID_ACTION'
  | 'INVALID_NOTE'
  | 'INVALID_REPORTER'
  | 'REPORT_NOT_FOUND'
  | 'REPORT_ALREADY_RESOLVED'
  | 'TARGET_NOT_FOUND'
  | 'TARGET_OWNER_NOT_FOUND';

/** Typed error raised for invalid report operations. */
export class ReportError extends Error {
  readonly code: ReportErrorCode;

  constructor(code: ReportErrorCode, message: string) {
    super(message);
    this.name = 'ReportError';
    this.code = code;
  }
}

export function isReportError(error: unknown): error is ReportError {
  return error instanceof ReportError;
}

/* -------------------------------------------------------------------------- */
/* Records                                                                    */
/* -------------------------------------------------------------------------- */

export interface ReportRecord {
  readonly id: number;
  readonly reporterId: number | null;
  readonly targetType: ReportTargetType;
  readonly targetId: number;
  readonly reason: ReportReason;
  readonly details: string | null;
  readonly severity: ReportSeverity;
  readonly status: ReportStatus;
  readonly reportCount: number;
  readonly escalated: boolean;
  readonly resolutionAction: ResolutionAction | null;
  readonly resolutionNote: string | null;
  readonly handledBy: number | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly resolvedAt: string | null;
}

export interface CreateReportInput {
  readonly reporterId: number;
  readonly targetType: ReportTargetType;
  readonly targetId: number;
  readonly reason: ReportReason;
  readonly details?: string | null;
}

export interface CreateReportOutcome {
  readonly report: ReportRecord;
  /** True when the report was merged into an existing reporter+target row. */
  readonly collapsed: boolean;
}

export interface ReportQueueOptions {
  /** Defaults to `'active'` (open + reviewing). */
  readonly status?: ReportQueueStatusFilter;
  readonly targetType?: ReportTargetType;
  readonly targetId?: number;
  readonly reason?: ReportReason;
  readonly severity?: ReportSeverity;
  readonly minSeverity?: ReportSeverity;
  readonly reporterId?: number;
  readonly escalated?: boolean;
  /** Defaults to 50; clamped to 1..200. */
  readonly limit?: number;
  /** Defaults to 0. */
  readonly offset?: number;
}

export interface ReportQueuePage {
  readonly items: ReportRecord[];
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
  readonly status: ReportQueueStatusFilter;
}

export interface ApplyResolutionInput {
  readonly reportId: number;
  readonly status: ReportStatus;
  readonly severity: ReportSeverity;
  readonly resolutionAction: ResolutionAction;
  readonly handledBy: number;
  readonly note: string | null;
  readonly escalated: boolean;
  readonly resolvedAt: string | null;
  readonly updatedAt: string;
}

export interface TargetInfo {
  readonly exists: boolean;
  readonly targetType: ReportTargetType;
  readonly targetId: number;
  readonly table: string | null;
  readonly authorId: number | null;
  readonly title: string | null;
}

export interface HideTargetInput {
  readonly targetType: ReportTargetType;
  readonly targetId: number;
  readonly reportId: number | null;
  readonly hiddenBy: number;
  readonly reason: string | null;
  readonly hiddenAt: string;
}

export interface HiddenContentRecord {
  readonly targetType: ReportTargetType;
  readonly targetId: number;
  readonly reportId: number | null;
  readonly hiddenBy: number | null;
  readonly reason: string | null;
  readonly hiddenAt: string;
  readonly title: string | null;
  readonly authorId: number | null;
}

export interface ContentListItem {
  readonly targetType: ReportTargetType;
  readonly targetId: number;
  readonly title: string;
  readonly status: string;
  readonly authorId: number | null;
  readonly hidden: boolean;
}

export interface ReportRepositoryOptions {
  /** Injectable clock used for created/updated timestamps. */
  readonly now?: () => Date;
}

/* -------------------------------------------------------------------------- */
/* Row shapes and normalisation                                               */
/* -------------------------------------------------------------------------- */

interface ReportRow {
  id: number;
  reporter_id: number | null;
  target_type: string;
  target_id: number;
  reason: string;
  details: string | null;
  status: string;
  resolution_note: string | null;
  handled_by: number | null;
  created_at: string;
  resolved_at: string | null;
  severity: string | null;
  report_count: number | null;
  resolution_action: string | null;
  escalated: number | null;
  updated_at: string | null;
}

interface HiddenRow {
  target_type: string;
  target_id: number;
  report_id: number | null;
  hidden_by: number | null;
  reason: string | null;
  hidden_at: string;
}

function rowToReport(row: ReportRow): ReportRecord {
  const severity: ReportSeverity = isReportSeverity(row.severity)
    ? row.severity
    : 'low';
  const status: ReportStatus = isReportStatus(row.status) ? row.status : 'open';
  return {
    id: Number(row.id),
    reporterId: row.reporter_id === null ? null : Number(row.reporter_id),
    targetType: row.target_type as ReportTargetType,
    targetId: Number(row.target_id),
    reason: row.reason as ReportReason,
    details: row.details === null ? null : String(row.details),
    severity,
    status,
    reportCount: Math.max(1, Number(row.report_count ?? 1)),
    escalated: Number(row.escalated ?? 0) === 1,
    resolutionAction: isResolutionAction(row.resolution_action)
      ? row.resolution_action
      : null,
    resolutionNote: row.resolution_note === null ? null : String(row.resolution_note),
    handledBy: row.handled_by === null ? null : Number(row.handled_by),
    createdAt: String(row.created_at),
    updatedAt: row.updated_at === null ? String(row.created_at) : String(row.updated_at),
    resolvedAt: row.resolved_at === null ? null : String(row.resolved_at),
  };
}

function requirePositiveInt(value: unknown, code: ReportErrorCode, label: string): number {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d+$/.test(value.trim())
        ? Number(value.trim())
        : NaN;
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new ReportError(code, `${label} must be a positive integer.`);
  }
  return parsed;
}

function normalizeDetails(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new ReportError('INVALID_DETAILS', 'details must be a string.');
  }
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (trimmed.length > MAX_REPORT_DETAILS_LENGTH) {
    throw new ReportError(
      'INVALID_DETAILS',
      `details must be at most ${MAX_REPORT_DETAILS_LENGTH} characters.`,
    );
  }
  return trimmed;
}

function tableExists(db: DatabaseSync, table: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { name?: string } | undefined;
  return row !== undefined;
}

/* -------------------------------------------------------------------------- */
/* Repository                                                                 */
/* -------------------------------------------------------------------------- */

export class ReportRepository {
  private readonly db: DatabaseSync;
  private readonly clock: () => Date;

  constructor(db: DatabaseSync, options: ReportRepositoryOptions = {}) {
    this.db = db;
    this.clock = options.now ?? (() => new Date());
    ensureReportingSchema(db);
  }

  private nowIso(): string {
    return isoNow(this.clock);
  }

  /* ------------------------------ Reports -------------------------------- */

  /** Creates a report, or collapses it into the reporter's existing report. */
  createReport(input: CreateReportInput): CreateReportOutcome {
    if (!isPlainObject(input)) {
      throw new ReportError('INVALID_REPORT', 'Report input must be an object.');
    }
    const reporterId = requirePositiveInt(
      (input as { reporterId?: unknown }).reporterId,
      'INVALID_REPORTER',
      'reporterId',
    );
    const rawTargetType = (input as { targetType?: unknown }).targetType;
    if (!isReportTargetType(rawTargetType)) {
      throw new ReportError(
        'INVALID_TARGET_TYPE',
        `targetType must be one of: ${REPORT_TARGET_TYPES.join(', ')}.`,
      );
    }
    const targetType = rawTargetType;
    const targetId = requirePositiveInt(
      (input as { targetId?: unknown }).targetId,
      'INVALID_TARGET_ID',
      'targetId',
    );
    const rawReason = (input as { reason?: unknown }).reason;
    if (!isReportReason(rawReason)) {
      throw new ReportError(
        'INVALID_REASON',
        `reason must be one of: ${REPORT_REASONS.join(', ')}.`,
      );
    }
    const reason = rawReason;
    const details = normalizeDetails((input as { details?: unknown }).details);
    const severity = severityForReason(reason);
    const ts = this.nowIso();

    return withSavepoint(this.db, () => {
      const existingRow = this.db
        .prepare(
          `SELECT * FROM ${REPORTS_TABLE}
            WHERE reporter_id = ? AND target_type = ? AND target_id = ?
            ORDER BY id ASC LIMIT 1`,
        )
        .get(reporterId, targetType, targetId) as ReportRow | undefined;

      if (existingRow !== undefined) {
        const existing = rowToReport(existingRow);
        const reopened = existing.status === 'resolved' || existing.status === 'dismissed';
        const nextSeverity = maxSeverity(existing.severity, severity);
        const nextStatus: ReportStatus = reopened ? 'open' : existing.status;
        this.db
          .prepare(
            `UPDATE ${REPORTS_TABLE}
                SET report_count = report_count + 1,
                    severity = ?,
                    details = ?,
                    status = ?,
                    resolution_note = ?,
                    resolution_action = ?,
                    handled_by = ?,
                    resolved_at = ?,
                    escalated = ?,
                    updated_at = ?
              WHERE id = ?`,
          )
          .run(
            nextSeverity,
            existing.details ?? details,
            nextStatus,
            reopened ? null : existing.resolutionNote,
            reopened ? null : existing.resolutionAction,
            reopened ? null : existing.handledBy,
            reopened ? null : existing.resolvedAt,
            reopened ? 0 : existing.escalated ? 1 : 0,
            ts,
            existing.id,
          );
        const merged = this.getReport(existing.id);
        if (merged === null) {
          throw new ReportError('REPORT_NOT_FOUND', `Report ${existing.id} disappeared.`);
        }
        return { report: merged, collapsed: true };
      }

      const result = this.db
        .prepare(
          `INSERT INTO ${REPORTS_TABLE}
             (reporter_id, target_type, target_id, reason, details, status,
              severity, report_count, escalated, resolution_note,
              resolution_action, handled_by, created_at, updated_at, resolved_at)
           VALUES (?, ?, ?, ?, ?, 'open', ?, 1, 0, NULL, NULL, NULL, ?, ?, NULL)`,
        )
        .run(reporterId, targetType, targetId, reason, details, severity, ts, ts);
      const created = this.getReport(Number(result.lastInsertRowid));
      if (created === null) {
        throw new ReportError('REPORT_NOT_FOUND', 'Newly created report could not be read.');
      }
      return { report: created, collapsed: false };
    });
  }

  /** Returns one report by id, or null. */
  getReport(id: number): ReportRecord | null {
    if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) return null;
    const row = this.db
      .prepare(`SELECT * FROM ${REPORTS_TABLE} WHERE id = ?`)
      .get(id) as ReportRow | undefined;
    return row === undefined ? null : rowToReport(row);
  }

  /**
   * Moderator queue ordered by severity (critical first) and then age
   * (oldest first). Defaults to active reports (open + reviewing).
   */
  listQueue(options: ReportQueueOptions = {}): ReportQueuePage {
    if (!isPlainObject(options)) {
      throw new ReportError('INVALID_FILTER', 'Queue options must be an object.');
    }
    const status = options.status ?? 'active';
    if (!isReportQueueStatusFilter(status)) {
      throw new ReportError(
        'INVALID_FILTER',
        `status must be one of: ${REPORT_QUEUE_STATUS_FILTERS.join(', ')}.`,
      );
    }

    const rawLimit = (options as { limit?: unknown }).limit;
    const limit: number =
      typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit >= 1
        ? Math.min(Math.floor(rawLimit), 200)
        : 50;
    const rawOffset = (options as { offset?: unknown }).offset;
    const offset: number =
      typeof rawOffset === 'number' && Number.isFinite(rawOffset) && rawOffset >= 0
        ? Math.floor(rawOffset)
        : 0;

    const where: string[] = [];
    const params: Array<string | number> = [];

    if (status === 'active') {
      where.push("status IN ('open', 'reviewing')");
    } else if (status !== 'all') {
      where.push('status = ?');
      params.push(status);
    }

    if (options.targetType !== undefined) {
      if (!isReportTargetType(options.targetType)) {
        throw new ReportError(
          'INVALID_FILTER',
          `targetType must be one of: ${REPORT_TARGET_TYPES.join(', ')}.`,
        );
      }
      where.push('target_type = ?');
      params.push(options.targetType);
    }
    if (options.targetId !== undefined) {
      where.push('target_id = ?');
      params.push(
        requirePositiveInt(options.targetId, 'INVALID_FILTER', 'targetId'),
      );
    }
    if (options.reason !== undefined) {
      if (!isReportReason(options.reason)) {
        throw new ReportError(
          'INVALID_FILTER',
          `reason must be one of: ${REPORT_REASONS.join(', ')}.`,
        );
      }
      where.push('reason = ?');
      params.push(options.reason);
    }
    if (options.severity !== undefined) {
      if (!isReportSeverity(options.severity)) {
        throw new ReportError(
          'INVALID_FILTER',
          `severity must be one of: ${REPORT_SEVERITIES.join(', ')}.`,
        );
      }
      where.push('severity = ?');
      params.push(options.severity);
    }
    if (options.minSeverity !== undefined) {
      if (!isReportSeverity(options.minSeverity)) {
        throw new ReportError(
          'INVALID_FILTER',
          `minSeverity must be one of: ${REPORT_SEVERITIES.join(', ')}.`,
        );
      }
      const allowed = REPORT_SEVERITIES.filter(
        (candidate) => SEVERITY_RANK[candidate] >= SEVERITY_RANK[options.minSeverity as ReportSeverity],
      );
      where.push(`severity IN (${allowed.map(() => '?').join(', ')})`);
      params.push(...allowed);
    }
    if (options.reporterId !== undefined) {
      where.push('reporter_id = ?');
      params.push(
        requirePositiveInt(options.reporterId, 'INVALID_FILTER', 'reporterId'),
      );
    }
    if (options.escalated !== undefined) {
      where.push('escalated = ?');
      params.push(options.escalated ? 1 : 0);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS total FROM ${REPORTS_TABLE} ${whereSql}`)
      .get(...params) as { total?: number } | undefined;
    const rows = this.db
      .prepare(
        `SELECT * FROM ${REPORTS_TABLE}
         ${whereSql}
         ORDER BY CASE severity
                    WHEN 'critical' THEN 4
                    WHEN 'high' THEN 3
                    WHEN 'medium' THEN 2
                    ELSE 1
                  END DESC,
                  created_at ASC,
                  id ASC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as unknown as ReportRow[];

    return {
      items: rows.map(rowToReport),
      total: Number(totalRow?.total ?? 0),
      limit,
      offset,
      status,
    };
  }

  /** Applies the outcome of a moderator resolution to one report row. */
  applyResolution(input: ApplyResolutionInput): ReportRecord {
    if (!isPlainObject(input)) {
      throw new ReportError('INVALID_ACTION', 'Resolution input must be an object.');
    }
    const reportId = requirePositiveInt(input.reportId, 'REPORT_NOT_FOUND', 'reportId');
    if (!isReportStatus(input.status)) {
      throw new ReportError('INVALID_ACTION', `Invalid report status: ${String(input.status)}.`);
    }
    if (!isReportSeverity(input.severity)) {
      throw new ReportError('INVALID_ACTION', `Invalid severity: ${String(input.severity)}.`);
    }
    if (!isResolutionAction(input.resolutionAction)) {
      throw new ReportError('INVALID_ACTION', `Invalid resolution action: ${String(input.resolutionAction)}.`);
    }
    const note = normalizeNote(input.note);
    const result = this.db
      .prepare(
        `UPDATE ${REPORTS_TABLE}
            SET status = ?, severity = ?, resolution_action = ?, handled_by = ?,
                resolution_note = ?, escalated = ?, resolved_at = ?, updated_at = ?
          WHERE id = ?`,
      )
      .run(
        input.status,
        input.severity,
        input.resolutionAction,
        input.handledBy,
        note,
        input.escalated ? 1 : 0,
        input.resolvedAt,
        input.updatedAt,
        reportId,
      );
    if (Number(result.changes) !== 1) {
      throw new ReportError('REPORT_NOT_FOUND', `Report ${reportId} does not exist.`);
    }
    const updated = this.getReport(reportId);
    if (updated === null) {
      throw new ReportError('REPORT_NOT_FOUND', `Report ${reportId} disappeared.`);
    }
    return updated;
  }

  /** Preferred UI language of a user, falling back to English. */
  getUserLanguage(userId: number): 'en' | 'fa' {
    if (!tableExists(this.db, 'users')) return 'en';
    const row = this.db
      .prepare('SELECT preferred_language FROM users WHERE id = ?')
      .get(userId) as { preferred_language?: string } | undefined;
    return row?.preferred_language === 'fa' ? 'fa' : 'en';
  }

  /* --------------------------- Target resolution -------------------------- */

  /** Locates a reportable target and its author/title when the table exists. */
  findTarget(targetType: ReportTargetType, targetId: number): TargetInfo {
    const id = requirePositiveInt(targetId, 'INVALID_TARGET_ID', 'targetId');
    const empty: TargetInfo = {
      exists: false,
      targetType,
      targetId: id,
      table: null,
      authorId: null,
      title: null,
    };
    const candidates: Array<{ table: string; title: string; author: string }> = [];
    switch (targetType) {
      case 'recipe':
        candidates.push({ table: 'recipes', title: 'name_en', author: 'author_id' });
        break;
      case 'review':
        candidates.push({ table: 'reviews', title: 'COALESCE(title, body)', author: 'user_id' });
        break;
      case 'comment':
        candidates.push({ table: 'social_comments', title: 'body', author: 'user_id' });
        break;
      case 'submission':
        candidates.push({ table: 'submissions', title: 'title', author: 'user_id' });
        break;
      case 'user':
        candidates.push({ table: 'users', title: 'display_name', author: 'id' });
        break;
      case 'collection':
        candidates.push({ table: 'collections', title: 'name', author: 'user_id' });
        candidates.push({ table: 'cookbook_collections', title: 'name', author: 'user_id' });
        break;
    }

    let firstExistingTable: string | null = null;
    for (const candidate of candidates) {
      if (!tableExists(this.db, candidate.table)) continue;
      if (firstExistingTable === null) firstExistingTable = candidate.table;
      try {
        const idParam =
          candidate.table === 'social_comments' || candidate.table === 'cookbook_collections'
            ? String(id)
            : id;
        const row = this.db
          .prepare(
            `SELECT id, ${candidate.title} AS title, ${candidate.author} AS author_id
               FROM ${candidate.table} WHERE id = ?`,
          )
          .get(idParam) as
          | { id: number | string; title: string | null; author_id: number | null }
          | undefined;
        if (row !== undefined) {
          return {
            exists: true,
            targetType,
            targetId: id,
            table: candidate.table,
            authorId: row.author_id === null || row.author_id === undefined ? null : Number(row.author_id),
            title: row.title === null || row.title === undefined ? null : String(row.title),
          };
        }
      } catch {
        // A table with a different id column type is not a match.
      }
    }
    return { ...empty, table: firstExistingTable };
  }

  /**
   * Hides a target: records the marker row and updates the canonical row so
   * public queries stop returning it. Throws `TARGET_NOT_FOUND` when absent.
   */
  hideTarget(input: HideTargetInput): HiddenContentRecord {
    if (!isPlainObject(input)) {
      throw new ReportError('INVALID_REPORT', 'Hide input must be an object.');
    }
    if (!isReportTargetType(input.targetType)) {
      throw new ReportError('INVALID_TARGET_TYPE', 'Unsupported target type.');
    }
    const target = this.findTarget(input.targetType, input.targetId);
    if (!target.exists || target.table === null) {
      throw new ReportError(
        'TARGET_NOT_FOUND',
        `Target ${input.targetType} ${String(input.targetId)} does not exist.`,
      );
    }
    const ts = input.hiddenAt;
    return withSavepoint(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO ${MODERATION_HIDDEN_CONTENT_TABLE}
             (target_type, target_id, report_id, hidden_by, reason, hidden_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (target_type, target_id) DO UPDATE SET
             report_id = excluded.report_id,
             hidden_by = excluded.hidden_by,
             reason = excluded.reason,
             hidden_at = excluded.hidden_at`,
        )
        .run(
          input.targetType,
          input.targetId,
          input.reportId,
          input.hiddenBy,
          input.reason,
          ts,
        );

      switch (input.targetType) {
        case 'recipe':
          this.db
            .prepare(
              "UPDATE recipes SET status = 'archived', deleted_at = ?, updated_at = ? WHERE id = ?",
            )
            .run(ts, ts, input.targetId);
          break;
        case 'review':
          this.db
            .prepare("UPDATE reviews SET status = 'hidden', updated_at = ? WHERE id = ?")
            .run(ts, input.targetId);
          break;
        case 'comment':
          this.db
            .prepare(
              `UPDATE social_comments
                  SET status = 'deleted', deleted_at = ?, deleted_by = ?, updated_at = ?
                WHERE id = ?`,
            )
            .run(ts, String(input.hiddenBy), ts, String(input.targetId));
          break;
        case 'submission':
          this.db
            .prepare("UPDATE submissions SET status = 'archived', updated_at = ? WHERE id = ?")
            .run(ts, input.targetId);
          break;
        case 'user':
          this.db
            .prepare("UPDATE users SET status = 'suspended', updated_at = ? WHERE id = ?")
            .run(ts, input.targetId);
          break;
        case 'collection':
          if (target.table === 'collections') {
            this.db
              .prepare('UPDATE collections SET is_public = 0, updated_at = ? WHERE id = ?')
              .run(ts, input.targetId);
          } else {
            this.db
              .prepare(
                "UPDATE cookbook_collections SET visibility = 'private', updated_at = ? WHERE id = ?",
              )
              .run(ts, input.targetId);
          }
          break;
      }

      return {
        targetType: input.targetType,
        targetId: input.targetId,
        reportId: input.reportId,
        hiddenBy: input.hiddenBy,
        reason: input.reason,
        hiddenAt: ts,
        title: target.title,
        authorId: target.authorId,
      };
    });
  }

  /** Returns the active hidden marker for a target, or null. */
  getHiddenContent(targetType: ReportTargetType, targetId: number): HiddenContentRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM ${MODERATION_HIDDEN_CONTENT_TABLE}
          WHERE target_type = ? AND target_id = ?`,
      )
      .get(targetType, targetId) as HiddenRow | undefined;
    if (row === undefined) return null;
    const target = this.findTarget(targetType, targetId);
    return {
      targetType: row.target_type as ReportTargetType,
      targetId: Number(row.target_id),
      reportId: row.report_id === null ? null : Number(row.report_id),
      hiddenBy: row.hidden_by === null ? null : Number(row.hidden_by),
      reason: row.reason === null ? null : String(row.reason),
      hiddenAt: String(row.hidden_at),
      title: target.title,
      authorId: target.authorId,
    };
  }

  /* --------------------------- Content visibility ------------------------- */

  private hiddenIds(targetType: ReportTargetType): Set<number> {
    const rows = this.db
      .prepare(
        `SELECT target_id FROM ${MODERATION_HIDDEN_CONTENT_TABLE} WHERE target_type = ?`,
      )
      .all(targetType) as unknown as Array<{ target_id: number }>;
    return new Set(rows.map((row) => Number(row.target_id)));
  }

  /**
   * Lists content rows of one target type. Public callers receive only rows
   * visible publicly; moderators pass `includeHidden: true` to see every row
   * (hidden/archived/tombstoned included) with its `hidden` flag.
   */
  private listContentRows(
    targetType: ReportTargetType,
    includeHidden: boolean,
  ): ContentListItem[] {
    const hidden = this.hiddenIds(targetType);
    const items: ContentListItem[] = [];

    switch (targetType) {
      case 'recipe': {
        if (!tableExists(this.db, 'recipes')) break;
        const rows = this.db
          .prepare(
            'SELECT id, name_en AS title, status, author_id, deleted_at FROM recipes ORDER BY id ASC',
          )
          .all() as unknown as Array<{
          id: number;
          title: string;
          status: string;
          author_id: number | null;
          deleted_at: string | null;
        }>;
        for (const row of rows) {
          const id = Number(row.id);
          const isHidden =
            hidden.has(id) || row.status !== 'published' || row.deleted_at !== null;
          items.push({
            targetType,
            targetId: id,
            title: String(row.title),
            status: String(row.status),
            authorId: row.author_id === null ? null : Number(row.author_id),
            hidden: isHidden,
          });
        }
        break;
      }
      case 'review': {
        if (!tableExists(this.db, 'reviews')) break;
        const rows = this.db
          .prepare(
            'SELECT id, COALESCE(title, body) AS title, status, user_id FROM reviews ORDER BY id ASC',
          )
          .all() as unknown as Array<{
          id: number;
          title: string;
          status: string;
          user_id: number;
        }>;
        for (const row of rows) {
          const id = Number(row.id);
          const isHidden = hidden.has(id) || row.status !== 'published';
          items.push({
            targetType,
            targetId: id,
            title: String(row.title),
            status: String(row.status),
            authorId: Number(row.user_id),
            hidden: isHidden,
          });
        }
        break;
      }
      case 'comment': {
        if (!tableExists(this.db, 'social_comments')) break;
        const rows = this.db
          .prepare('SELECT id, body AS title, status, user_id FROM social_comments ORDER BY id ASC')
          .all() as unknown as Array<{
          id: string;
          title: string;
          status: string;
          user_id: string;
        }>;
        for (const row of rows) {
          const numericId = Number(row.id);
          if (!Number.isInteger(numericId)) continue;
          const isHidden = hidden.has(numericId) || row.status !== 'visible';
          items.push({
            targetType,
            targetId: numericId,
            title: String(row.title),
            status: String(row.status),
            authorId: /^\d+$/.test(String(row.user_id)) ? Number(row.user_id) : null,
            hidden: isHidden,
          });
        }
        break;
      }
      case 'submission': {
        if (!tableExists(this.db, 'submissions')) break;
        const rows = this.db
          .prepare('SELECT id, title, status, user_id FROM submissions ORDER BY id ASC')
          .all() as unknown as Array<{
          id: number;
          title: string;
          status: string;
          user_id: number;
        }>;
        for (const row of rows) {
          const id = Number(row.id);
          const isHidden = hidden.has(id) || row.status !== 'published';
          items.push({
            targetType,
            targetId: id,
            title: String(row.title),
            status: String(row.status),
            authorId: Number(row.user_id),
            hidden: isHidden,
          });
        }
        break;
      }
      case 'user': {
        if (!tableExists(this.db, 'users')) break;
        const rows = this.db
          .prepare('SELECT id, display_name AS title, status FROM users ORDER BY id ASC')
          .all() as unknown as Array<{ id: number; title: string; status: string }>;
        for (const row of rows) {
          const id = Number(row.id);
          const isHidden = hidden.has(id) || row.status !== 'active';
          items.push({
            targetType,
            targetId: id,
            title: String(row.title),
            status: String(row.status),
            authorId: id,
            hidden: isHidden,
          });
        }
        break;
      }
      case 'collection': {
        if (tableExists(this.db, 'collections')) {
          const rows = this.db
            .prepare(
              `SELECT id, name AS title,
                      CASE WHEN is_public = 1 THEN 'public' ELSE 'private' END AS status,
                      user_id
                 FROM collections ORDER BY id ASC`,
            )
            .all() as unknown as Array<{
            id: number;
            title: string;
            status: string;
            user_id: number;
          }>;
          for (const row of rows) {
            const id = Number(row.id);
            const isHidden = hidden.has(id) || row.status !== 'public';
            items.push({
              targetType,
              targetId: id,
              title: String(row.title),
              status: String(row.status),
              authorId: Number(row.user_id),
              hidden: isHidden,
            });
          }
        }
        break;
      }
    }

    return includeHidden ? items : items.filter((item) => !item.hidden);
  }

  /** Public listing for one target type (hidden rows excluded). */
  listPublicContent(targetType: ReportTargetType): ContentListItem[] {
    if (!isReportTargetType(targetType)) {
      throw new ReportError('INVALID_TARGET_TYPE', 'Unsupported target type.');
    }
    return this.listContentRows(targetType, false);
  }

  /** Moderator listing for one target type (hidden rows included and flagged). */
  listContentForModerators(targetType: ReportTargetType): ContentListItem[] {
    if (!isReportTargetType(targetType)) {
      throw new ReportError('INVALID_TARGET_TYPE', 'Unsupported target type.');
    }
    return this.listContentRows(targetType, true);
  }

  /** True when a target is currently hidden from public queries. */
  isHiddenFromPublic(targetType: ReportTargetType, targetId: number): boolean {
    if (!isReportTargetType(targetType)) return false;
    if (this.getHiddenContent(targetType, targetId) !== null) return true;
    const rows = this.listContentForModerators(targetType);
    const row = rows.find((item) => item.targetId === targetId);
    return row === undefined ? false : row.hidden;
  }

  /** Counts reports per canonical status. */
  countByStatus(): Record<ReportStatus, number> {
    const counts: Record<ReportStatus, number> = {
      open: 0,
      reviewing: 0,
      resolved: 0,
      dismissed: 0,
    };
    const rows = this.db
      .prepare(`SELECT status, COUNT(*) AS total FROM ${REPORTS_TABLE} GROUP BY status`)
      .all() as unknown as Array<{ status: string; total: number }>;
    for (const row of rows) {
      if (isReportStatus(row.status)) counts[row.status] = Number(row.total);
    }
    return counts;
  }
}

function normalizeNote(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new ReportError('INVALID_NOTE', 'note must be a string.');
  }
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (trimmed.length > MAX_RESOLUTION_NOTE_LENGTH) {
    throw new ReportError(
      'INVALID_NOTE',
      `note must be at most ${MAX_RESOLUTION_NOTE_LENGTH} characters.`,
    );
  }
  return trimmed;
}
