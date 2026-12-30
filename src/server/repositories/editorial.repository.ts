/**
 * Persistence for the moderator editorial surface.
 *
 * Owns the append-only `submission_reviewer_assignments` table (created
 * idempotently) that records every reviewer assignment with the acting
 * moderator (`assigned_by`) and the exact timestamp (`assigned_at`), while
 * mirroring the latest reviewer onto `submissions.assigned_editor_id`.
 * Read helpers expose submissions and users to the editorial domain service
 * without leaking SQL into it.
 */
import type { DatabaseSync } from 'node:sqlite';

/** Append-only reviewer assignment history. */
export const REVIEWER_ASSIGNMENTS_TABLE = 'submission_reviewer_assignments';

export const REVIEWER_ASSIGNMENTS_DDL = `
CREATE TABLE IF NOT EXISTS ${REVIEWER_ASSIGNMENTS_TABLE} (
  id INTEGER PRIMARY KEY,
  submission_id INTEGER NOT NULL REFERENCES submissions (id) ON DELETE CASCADE,
  reviewer_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  assigned_by INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  assigned_at TEXT NOT NULL,
  note TEXT
);
CREATE INDEX IF NOT EXISTS idx_submission_reviewer_assignments_submission
  ON ${REVIEWER_ASSIGNMENTS_TABLE} (submission_id, id);
CREATE INDEX IF NOT EXISTS idx_submission_reviewer_assignments_reviewer
  ON ${REVIEWER_ASSIGNMENTS_TABLE} (reviewer_id);
`;

export interface SubmissionRecord {
  readonly id: number;
  readonly userId: number;
  readonly recipeId: number | null;
  readonly title: string;
  readonly notes: string | null;
  readonly status: string;
  readonly assignedEditorId: number | null;
  readonly editorNotes: string | null;
  readonly submittedAt: string | null;
  readonly reviewedAt: string | null;
  readonly publishedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ReviewerAssignmentRecord {
  readonly id: number;
  readonly submissionId: number;
  readonly reviewerId: number;
  readonly assignedBy: number;
  readonly assignedAt: string;
  readonly note: string | null;
}

export interface UserSummary {
  readonly id: number;
  readonly email: string;
  readonly displayName: string;
  readonly role: string;
  readonly preferredLanguage: string;
}

export interface RecordAssignmentInput {
  readonly submissionId: number;
  readonly reviewerId: number;
  readonly assignedBy: number;
  readonly assignedAt: string;
  readonly note?: string | null;
}

interface SubmissionRow {
  id: number;
  user_id: number;
  recipe_id: number | null;
  title: string;
  notes: string | null;
  status: string;
  assigned_editor_id: number | null;
  editor_notes: string | null;
  submitted_at: string | null;
  reviewed_at: string | null;
  published_at: string | null;
  created_at: string;
  updated_at: string;
}

interface AssignmentRow {
  id: number;
  submission_id: number;
  reviewer_id: number;
  assigned_by: number;
  assigned_at: string;
  note: string | null;
}

interface UserRow {
  id: number;
  email: string;
  display_name: string;
  role: string;
  preferred_language: string;
}

function nullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function nullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function rowToSubmission(row: SubmissionRow): SubmissionRecord {
  return {
    id: Number(row.id),
    userId: Number(row.user_id),
    recipeId: nullableNumber(row.recipe_id),
    title: String(row.title),
    notes: nullableString(row.notes),
    status: String(row.status),
    assignedEditorId: nullableNumber(row.assigned_editor_id),
    editorNotes: nullableString(row.editor_notes),
    submittedAt: nullableString(row.submitted_at),
    reviewedAt: nullableString(row.reviewed_at),
    publishedAt: nullableString(row.published_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function rowToAssignment(row: AssignmentRow): ReviewerAssignmentRecord {
  return {
    id: Number(row.id),
    submissionId: Number(row.submission_id),
    reviewerId: Number(row.reviewer_id),
    assignedBy: Number(row.assigned_by),
    assignedAt: String(row.assigned_at),
    note: nullableString(row.note),
  };
}

const SUBMISSION_COLUMNS = `id, user_id, recipe_id, title, notes, status,
  assigned_editor_id, editor_notes, submitted_at, reviewed_at, published_at,
  created_at, updated_at`;

const ASSIGNMENT_COLUMNS =
  'id, submission_id, reviewer_id, assigned_by, assigned_at, note';

export interface ListSubmissionsFilter {
  readonly status?: string;
  readonly assignedEditorId?: number;
  readonly limit?: number;
  readonly offset?: number;
}

export class EditorialRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.db.exec(REVIEWER_ASSIGNMENTS_DDL);
  }

  /** Returns the user summary for an actor, or null when unknown. */
  getUser(userId: number): UserSummary | null {
    if (typeof userId !== 'number' || !Number.isInteger(userId) || userId <= 0) {
      return null;
    }
    const row = this.db
      .prepare(
        `SELECT id, email, display_name, role, preferred_language
           FROM users WHERE id = ?`,
      )
      .get(userId) as unknown as UserRow | undefined;
    if (row === undefined) return null;
    return {
      id: Number(row.id),
      email: String(row.email),
      displayName: String(row.display_name),
      role: String(row.role),
      preferredLanguage: String(row.preferred_language),
    };
  }

  /** Returns one submission, or null when absent. */
  getSubmission(submissionId: number): SubmissionRecord | null {
    if (
      typeof submissionId !== 'number' ||
      !Number.isInteger(submissionId) ||
      submissionId <= 0
    ) {
      return null;
    }
    const row = this.db
      .prepare(`SELECT ${SUBMISSION_COLUMNS} FROM submissions WHERE id = ?`)
      .get(submissionId) as unknown as SubmissionRow | undefined;
    return row === undefined ? null : rowToSubmission(row);
  }

  /** Lists submissions newest first, optionally filtered by status. */
  listSubmissions(filter: ListSubmissionsFilter = {}): SubmissionRecord[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (filter.status !== undefined) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    if (filter.assignedEditorId !== undefined) {
      clauses.push('assigned_editor_id = ?');
      params.push(filter.assignedEditorId);
    }
    const where = clauses.length === 0 ? '' : `WHERE ${clauses.join(' AND ')}`;
    const rawLimit = filter.limit === undefined ? 50 : Math.floor(filter.limit);
    const limit = Number.isFinite(rawLimit)
      ? Math.min(Math.max(rawLimit, 1), 200)
      : 50;
    const rawOffset = filter.offset === undefined ? 0 : Math.floor(filter.offset);
    const offset = Number.isFinite(rawOffset) ? Math.max(rawOffset, 0) : 0;
    const rows = this.db
      .prepare(
        `SELECT ${SUBMISSION_COLUMNS}
           FROM submissions
           ${where}
          ORDER BY id DESC
          LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as unknown as SubmissionRow[];
    return rows.map(rowToSubmission);
  }

  /** Full assignment history for one submission, newest first. */
  listAssignments(submissionId: number): ReviewerAssignmentRecord[] {
    const rows = this.db
      .prepare(
        `SELECT ${ASSIGNMENT_COLUMNS}
           FROM ${REVIEWER_ASSIGNMENTS_TABLE}
          WHERE submission_id = ?
          ORDER BY id DESC`,
      )
      .all(submissionId) as unknown as AssignmentRow[];
    return rows.map(rowToAssignment);
  }

  /** Most recent reviewer assignment for a submission, or null. */
  getLatestAssignment(submissionId: number): ReviewerAssignmentRecord | null {
    const row = this.db
      .prepare(
        `SELECT ${ASSIGNMENT_COLUMNS}
           FROM ${REVIEWER_ASSIGNMENTS_TABLE}
          WHERE submission_id = ?
          ORDER BY id DESC
          LIMIT 1`,
      )
      .get(submissionId) as unknown as AssignmentRow | undefined;
    return row === undefined ? null : rowToAssignment(row);
  }

  /**
   * Appends a reviewer assignment row and mirrors the reviewer onto
   * `submissions.assigned_editor_id`. Callers wrap this in the action's
   * savepoint together with the transition, notification and audit entry.
   */
  recordAssignment(input: RecordAssignmentInput): ReviewerAssignmentRecord {
    const note =
      input.note === undefined || input.note === null || input.note.trim() === ''
        ? null
        : input.note.trim();
    const result = this.db
      .prepare(
        `INSERT INTO ${REVIEWER_ASSIGNMENTS_TABLE}
           (submission_id, reviewer_id, assigned_by, assigned_at, note)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        input.submissionId,
        input.reviewerId,
        input.assignedBy,
        input.assignedAt,
        note,
      );
    this.db
      .prepare(
        `UPDATE submissions
            SET assigned_editor_id = ?, updated_at = ?
          WHERE id = ?`,
      )
      .run(input.reviewerId, input.assignedAt, input.submissionId);
    const row = this.db
      .prepare(
        `SELECT ${ASSIGNMENT_COLUMNS} FROM ${REVIEWER_ASSIGNMENTS_TABLE}
          WHERE id = ?`,
      )
      .get(Number(result.lastInsertRowid)) as unknown as AssignmentRow;
    return rowToAssignment(row);
  }

  /** Updates only the editor note on a submission (used on reassignment). */
  setEditorNotes(
    submissionId: number,
    editorNotes: string | null,
    updatedAt: string,
  ): void {
    this.db
      .prepare(
        `UPDATE submissions
            SET editor_notes = ?, updated_at = ?
          WHERE id = ?`,
      )
      .run(editorNotes, updatedAt, submissionId);
  }
}
