/**
 * Admin-managed publication workflow and submission transitions
 * (PRD section 18.1, section 23).
 *
 * The owned `publication_workflow_states` table holds one editable row per
 * canonical submission state (draft, submitted, under_review,
 * changes_requested, approved, published, rejected, archived). Rows are
 * created from the canonical definitions in
 * `src/server/domain/workflow/publication-workflow.ts` on first use and can
 * then be relabelled (en/fa), reordered, enabled/disabled and rewired with a
 * new `allowed_next` list by administrators holding `workflow.write`.
 *
 * The state set itself cannot grow or shrink: every write validates against
 * the canonical states that the `submissions.status` and `recipes.status`
 * CHECK constraints accept, so the admin view always mirrors the submission
 * workflow table. Applying a transition (`applyTransition`) reads the stored
 * admin configuration, validates the edge, updates the submission (and its
 * linked recipe) and appends an audit row — all in one savepoint.
 */
import type { DatabaseSync } from 'node:sqlite';

import type { AdminActor } from '../domain/admin/permissions.ts';
import { assertAdminPermission } from '../domain/admin/permissions.ts';
import {
  DEFAULT_WORKFLOW_STATE_DEFINITIONS,
  SUBMISSION_WORKFLOW_STATES,
  isSubmissionWorkflowState,
  type SubmissionWorkflowState,
} from '../domain/workflow/publication-workflow.ts';
import { appendAuditLog, ensureAuditLogTable } from './audit.repository.ts';
import { isoNow, withSavepoint } from './sql-utils.ts';

/* -------------------------------------------------------------------------- */
/* Schema                                                                     */
/* -------------------------------------------------------------------------- */

export const WORKFLOW_STATES_TABLE = 'publication_workflow_states';

export const WORKFLOW_DDL = `
CREATE TABLE IF NOT EXISTS ${WORKFLOW_STATES_TABLE} (
  id INTEGER PRIMARY KEY,
  state TEXT NOT NULL UNIQUE,
  label_en TEXT NOT NULL,
  label_fa TEXT NOT NULL,
  description_en TEXT,
  description_fa TEXT,
  position INTEGER NOT NULL DEFAULT 0,
  is_terminal INTEGER NOT NULL DEFAULT 0 CHECK (is_terminal IN (0, 1)),
  allowed_next TEXT NOT NULL DEFAULT '[]',
  is_enabled INTEGER NOT NULL DEFAULT 1 CHECK (is_enabled IN (0, 1)),
  updated_by INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_publication_workflow_states_position
  ON ${WORKFLOW_STATES_TABLE} (position);
`;

/* -------------------------------------------------------------------------- */
/* Types and errors                                                           */
/* -------------------------------------------------------------------------- */

export interface PublicationWorkflowState {
  readonly state: SubmissionWorkflowState;
  readonly labelEn: string;
  readonly labelFa: string;
  readonly descriptionEn: string | null;
  readonly descriptionFa: string | null;
  readonly position: number;
  readonly allowedNext: readonly SubmissionWorkflowState[];
  readonly isTerminal: boolean;
  readonly isEnabled: boolean;
  readonly updatedBy: number | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface UpdateWorkflowStateInput {
  readonly labelEn?: string;
  readonly labelFa?: string;
  readonly descriptionEn?: string | null;
  readonly descriptionFa?: string | null;
  readonly position?: number;
  readonly isEnabled?: boolean;
  readonly allowedNext?: readonly string[];
}

export interface ApplyTransitionOptions {
  /** Optional editor note stored on the submission and audit trail. */
  readonly note?: string | null;
}

export interface TransitionResult {
  readonly submissionId: number;
  readonly from: SubmissionWorkflowState;
  readonly to: SubmissionWorkflowState;
  readonly recipeId: number | null;
  readonly editorNote: string | null;
  readonly changedAt: string;
}

export type WorkflowErrorCode =
  | 'INVALID_STATE'
  | 'INVALID_LABEL'
  | 'INVALID_DESCRIPTION'
  | 'INVALID_POSITION'
  | 'INVALID_ENABLED'
  | 'INVALID_TRANSITION_TARGET'
  | 'INVALID_REORDER'
  | 'INVALID_SUBMISSION'
  | 'SUBMISSION_NOT_FOUND'
  | 'STATE_DISABLED'
  | 'INVALID_TRANSITION'
  | 'INVALID_NOTE';

export class WorkflowError extends Error {
  readonly code: WorkflowErrorCode;

  constructor(code: WorkflowErrorCode, message: string) {
    super(message);
    this.name = 'WorkflowError';
    this.code = code;
  }
}

export function isWorkflowError(error: unknown): error is WorkflowError {
  return error instanceof WorkflowError;
}

/* -------------------------------------------------------------------------- */
/* Row mapping and validation                                                 */
/* -------------------------------------------------------------------------- */

interface WorkflowStateRow {
  state: string;
  label_en: string;
  label_fa: string;
  description_en: string | null;
  description_fa: string | null;
  position: number;
  is_terminal: number;
  allowed_next: string;
  is_enabled: number;
  updated_by: number | null;
  created_at: string;
  updated_at: string;
}

interface SubmissionRow {
  id: number;
  status: string;
  recipe_id: number | null;
  editor_notes: string | null;
  submitted_at: string | null;
  reviewed_at: string | null;
  published_at: string | null;
}

const MAX_LABEL_LENGTH = 100;
const MAX_DESCRIPTION_LENGTH = 500;
const MAX_NOTE_LENGTH = 2000;

function parseAllowedNext(raw: string): SubmissionWorkflowState[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const result: SubmissionWorkflowState[] = [];
  for (const value of parsed) {
    if (isSubmissionWorkflowState(value) && !result.includes(value)) {
      result.push(value);
    }
  }
  return result;
}

function rowToState(row: WorkflowStateRow): PublicationWorkflowState {
  const allowedNext = parseAllowedNext(String(row.allowed_next));
  return {
    state: row.state as SubmissionWorkflowState,
    labelEn: String(row.label_en),
    labelFa: String(row.label_fa),
    descriptionEn:
      row.description_en === null ? null : String(row.description_en),
    descriptionFa:
      row.description_fa === null ? null : String(row.description_fa),
    position: Number(row.position),
    allowedNext: Object.freeze(allowedNext),
    isTerminal: Number(row.is_terminal) === 1 || allowedNext.length === 0,
    isEnabled: Number(row.is_enabled) === 1,
    updatedBy: row.updated_by === null ? null : Number(row.updated_by),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function requireLabel(value: unknown, field: string): string {
  if (
    typeof value !== 'string' ||
    value.trim() === '' ||
    value.trim().length > MAX_LABEL_LENGTH
  ) {
    throw new WorkflowError(
      'INVALID_LABEL',
      `${field} must be a non-empty string of at most ${MAX_LABEL_LENGTH} characters.`,
    );
  }
  return value.trim();
}

function optionalDescription(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null;
  if (
    typeof value !== 'string' ||
    value.trim().length > MAX_DESCRIPTION_LENGTH
  ) {
    throw new WorkflowError(
      'INVALID_DESCRIPTION',
      `${field} must be null or a string of at most ${MAX_DESCRIPTION_LENGTH} characters.`,
    );
  }
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function requirePosition(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new WorkflowError(
      'INVALID_POSITION',
      'Position must be a non-negative integer.',
    );
  }
  return value;
}

function validateAllowedNext(
  state: SubmissionWorkflowState,
  value: unknown,
): SubmissionWorkflowState[] {
  if (!Array.isArray(value)) {
    throw new WorkflowError(
      'INVALID_TRANSITION_TARGET',
      'allowedNext must be an array of workflow states.',
    );
  }
  const result: SubmissionWorkflowState[] = [];
  for (const target of value) {
    if (!isSubmissionWorkflowState(target)) {
      throw new WorkflowError(
        'INVALID_TRANSITION_TARGET',
        `allowedNext contains "${String(target)}", which is not a submission workflow state.`,
      );
    }
    if (target === state) {
      throw new WorkflowError(
        'INVALID_TRANSITION_TARGET',
        'A workflow state cannot transition to itself.',
      );
    }
    if (!result.includes(target)) result.push(target);
  }
  return result;
}

/* -------------------------------------------------------------------------- */
/* Repository                                                                 */
/* -------------------------------------------------------------------------- */

export interface WorkflowRepositoryOptions {
  readonly now?: () => Date;
}

export class WorkflowRepository {
  private readonly db: DatabaseSync;
  private readonly now: () => Date;

  constructor(db: DatabaseSync, options: WorkflowRepositoryOptions = {}) {
    this.db = db;
    this.now = options.now ?? (() => new Date());
    this.db.exec(WORKFLOW_DDL);
    ensureAuditLogTable(this.db);
    this.seedDefaults();
  }

  /** Inserts any missing canonical state rows; never overwrites edits. */
  private seedDefaults(): void {
    const timestamp = isoNow(this.now);
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO ${WORKFLOW_STATES_TABLE}
         (state, label_en, label_fa, description_en, description_fa, position,
          is_terminal, allowed_next, is_enabled, updated_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const definition of DEFAULT_WORKFLOW_STATE_DEFINITIONS) {
      insert.run(
        definition.state,
        definition.labelEn,
        definition.labelFa,
        definition.descriptionEn,
        definition.descriptionFa,
        definition.position,
        definition.allowedNext.length === 0 ? 1 : 0,
        JSON.stringify(definition.allowedNext),
        definition.isEnabled ? 1 : 0,
        null,
        timestamp,
        timestamp,
      );
    }
  }

  /* ------------------------------- Reads --------------------------------- */

  /** All workflow states in configured order. */
  listStates(): PublicationWorkflowState[] {
    const rows = this.db
      .prepare(
        `SELECT state, label_en, label_fa, description_en, description_fa,
                position, is_terminal, allowed_next, is_enabled, updated_by,
                created_at, updated_at
           FROM ${WORKFLOW_STATES_TABLE}
          ORDER BY position ASC, id ASC`,
      )
      .all() as unknown as WorkflowStateRow[];
    return rows.map(rowToState);
  }

  /** Returns one workflow state, or `undefined` when unknown. */
  getState(state: string): PublicationWorkflowState | undefined {
    if (!isSubmissionWorkflowState(state)) return undefined;
    const row = this.db
      .prepare(
        `SELECT state, label_en, label_fa, description_en, description_fa,
                position, is_terminal, allowed_next, is_enabled, updated_by,
                created_at, updated_at
           FROM ${WORKFLOW_STATES_TABLE}
          WHERE state = ?`,
      )
      .get(state) as unknown as WorkflowStateRow | undefined;
    return row === undefined ? undefined : rowToState(row);
  }

  /* ------------------------------ Writes --------------------------------- */

  /** Updates editable fields of one canonical workflow state. */
  updateState(
    actor: AdminActor,
    state: string,
    patch: UpdateWorkflowStateInput,
  ): PublicationWorkflowState {
    assertAdminPermission(actor, 'workflow.write');
    if (!isSubmissionWorkflowState(state)) {
      throw new WorkflowError(
        'INVALID_STATE',
        `"${String(state)}" is not a submission workflow state.`,
      );
    }
    if (patch === null || typeof patch !== 'object') {
      throw new WorkflowError(
        'INVALID_LABEL',
        'Workflow state patch must be an object.',
      );
    }

    return withSavepoint(this.db, () => {
      const existing = this.getState(state);
      if (existing === undefined) {
        throw new WorkflowError(
          'INVALID_STATE',
          `Workflow state "${state}" does not exist.`,
        );
      }
      const labelEn =
        patch.labelEn === undefined
          ? existing.labelEn
          : requireLabel(patch.labelEn, 'labelEn');
      const labelFa =
        patch.labelFa === undefined
          ? existing.labelFa
          : requireLabel(patch.labelFa, 'labelFa');
      const descriptionEn =
        patch.descriptionEn === undefined
          ? existing.descriptionEn
          : optionalDescription(patch.descriptionEn, 'descriptionEn');
      const descriptionFa =
        patch.descriptionFa === undefined
          ? existing.descriptionFa
          : optionalDescription(patch.descriptionFa, 'descriptionFa');
      const position =
        patch.position === undefined
          ? existing.position
          : requirePosition(patch.position);
      const isEnabled =
        patch.isEnabled === undefined ? existing.isEnabled : patch.isEnabled;
      if (typeof isEnabled !== 'boolean') {
        throw new WorkflowError(
          'INVALID_ENABLED',
          'isEnabled must be a boolean.',
        );
      }
      const allowedNext =
        patch.allowedNext === undefined
          ? [...existing.allowedNext]
          : validateAllowedNext(state, patch.allowedNext);
      const timestamp = isoNow(this.now);

      this.db
        .prepare(
          `UPDATE ${WORKFLOW_STATES_TABLE}
              SET label_en = ?, label_fa = ?, description_en = ?,
                  description_fa = ?, position = ?, is_terminal = ?,
                  allowed_next = ?, is_enabled = ?, updated_by = ?,
                  updated_at = ?
            WHERE state = ?`,
        )
        .run(
          labelEn,
          labelFa,
          descriptionEn,
          descriptionFa,
          position,
          allowedNext.length === 0 ? 1 : 0,
          JSON.stringify(allowedNext),
          isEnabled ? 1 : 0,
          actor.id,
          timestamp,
          state,
        );

      const saved = this.getState(state);
      if (saved === undefined) {
        throw new WorkflowError(
          'INVALID_STATE',
          `Workflow state "${state}" was not stored.`,
        );
      }
      appendAuditLog(
        this.db,
        {
          actorId: actor.id,
          action: 'workflow.state.update',
          entityType: 'publication_workflow_state',
          entityId: state,
          beforeState: existing,
          afterState: saved,
          createdAt: timestamp,
        },
        this.now,
      );
      return saved;
    });
  }

  /**
   * Reorders all workflow states. `orderedStates` must list every canonical
   * state exactly once.
   */
  reorderStates(
    actor: AdminActor,
    orderedStates: readonly string[],
  ): PublicationWorkflowState[] {
    assertAdminPermission(actor, 'workflow.write');
    if (
      !Array.isArray(orderedStates) ||
      orderedStates.length !== SUBMISSION_WORKFLOW_STATES.length ||
      new Set(orderedStates).size !== orderedStates.length ||
      !orderedStates.every((state) => isSubmissionWorkflowState(state))
    ) {
      throw new WorkflowError(
        'INVALID_REORDER',
        'orderedStates must list every submission workflow state exactly once.',
      );
    }

    return withSavepoint(this.db, () => {
      const before = this.listStates().map((entry) => ({
        state: entry.state,
        position: entry.position,
      }));
      const timestamp = isoNow(this.now);
      const update = this.db.prepare(
        `UPDATE ${WORKFLOW_STATES_TABLE}
            SET position = ?, updated_by = ?, updated_at = ?
          WHERE state = ?`,
      );
      orderedStates.forEach((state, index) => {
        update.run(index + 1, actor.id, timestamp, state);
      });
      appendAuditLog(
        this.db,
        {
          actorId: actor.id,
          action: 'workflow.reorder',
          entityType: 'publication_workflow_state',
          entityId: 'order',
          beforeState: before,
          afterState: orderedStates.map((state, index) => ({
            state,
            position: index + 1,
          })),
          createdAt: timestamp,
        },
        this.now,
      );
      return this.listStates();
    });
  }

  /**
   * Moves a submission (and its linked recipe, when present) to `targetState`,
   * enforcing the admin-configured transition graph and enabled flags.
   */
  applyTransition(
    actor: AdminActor,
    submissionId: number,
    targetState: string,
    options: ApplyTransitionOptions = {},
  ): TransitionResult {
    assertAdminPermission(actor, 'workflow.write');
    if (
      typeof submissionId !== 'number' ||
      !Number.isInteger(submissionId) ||
      submissionId <= 0
    ) {
      throw new WorkflowError(
        'INVALID_SUBMISSION',
        'submissionId must be a positive integer.',
      );
    }
    if (!isSubmissionWorkflowState(targetState)) {
      throw new WorkflowError(
        'INVALID_STATE',
        `"${String(targetState)}" is not a submission workflow state.`,
      );
    }
    if (
      options.note !== undefined &&
      options.note !== null &&
      (typeof options.note !== 'string' || options.note.length > MAX_NOTE_LENGTH)
    ) {
      throw new WorkflowError(
        'INVALID_NOTE',
        `Editor note must be null or a string of at most ${MAX_NOTE_LENGTH} characters.`,
      );
    }

    return withSavepoint(this.db, () => {
      const row = this.db
        .prepare(
          `SELECT id, status, recipe_id, editor_notes, submitted_at,
                  reviewed_at, published_at
             FROM submissions
            WHERE id = ?`,
        )
        .get(submissionId) as unknown as SubmissionRow | undefined;
      if (row === undefined) {
        throw new WorkflowError(
          'SUBMISSION_NOT_FOUND',
          `Submission ${submissionId} does not exist.`,
        );
      }
      const current = row.status;
      if (!isSubmissionWorkflowState(current)) {
        throw new WorkflowError(
          'INVALID_SUBMISSION',
          `Submission ${submissionId} has an unknown status.`,
        );
      }
      const states = new Map(
        this.listStates().map((entry) => [entry.state, entry] as const),
      );
      const fromDefinition = states.get(current);
      const targetDefinition = states.get(targetState);
      if (fromDefinition === undefined || !fromDefinition.isEnabled) {
        throw new WorkflowError(
          'STATE_DISABLED',
          `Workflow state "${current}" is disabled.`,
        );
      }
      if (targetDefinition === undefined || !targetDefinition.isEnabled) {
        throw new WorkflowError(
          'STATE_DISABLED',
          `Workflow state "${targetState}" is disabled.`,
        );
      }
      if (current === targetState) {
        throw new WorkflowError(
          'INVALID_TRANSITION',
          `Submission ${submissionId} is already in "${targetState}".`,
        );
      }
      if (!fromDefinition.allowedNext.includes(targetState)) {
        throw new WorkflowError(
          'INVALID_TRANSITION',
          `Transition from "${current}" to "${targetState}" is not allowed.`,
        );
      }

      const timestamp = isoNow(this.now);
      const recipeId = row.recipe_id === null ? null : Number(row.recipe_id);
      const editorNote =
        options.note === undefined
          ? row.editor_notes
          : options.note === null
            ? null
            : options.note.trim() === ''
              ? null
              : options.note;
      const submittedAt =
        targetState === 'submitted' && row.submitted_at === null
          ? timestamp
          : row.submitted_at;
      const reviewedAt = [
        'under_review',
        'changes_requested',
        'approved',
        'rejected',
      ].includes(targetState)
        ? timestamp
        : row.reviewed_at;
      const publishedAt =
        targetState === 'published' ? timestamp : row.published_at;

      this.db
        .prepare(
          `UPDATE submissions
              SET status = ?, editor_notes = ?, submitted_at = ?,
                  reviewed_at = ?, published_at = ?, updated_at = ?
            WHERE id = ?`,
        )
        .run(
          targetState,
          editorNote,
          submittedAt,
          reviewedAt,
          publishedAt,
          timestamp,
          submissionId,
        );

      if (recipeId !== null) {
        this.db
          .prepare(
            `UPDATE recipes
                SET status = ?,
                    published_at = CASE WHEN ? = 'published'
                      THEN coalesce(published_at, ?) ELSE published_at END,
                    updated_at = ?
              WHERE id = ?`,
          )
          .run(targetState, targetState, timestamp, timestamp, recipeId);
      }

      appendAuditLog(
        this.db,
        {
          actorId: actor.id,
          action: 'workflow.transition',
          entityType: 'submission',
          entityId: String(submissionId),
          beforeState: { status: current, recipeId },
          afterState: {
            status: targetState,
            recipeId,
            editorNote,
            changedAt: timestamp,
          },
          createdAt: timestamp,
        },
        this.now,
      );

      return {
        submissionId,
        from: current,
        to: targetState,
        recipeId,
        editorNote,
        changedAt: timestamp,
      };
    });
  }
}
