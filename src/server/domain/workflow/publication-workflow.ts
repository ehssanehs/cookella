/**
 * Canonical publication workflow (PRD section 18.1).
 *
 * The eight states below are the single source of truth for both user recipe
 * submissions (`submissions.status` and `recipes.status` CHECK constraints in
 * migrations 0002/0003) and the admin-managed `publication_workflow_states`
 * table. Administrators can relabel, reorder, disable or rewire transitions
 * between these states, but cannot invent states outside this set or delete
 * one — so the admin workflow always mirrors the submission workflow table.
 */

/** States in canonical workflow order (matches the SQL CHECK constraints). */
export const SUBMISSION_WORKFLOW_STATES = [
  'draft',
  'submitted',
  'under_review',
  'changes_requested',
  'approved',
  'published',
  'rejected',
  'archived',
] as const;

export type SubmissionWorkflowState =
  (typeof SUBMISSION_WORKFLOW_STATES)[number];

/** Default transitions; admins can reconfigure these via the admin table. */
export const SUBMISSION_WORKFLOW_TRANSITIONS: Readonly<
  Record<SubmissionWorkflowState, readonly SubmissionWorkflowState[]>
> = Object.freeze({
  draft: Object.freeze(['submitted', 'archived'] as SubmissionWorkflowState[]),
  submitted: Object.freeze(['under_review', 'rejected', 'archived'] as SubmissionWorkflowState[]),
  under_review: Object.freeze([
    'changes_requested',
    'approved',
    'rejected',
    'archived',
  ] as SubmissionWorkflowState[]),
  changes_requested: Object.freeze(['submitted', 'archived'] as SubmissionWorkflowState[]),
  approved: Object.freeze(['published', 'rejected', 'archived'] as SubmissionWorkflowState[]),
  published: Object.freeze(['archived'] as SubmissionWorkflowState[]),
  rejected: Object.freeze(['archived'] as SubmissionWorkflowState[]),
  archived: Object.freeze([]),
});

export interface WorkflowStateDefinition {
  readonly state: SubmissionWorkflowState;
  readonly labelEn: string;
  readonly labelFa: string;
  readonly descriptionEn: string;
  readonly descriptionFa: string;
  readonly position: number;
  readonly allowedNext: readonly SubmissionWorkflowState[];
  readonly isEnabled: boolean;
}

/** Bilingual default labels/descriptions for each state. */
export const DEFAULT_WORKFLOW_STATE_DEFINITIONS: readonly WorkflowStateDefinition[] =
  Object.freeze([
    Object.freeze({
      state: 'draft',
      labelEn: 'Draft',
      labelFa: 'پیش‌نویس',
      descriptionEn: 'Contributor is still preparing the recipe.',
      descriptionFa: 'مشارکت‌کننده هنوز در حال آماده‌سازی دستورپخت است.',
      position: 1,
      allowedNext: SUBMISSION_WORKFLOW_TRANSITIONS.draft,
      isEnabled: true,
    }),
    Object.freeze({
      state: 'submitted',
      labelEn: 'Submitted',
      labelFa: 'ارسال‌شده',
      descriptionEn: 'Submitted for editorial review.',
      descriptionFa: 'برای بررسی تحریریه ارسال شده است.',
      position: 2,
      allowedNext: SUBMISSION_WORKFLOW_TRANSITIONS.submitted,
      isEnabled: true,
    }),
    Object.freeze({
      state: 'under_review',
      labelEn: 'Under review',
      labelFa: 'در حال بررسی',
      descriptionEn: 'An editor is reviewing the submission.',
      descriptionFa: 'ویرایشگر در حال بررسی ارسال است.',
      position: 3,
      allowedNext: SUBMISSION_WORKFLOW_TRANSITIONS.under_review,
      isEnabled: true,
    }),
    Object.freeze({
      state: 'changes_requested',
      labelEn: 'Changes requested',
      labelFa: 'نیازمند اصلاح',
      descriptionEn: 'The contributor must address editorial feedback.',
      descriptionFa: 'مشارکت‌کننده باید بازخورد تحریریه را اعمال کند.',
      position: 4,
      allowedNext: SUBMISSION_WORKFLOW_TRANSITIONS.changes_requested,
      isEnabled: true,
    }),
    Object.freeze({
      state: 'approved',
      labelEn: 'Approved',
      labelFa: 'تأییدشده',
      descriptionEn: 'Approved and ready to publish.',
      descriptionFa: 'تأیید شده و آماده انتشار است.',
      position: 5,
      allowedNext: SUBMISSION_WORKFLOW_TRANSITIONS.approved,
      isEnabled: true,
    }),
    Object.freeze({
      state: 'published',
      labelEn: 'Published',
      labelFa: 'منتشرشده',
      descriptionEn: 'Visible to readers.',
      descriptionFa: 'برای خوانندگان قابل مشاهده است.',
      position: 6,
      allowedNext: SUBMISSION_WORKFLOW_TRANSITIONS.published,
      isEnabled: true,
    }),
    Object.freeze({
      state: 'rejected',
      labelEn: 'Rejected',
      labelFa: 'ردشده',
      descriptionEn: 'Declined by the editorial team.',
      descriptionFa: 'توسط تیم تحریریه رد شده است.',
      position: 7,
      allowedNext: SUBMISSION_WORKFLOW_TRANSITIONS.rejected,
      isEnabled: true,
    }),
    Object.freeze({
      state: 'archived',
      labelEn: 'Archived',
      labelFa: 'بایگانی‌شده',
      descriptionEn: 'Retired from the active workflow.',
      descriptionFa: 'از گردش‌کار فعال خارج شده است.',
      position: 8,
      allowedNext: SUBMISSION_WORKFLOW_TRANSITIONS.archived,
      isEnabled: true,
    }),
  ]);

/** True when `value` is one of the eight canonical workflow states. */
export function isSubmissionWorkflowState(
  value: unknown,
): value is SubmissionWorkflowState {
  return (
    typeof value === 'string' &&
    (SUBMISSION_WORKFLOW_STATES as readonly string[]).includes(value)
  );
}

/** Returns a mutable copy of the default definitions. */
export function createDefaultWorkflowStates(): WorkflowStateDefinition[] {
  return DEFAULT_WORKFLOW_STATE_DEFINITIONS.map((definition) => ({
    ...definition,
    allowedNext: [...definition.allowedNext],
  }));
}

/** Canonical transition check independent of admin overrides. */
export function isCanonicalWorkflowTransition(
  from: unknown,
  to: unknown,
): boolean {
  if (!isSubmissionWorkflowState(from) || !isSubmissionWorkflowState(to)) {
    return false;
  }
  return SUBMISSION_WORKFLOW_TRANSITIONS[from].includes(to);
}
