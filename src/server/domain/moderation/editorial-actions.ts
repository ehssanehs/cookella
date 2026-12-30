/**
 * Moderator editorial actions over user-submitted recipes (PRD sections 16
 * and 20/23).
 *
 * Each action is a thin, authorized intent on top of the publication
 * workflow table:
 *
 *   assign_reviewer  submitted -> under_review (or reassign while under_review)
 *   request_changes  under_review -> changes_requested   (reason required)
 *   approve          under_review -> approved
 *   reject           submitted | under_review | approved -> rejected (reason required)
 *   publish          approved -> published
 *   archive          any non-archived state -> archived
 *
 * The transitions themselves are never hard-coded here: every one is applied
 * through `WorkflowRepository.applyTransition`, which enforces the
 * admin-configured workflow graph and enabled flags. An illegal transition is
 * surfaced as a typed `EditorialConflictError` (HTTP 409) and nothing is
 * written. Every successful action runs in one savepoint that:
 *
 *   1. moves the submission (and its linked recipe) through the workflow,
 *   2. records the reviewer assignment with actor and timestamp,
 *   3. creates a localized in-app notification for the submitter,
 *   4. appends an action-specific `audit_log` entry.
 *
 * Authorization uses the existing `workflow.write` permission, granted to
 * moderators, editors, content admins and super admins. Any other caller —
 * regular users, creators, translators, support staff or anonymous requests —
 * receives `AdminAuthorizationError` (code `FORBIDDEN`) before any SQL runs.
 */
import type { DatabaseSync } from 'node:sqlite';

import {
  AdminAuthorizationError,
  assertAdminPermission,
  hasAdminPermission,
  type AdminActor,
} from '../admin/permissions.ts';
import type { SubmissionWorkflowState } from '../workflow/publication-workflow.ts';
import {
  WorkflowError,
  WorkflowRepository,
  type TransitionResult,
} from '../../repositories/workflow.repository.ts';
import { appendAuditLog } from '../../repositories/audit.repository.ts';
import {
  EditorialRepository,
  type ReviewerAssignmentRecord,
  type SubmissionRecord,
} from '../../repositories/editorial.repository.ts';
import {
  createNotification,
  type NotificationRecord,
} from '../../repositories/notification.repository.ts';
import { isoNow, withSavepoint } from '../../repositories/sql-utils.ts';
import {
  buildEditorialNotificationCopy,
  notificationTypeForAction,
  type EditorialActionName,
} from './strings.ts';

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Typed conflict raised when a moderator action would make a transition that
 * the workflow table does not allow (or that targets/leaves a disabled state).
 * Maps to HTTP 409 `ILLEGAL_TRANSITION`; `workflowCode` preserves the exact
 * workflow-table reason and `from`/`to` carry the attempted edge.
 */
export class EditorialConflictError extends Error {
  readonly code = 'ILLEGAL_TRANSITION' as const;
  readonly status = 409;
  readonly workflowCode: 'INVALID_TRANSITION' | 'STATE_DISABLED';
  readonly from: SubmissionWorkflowState | null;
  readonly to: SubmissionWorkflowState;

  constructor(
    workflowCode: 'INVALID_TRANSITION' | 'STATE_DISABLED',
    from: SubmissionWorkflowState | null,
    to: SubmissionWorkflowState,
    message: string,
  ) {
    super(message);
    this.name = 'EditorialConflictError';
    this.workflowCode = workflowCode;
    this.from = from;
    this.to = to;
  }
}

export function isEditorialConflictError(
  error: unknown,
): error is EditorialConflictError {
  return error instanceof EditorialConflictError;
}

/** Typed validation failure (HTTP 422) for malformed action payloads. */
export class EditorialValidationError extends Error {
  readonly code = 'VALIDATION_ERROR' as const;
  readonly status = 422;
  readonly field: string | null;

  constructor(field: string | null, message: string) {
    super(message);
    this.name = 'EditorialValidationError';
    this.field = field;
  }
}

export function isEditorialValidationError(
  error: unknown,
): error is EditorialValidationError {
  return error instanceof EditorialValidationError;
}

/** Typed not-found failure (HTTP 404) for unknown submissions. */
export class EditorialNotFoundError extends Error {
  readonly code = 'SUBMISSION_NOT_FOUND' as const;
  readonly status = 404;

  constructor(submissionId: number) {
    super(`Submission ${submissionId} does not exist.`);
    this.name = 'EditorialNotFoundError';
  }
}

export function isEditorialNotFoundError(
  error: unknown,
): error is EditorialNotFoundError {
  return error instanceof EditorialNotFoundError;
}

/* -------------------------------------------------------------------------- */
/* Public types                                                               */
/* -------------------------------------------------------------------------- */

export const EDITORIAL_ACTIONS: readonly EditorialActionName[] = Object.freeze([
  'assign_reviewer',
  'request_changes',
  'approve',
  'reject',
  'publish',
  'archive',
]);

export function isEditorialAction(value: unknown): value is EditorialActionName {
  return (
    typeof value === 'string' &&
    (EDITORIAL_ACTIONS as readonly string[]).includes(value)
  );
}

export interface EditorialActionInput {
  readonly submissionId: number;
  readonly reviewerId?: number | null;
  readonly reason?: string | null;
  readonly note?: string | null;
}

export interface EditorialActionResult {
  readonly submissionId: number;
  readonly recipeId: number | null;
  readonly action: EditorialActionName;
  readonly from: SubmissionWorkflowState;
  readonly to: SubmissionWorkflowState;
  readonly changedAt: string;
  readonly editorNote: string | null;
  readonly reason: string | null;
  readonly assignment: ReviewerAssignmentRecord | null;
  readonly notification: NotificationRecord;
  readonly auditId: number;
  readonly actorId: number;
  readonly submitterId: number;
}

interface ActionSpec {
  readonly target: SubmissionWorkflowState;
  readonly requiresReviewer: boolean;
  readonly requiresReason: boolean;
  readonly allowsReassign: boolean;
}

const ACTION_SPECS: Readonly<Record<EditorialActionName, ActionSpec>> =
  Object.freeze({
    assign_reviewer: Object.freeze({
      target: 'under_review',
      requiresReviewer: true,
      requiresReason: false,
      allowsReassign: true,
    }),
    request_changes: Object.freeze({
      target: 'changes_requested',
      requiresReviewer: false,
      requiresReason: true,
      allowsReassign: false,
    }),
    approve: Object.freeze({
      target: 'approved',
      requiresReviewer: false,
      requiresReason: false,
      allowsReassign: false,
    }),
    reject: Object.freeze({
      target: 'rejected',
      requiresReviewer: false,
      requiresReason: true,
      allowsReassign: false,
    }),
    publish: Object.freeze({
      target: 'published',
      requiresReviewer: false,
      requiresReason: false,
      allowsReassign: false,
    }),
    archive: Object.freeze({
      target: 'archived',
      requiresReviewer: false,
      requiresReason: false,
      allowsReassign: false,
    }),
  });

const MAX_TEXT_LENGTH = 2000;

function requireReason(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new EditorialValidationError(
      'reason',
      'A non-empty reason is required for this editorial action.',
    );
  }
  const trimmed = value.trim();
  if (trimmed.length > MAX_TEXT_LENGTH) {
    throw new EditorialValidationError(
      'reason',
      `Reason must be at most ${MAX_TEXT_LENGTH} characters.`,
    );
  }
  return trimmed;
}

function optionalNote(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new EditorialValidationError('note', 'Note must be a string.');
  }
  const trimmed = value.trim();
  if (trimmed.length > MAX_TEXT_LENGTH) {
    throw new EditorialValidationError(
      'note',
      `Note must be at most ${MAX_TEXT_LENGTH} characters.`,
    );
  }
  return trimmed === '' ? null : trimmed;
}

function requirePositiveInt(value: unknown, field: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value <= 0
  ) {
    throw new EditorialValidationError(
      field,
      `${field} must be a positive integer.`,
    );
  }
  return value;
}

/* -------------------------------------------------------------------------- */
/* Service                                                                    */
/* -------------------------------------------------------------------------- */

export interface EditorialModerationOptions {
  readonly now?: () => Date;
}

export class EditorialModerationService {
  private readonly db: DatabaseSync;
  private readonly now: () => Date;
  private readonly workflow: WorkflowRepository;
  readonly repository: EditorialRepository;

  constructor(db: DatabaseSync, options: EditorialModerationOptions = {}) {
    this.db = db;
    this.now = options.now ?? (() => new Date());
    this.workflow = new WorkflowRepository(db, { now: this.now });
    this.repository = new EditorialRepository(db);
  }

  /* ------------------------------ Actions -------------------------------- */

  assignReviewer(
    actor: AdminActor,
    submissionId: number,
    input: { readonly reviewerId: number; readonly note?: string | null },
  ): EditorialActionResult {
    return this.execute(actor, 'assign_reviewer', {
      submissionId,
      reviewerId: input?.reviewerId,
      note: input?.note,
    });
  }

  requestChanges(
    actor: AdminActor,
    submissionId: number,
    input: { readonly reason: string; readonly note?: string | null },
  ): EditorialActionResult {
    return this.execute(actor, 'request_changes', {
      submissionId,
      reason: input?.reason,
      note: input?.note,
    });
  }

  approve(
    actor: AdminActor,
    submissionId: number,
    input: { readonly note?: string | null } = {},
  ): EditorialActionResult {
    return this.execute(actor, 'approve', {
      submissionId,
      note: input?.note,
    });
  }

  reject(
    actor: AdminActor,
    submissionId: number,
    input: { readonly reason: string; readonly note?: string | null },
  ): EditorialActionResult {
    return this.execute(actor, 'reject', {
      submissionId,
      reason: input?.reason,
      note: input?.note,
    });
  }

  publish(
    actor: AdminActor,
    submissionId: number,
    input: { readonly note?: string | null } = {},
  ): EditorialActionResult {
    return this.execute(actor, 'publish', {
      submissionId,
      note: input?.note,
    });
  }

  archive(
    actor: AdminActor,
    submissionId: number,
    input: { readonly note?: string | null } = {},
  ): EditorialActionResult {
    return this.execute(actor, 'archive', {
      submissionId,
      note: input?.note,
    });
  }

  /* ------------------------------ Core ----------------------------------- */

  execute(
    actor: AdminActor,
    action: EditorialActionName,
    input: EditorialActionInput,
  ): EditorialActionResult {
    // Authorization runs before any validation or SQL so unauthorized
    // callers always receive FORBIDDEN and can never probe state.
    assertAdminPermission(actor, 'workflow.write');

    if (!isEditorialAction(action)) {
      throw new EditorialValidationError(
        'action',
        `Unknown editorial action "${String(action)}".`,
      );
    }
    const spec = ACTION_SPECS[action];

    if (input === null || typeof input !== 'object') {
      throw new EditorialValidationError(null, 'Action input must be an object.');
    }
    const submissionId = requirePositiveInt(input.submissionId, 'submissionId');

    let reviewerId: number | null = null;
    let reviewerName: string | null = null;
    if (spec.requiresReviewer) {
      reviewerId = requirePositiveInt(input.reviewerId, 'reviewerId');
      const reviewer = this.repository.getUser(reviewerId);
      if (reviewer === null) {
        throw new EditorialValidationError(
          'reviewerId',
          `Reviewer ${reviewerId} does not exist.`,
        );
      }
      if (!hasAdminPermission(reviewer.role, 'workflow.write')) {
        throw new EditorialValidationError(
          'reviewerId',
          `User ${reviewerId} is not allowed to review submissions.`,
        );
      }
      reviewerName = reviewer.displayName;
    }

    const reason = spec.requiresReason ? requireReason(input.reason) : null;
    const note = optionalNote(input.note);

    return withSavepoint(this.db, () => {
      const submission = this.repository.getSubmission(submissionId);
      if (submission === null) {
        throw new EditorialNotFoundError(submissionId);
      }
      const beforeAssignment = this.repository.getLatestAssignment(submissionId);

      const transitionNote =
        reason !== null ? reason : note === null ? undefined : note;
      const result = this.applyActionTransition(
        actor,
        action,
        spec,
        submission,
        transitionNote,
      );

      const timestamp = result.changedAt;
      let assignment: ReviewerAssignmentRecord | null = null;
      if (action === 'assign_reviewer' && reviewerId !== null) {
        assignment = this.repository.recordAssignment({
          submissionId,
          reviewerId,
          assignedBy: actor.id,
          assignedAt: timestamp,
          note,
        });
      }

      const submitter = this.repository.getUser(submission.userId);
      const locale = submitter?.preferredLanguage === 'fa' ? 'fa' : 'en';
      const copy = buildEditorialNotificationCopy(locale, action, {
        submissionTitle: submission.title,
        reason,
        note,
        reviewerName,
      });
      const notification = createNotification(
        this.db,
        {
          userId: submission.userId,
          type: notificationTypeForAction(action),
          title: copy.title,
          body: copy.body,
          data: {
            submissionId,
            action,
            from: result.from,
            to: result.to,
            locale,
            reviewerId,
            reviewerName,
            reason,
            note,
          },
          channel: 'in_app',
          createdAt: timestamp,
        },
        this.now,
      );

      const afterAssignedEditorId =
        assignment !== null ? assignment.reviewerId : submission.assignedEditorId;
      const auditId = appendAuditLog(
        this.db,
        {
          actorId: actor.id,
          action: `moderation.${action}`,
          entityType: 'submission',
          entityId: String(submissionId),
          beforeState: {
            status: submission.status,
            assignedEditorId: submission.assignedEditorId,
            editorNotes: submission.editorNotes,
            assignmentId: beforeAssignment?.id ?? null,
          },
          afterState: {
            status: result.to,
            action,
            assignedEditorId: afterAssignedEditorId,
            reviewerId,
            assignmentId: assignment?.id ?? null,
            assignedAt: assignment?.assignedAt ?? null,
            editorNote: result.editorNote,
            reason,
            note,
            notificationId: notification.id,
            locale,
            changedAt: timestamp,
          },
          createdAt: timestamp,
        },
        this.now,
      );

      return {
        submissionId,
        recipeId: result.recipeId,
        action,
        from: result.from,
        to: result.to,
        changedAt: timestamp,
        editorNote: result.editorNote,
        reason,
        assignment,
        notification,
        auditId,
        actorId: actor.id,
        submitterId: submission.userId,
      };
    });
  }

  /**
   * Applies the workflow transition for an action, translating workflow-table
   * rejections into the typed conflict error. Reassigning a reviewer while the
   * submission is already `under_review` keeps the state and only refreshes
   * the optional editor note.
   */
  private applyActionTransition(
    actor: AdminActor,
    action: EditorialActionName,
    spec: ActionSpec,
    submission: SubmissionRecord,
    note: string | null | undefined,
  ): TransitionResult {
    const current = submission.status as SubmissionWorkflowState;

    if (
      action === 'assign_reviewer' &&
      spec.allowsReassign &&
      current === 'under_review'
    ) {
      const timestamp = isoNow(this.now);
      const editorNote =
        note === undefined ? submission.editorNotes : note;
      if (note !== undefined) {
        this.repository.setEditorNotes(submission.id, editorNote, timestamp);
      }
      return {
        submissionId: submission.id,
        from: 'under_review',
        to: 'under_review',
        recipeId: submission.recipeId,
        editorNote,
        changedAt: timestamp,
      };
    }

    try {
      return this.workflow.applyTransition(
        actor,
        submission.id,
        spec.target,
        note === undefined ? {} : { note },
      );
    } catch (error) {
      if (error instanceof WorkflowError) {
        if (
          error.code === 'INVALID_TRANSITION' ||
          error.code === 'STATE_DISABLED'
        ) {
          throw new EditorialConflictError(
            error.code,
            current,
            spec.target,
            `Submission ${submission.id} cannot move from "${current}" to "${spec.target}" via ${action}.`,
          );
        }
        if (error.code === 'SUBMISSION_NOT_FOUND') {
          throw new EditorialNotFoundError(submission.id);
        }
        throw new EditorialValidationError(null, error.message);
      }
      throw error;
    }
  }
}

export { AdminAuthorizationError };
