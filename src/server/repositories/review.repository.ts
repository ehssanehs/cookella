/**
 * SQLite repository for written recipe reviews, cooking-success outcome
 * reports and moderation issue reports (PRD sections 19 and 21).
 *
 * Owns every table and query behind:
 *  - written reviews attached to a user and a recipe: one review per
 *    (recipe, user) pair, edited in place, with an optional 1-5 rating,
 *    optional title, required body, language and a nullable photo attachment
 *    reference column (the upload-safety task stores the attachment metadata
 *    separately and links it through `photo_attachment_id`),
 *  - cooking-success outcome reports (`success` / `partial` / `failed`) with
 *    optional notes, counted per outcome independently from review ratings,
 *  - moderation report items for wrong instructions or missing ingredients
 *    (and other moderation reasons) filed against recipes, reviews or any
 *    other supported target type.
 *
 * The repository never opens its own connection: callers pass an open
 * `node:sqlite` `DatabaseSync` handle, and tables are created idempotently so
 * the repository works on a fresh database as well as on an existing Cookella
 * connection. Tables are namespaced (`recipe_reviews`, `cooking_success_reports`,
 * `moderation_reports`) so they never collide with the integer-keyed `reviews`
 * and `reports` tables declared in the versioned migrations, and no foreign
 * keys are declared so the module stays usable in isolation before the user
 * and recipe aggregates exist.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

/* -------------------------------------------------------------------------- */
/* Schema                                                                     */
/* -------------------------------------------------------------------------- */

export const RECIPE_REVIEWS_TABLE = 'recipe_reviews';
export const COOKING_SUCCESS_REPORTS_TABLE = 'cooking_success_reports';
export const MODERATION_REPORTS_TABLE = 'moderation_reports';

/** Idempotent DDL for every table owned by this module and its indexes. */
export const REVIEWS_DDL = `
CREATE TABLE IF NOT EXISTS ${RECIPE_REVIEWS_TABLE} (
  id TEXT PRIMARY KEY,
  recipe_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  rating INTEGER CHECK (rating IS NULL OR (rating BETWEEN 1 AND 5)),
  title TEXT,
  body TEXT NOT NULL,
  language TEXT NOT NULL DEFAULT 'en' CHECK (language IN ('en', 'fa')),
  status TEXT NOT NULL DEFAULT 'published'
    CHECK (status IN ('pending', 'published', 'hidden', 'removed')),
  photo_attachment_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (recipe_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_recipe_reviews_recipe
  ON ${RECIPE_REVIEWS_TABLE} (recipe_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_recipe_reviews_user
  ON ${RECIPE_REVIEWS_TABLE} (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS ${COOKING_SUCCESS_REPORTS_TABLE} (
  id TEXT PRIMARY KEY,
  recipe_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('success', 'partial', 'failed')),
  notes TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cooking_success_reports_recipe
  ON ${COOKING_SUCCESS_REPORTS_TABLE} (recipe_id, outcome, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cooking_success_reports_user
  ON ${COOKING_SUCCESS_REPORTS_TABLE} (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS ${MODERATION_REPORTS_TABLE} (
  id TEXT PRIMARY KEY,
  reporter_id TEXT NOT NULL,
  target_type TEXT NOT NULL
    CHECK (target_type IN ('recipe', 'review', 'comment', 'submission', 'user', 'collection')),
  target_id TEXT NOT NULL,
  reason TEXT NOT NULL
    CHECK (reason IN ('wrong_instructions', 'missing_ingredient', 'spam', 'abuse',
                      'copyright', 'safety', 'inaccurate_allergen', 'other')),
  details TEXT,
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'reviewing', 'resolved', 'dismissed')),
  resolution_note TEXT,
  resolved_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_moderation_reports_target
  ON ${MODERATION_REPORTS_TABLE} (target_type, target_id);
CREATE INDEX IF NOT EXISTS idx_moderation_reports_status
  ON ${MODERATION_REPORTS_TABLE} (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_moderation_reports_reporter
  ON ${MODERATION_REPORTS_TABLE} (reporter_id, created_at DESC);
`;

/* -------------------------------------------------------------------------- */
/* Limits, enumerations                                                       */
/* -------------------------------------------------------------------------- */

/** Longest accepted review title, in characters. */
export const MAX_REVIEW_TITLE_LENGTH = 120;
/** Longest accepted review body, in characters. */
export const MAX_REVIEW_BODY_LENGTH = 4000;
/** Longest accepted cooking-success note, in characters. */
export const MAX_SUCCESS_NOTE_LENGTH = 1000;
/** Longest accepted moderation report detail text, in characters. */
export const MAX_REPORT_DETAILS_LENGTH = 2000;

export const SUPPORTED_LANGUAGES = ['en', 'fa'] as const;
export type ReviewLanguage = (typeof SUPPORTED_LANGUAGES)[number];

export const REVIEW_STATUSES = ['pending', 'published', 'hidden', 'removed'] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

export const COOKING_SUCCESS_OUTCOMES = ['success', 'partial', 'failed'] as const;
export type CookingSuccessOutcome = (typeof COOKING_SUCCESS_OUTCOMES)[number];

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

/** Reasons that describe a problem with a recipe's instructions or ingredients. */
export const RECIPE_ISSUE_REASONS = ['wrong_instructions', 'missing_ingredient'] as const;
export type RecipeIssueReason = (typeof RECIPE_ISSUE_REASONS)[number];

export const REPORT_STATUSES = ['open', 'reviewing', 'resolved', 'dismissed'] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

export type ReviewErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_RATING'
  | 'INVALID_LANGUAGE'
  | 'INVALID_REVIEW_STATUS'
  | 'INVALID_OUTCOME'
  | 'INVALID_TARGET_TYPE'
  | 'INVALID_REASON'
  | 'INVALID_REPORT_STATUS'
  | 'TITLE_TOO_LONG'
  | 'BODY_TOO_LONG'
  | 'NOTE_TOO_LONG'
  | 'DETAILS_TOO_LONG'
  | 'REVIEW_NOT_FOUND'
  | 'SUCCESS_REPORT_NOT_FOUND'
  | 'REPORT_NOT_FOUND';

/** Typed error raised for invalid review/report input or missing records. */
export class ReviewError extends Error {
  readonly code: ReviewErrorCode;

  constructor(code: ReviewErrorCode, message: string) {
    super(message);
    this.name = 'ReviewError';
    this.code = code;
  }
}

/** Type guard for errors raised intentionally by this module. */
export function isReviewError(value: unknown): value is ReviewError {
  return value instanceof ReviewError;
}

/* -------------------------------------------------------------------------- */
/* Public record types                                                        */
/* -------------------------------------------------------------------------- */

export interface ReviewRecord {
  id: string;
  recipeId: string;
  userId: string;
  rating: number | null;
  title: string | null;
  body: string;
  language: ReviewLanguage;
  status: ReviewStatus;
  /** Upload attachment id of the review photo, or null when none is attached. */
  photoAttachmentId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertReviewInput {
  recipeId: string;
  userId: string;
  /** Review body; required and trimmed. Limited to MAX_REVIEW_BODY_LENGTH. */
  body: string;
  /** Optional title; `null` clears it on update, `undefined` keeps it. */
  title?: string | null;
  /** Optional 1-5 rating; `null` clears it on update, `undefined` keeps it. */
  rating?: number | null;
  /** Review language, defaults to `en` on create. */
  language?: ReviewLanguage;
  /** Attachment id of an uploaded review photo; nullable. */
  photoAttachmentId?: string | null;
}

export interface ListReviewsOptions {
  /** Defaults to `'published'`; pass `'all'` to include hidden/pending/removed. */
  status?: ReviewStatus | 'all';
  limit?: number;
  offset?: number;
}

export interface CookingSuccessReportRecord {
  id: string;
  recipeId: string;
  userId: string;
  outcome: CookingSuccessOutcome;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateCookingSuccessReportInput {
  recipeId: string;
  userId: string;
  outcome: CookingSuccessOutcome;
  notes?: string | null;
}

export interface ListCookingSuccessReportsOptions {
  outcome?: CookingSuccessOutcome;
  limit?: number;
  offset?: number;
}

export interface CookingSuccessOutcomeCounts {
  success: number;
  partial: number;
  failed: number;
  total: number;
}

export interface ModerationReportRecord {
  id: string;
  reporterId: string;
  targetType: ReportTargetType;
  targetId: string;
  reason: ReportReason;
  details: string | null;
  status: ReportStatus;
  resolutionNote: string | null;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateReportInput {
  reporterId: string;
  targetType: ReportTargetType;
  targetId: string;
  reason: ReportReason;
  details?: string | null;
}

export interface ReportRecipeIssueInput {
  reporterId: string;
  recipeId: string;
  reason: RecipeIssueReason;
  details?: string | null;
}

export interface ListReportsOptions {
  status?: ReportStatus | 'all';
  targetType?: ReportTargetType;
  targetId?: string;
  reason?: ReportReason;
  limit?: number;
  offset?: number;
}

export interface ReportPage {
  items: ModerationReportRecord[];
  total: number;
  limit: number;
  offset: number;
}

export interface RecipeFeedbackSummary {
  recipeId: string;
  /** Published reviews on the recipe. */
  reviewCount: number;
  /** Published reviews that carry a numeric rating. */
  ratingCount: number;
  /** Arithmetic mean of review ratings (published, rated), or null. */
  averageRating: number | null;
  /** Cooking-success reports by outcome, counted separately from ratings. */
  successReports: CookingSuccessOutcomeCounts;
}

export interface ReviewRepositoryOptions {
  /** Clock used for every timestamp; injectable for deterministic tests. */
  now?: () => Date;
  /** Id generator for reviews, success reports and moderation reports. */
  idFactory?: () => string;
}

/* -------------------------------------------------------------------------- */
/* Row shapes                                                                 */
/* -------------------------------------------------------------------------- */

interface ReviewRow {
  id: string;
  recipe_id: string;
  user_id: string;
  rating: number | null;
  title: string | null;
  body: string;
  language: string;
  status: string;
  photo_attachment_id: string | null;
  created_at: string;
  updated_at: string;
}

interface SuccessReportRow {
  id: string;
  recipe_id: string;
  user_id: string;
  outcome: string;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

interface ModerationReportRow {
  id: string;
  reporter_id: string;
  target_type: string;
  target_id: string;
  reason: string;
  details: string | null;
  status: string;
  resolution_note: string | null;
  resolved_at: string | null;
  created_at: string;
  updated_at: string;
}

function rowToReview(row: ReviewRow): ReviewRecord {
  return {
    id: row.id,
    recipeId: row.recipe_id,
    userId: row.user_id,
    rating: row.rating === null ? null : Number(row.rating),
    title: row.title,
    body: row.body,
    language: row.language as ReviewLanguage,
    status: row.status as ReviewStatus,
    photoAttachmentId: row.photo_attachment_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToSuccessReport(row: SuccessReportRow): CookingSuccessReportRecord {
  return {
    id: row.id,
    recipeId: row.recipe_id,
    userId: row.user_id,
    outcome: row.outcome as CookingSuccessOutcome,
    notes: row.notes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToModerationReport(row: ModerationReportRow): ModerationReportRecord {
  return {
    id: row.id,
    reporterId: row.reporter_id,
    targetType: row.target_type as ReportTargetType,
    targetId: row.target_id,
    reason: row.reason as ReportReason,
    details: row.details,
    status: row.status as ReportStatus,
    resolutionNote: row.resolution_note,
    resolvedAt: row.resolved_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/* -------------------------------------------------------------------------- */
/* Input normalisation                                                        */
/* -------------------------------------------------------------------------- */

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value);
}

function requireId(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ReviewError('INVALID_INPUT', `${label} must be a non-empty string.`);
  }
  return value;
}

function requireBody(value: unknown): string {
  if (typeof value !== 'string') {
    throw new ReviewError('INVALID_INPUT', 'body must be a non-empty string.');
  }
  const trimmed = value.trim();
  if (trimmed === '') {
    throw new ReviewError('INVALID_INPUT', 'body must be a non-empty string.');
  }
  if (trimmed.length > MAX_REVIEW_BODY_LENGTH) {
    throw new ReviewError(
      'BODY_TOO_LONG',
      `body must be at most ${MAX_REVIEW_BODY_LENGTH} characters.`,
    );
  }
  return trimmed;
}

function normalizeOptionalTitle(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new ReviewError('INVALID_INPUT', 'title must be a string when provided.');
  }
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (trimmed.length > MAX_REVIEW_TITLE_LENGTH) {
    throw new ReviewError(
      'TITLE_TOO_LONG',
      `title must be at most ${MAX_REVIEW_TITLE_LENGTH} characters.`,
    );
  }
  return trimmed;
}

function normalizeOptionalRating(value: unknown, label: string): number | null {
  if (value === undefined || value === null) return null;
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > 5
  ) {
    throw new ReviewError('INVALID_RATING', `${label} must be an integer between 1 and 5.`);
  }
  return value;
}

function normalizeLanguage(value: unknown, fallback: ReviewLanguage): ReviewLanguage {
  if (value === undefined || value === null) return fallback;
  if (!isOneOf(value, SUPPORTED_LANGUAGES)) {
    throw new ReviewError('INVALID_LANGUAGE', "language must be 'en' or 'fa'.");
  }
  return value;
}

function normalizeReviewStatus(value: unknown): ReviewStatus {
  if (!isOneOf(value, REVIEW_STATUSES)) {
    throw new ReviewError(
      'INVALID_REVIEW_STATUS',
      "status must be 'pending', 'published', 'hidden' or 'removed'.",
    );
  }
  return value;
}

function normalizeOutcome(value: unknown): CookingSuccessOutcome {
  if (!isOneOf(value, COOKING_SUCCESS_OUTCOMES)) {
    throw new ReviewError(
      'INVALID_OUTCOME',
      "outcome must be 'success', 'partial' or 'failed'.",
    );
  }
  return value;
}

function normalizeOptionalText(
  value: unknown,
  label: string,
  maxLength: number,
  code: 'NOTE_TOO_LONG' | 'DETAILS_TOO_LONG',
): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new ReviewError('INVALID_INPUT', `${label} must be a string when provided.`);
  }
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (trimmed.length > maxLength) {
    throw new ReviewError(code, `${label} must be at most ${maxLength} characters.`);
  }
  return trimmed;
}

function normalizeOptionalAttachmentId(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new ReviewError('INVALID_INPUT', 'photoAttachmentId must be a string when provided.');
  }
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (trimmed.length > 128) {
    throw new ReviewError('INVALID_INPUT', 'photoAttachmentId must be at most 128 characters.');
  }
  return trimmed;
}

function normalizeTargetType(value: unknown): ReportTargetType {
  if (!isOneOf(value, REPORT_TARGET_TYPES)) {
    throw new ReviewError(
      'INVALID_TARGET_TYPE',
      `targetType must be one of: ${REPORT_TARGET_TYPES.join(', ')}.`,
    );
  }
  return value;
}

function normalizeReason(value: unknown): ReportReason {
  if (!isOneOf(value, REPORT_REASONS)) {
    throw new ReviewError(
      'INVALID_REASON',
      `reason must be one of: ${REPORT_REASONS.join(', ')}.`,
    );
  }
  return value;
}

function normalizeReportStatus(value: unknown): ReportStatus {
  if (!isOneOf(value, REPORT_STATUSES)) {
    throw new ReviewError(
      'INVALID_REPORT_STATUS',
      "status must be 'open', 'reviewing', 'resolved' or 'dismissed'.",
    );
  }
  return value;
}

function normalizeLimit(value: unknown, fallback: number, max: number): number {
  if (value === undefined || value === null) return fallback;
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > max
  ) {
    throw new ReviewError(
      'INVALID_INPUT',
      `limit must be an integer between 0 and ${max}.`,
    );
  }
  return value;
}

function normalizeOffset(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new ReviewError('INVALID_INPUT', 'offset must be a non-negative integer.');
  }
  return value;
}

/* -------------------------------------------------------------------------- */
/* Repository                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * SQLite-backed repository for reviews, cooking-success reports and
 * moderation issue reports over an open `node:sqlite` handle.
 */
export class ReviewRepository {
  private readonly db: DatabaseSync;
  private readonly now: () => Date;
  private readonly idFactory: () => string;

  constructor(db: DatabaseSync, options: ReviewRepositoryOptions = {}) {
    this.db = db;
    this.now = options.now ?? (() => new Date());
    this.idFactory = options.idFactory ?? randomUUID;
    this.db.exec(REVIEWS_DDL);
  }

  private nowIso(): string {
    return this.now().toISOString();
  }

  /* ---------------------------------------------------------------------- */
  /* Written reviews                                                        */
  /* ---------------------------------------------------------------------- */

  /**
   * Creates a review for a (recipe, user) pair, or edits the existing one.
   * A user can hold at most one review per recipe: the second call updates
   * the stored row in place, keeping its id, createdAt and status.
   *
   * On update, `title`, `rating` and `photoAttachmentId` follow PATCH
   * semantics: `undefined` keeps the stored value, `null` clears it.
   * `body` is always required and replaces the previous text.
   */
  upsertReview(input: UpsertReviewInput): ReviewRecord {
    if (input === null || typeof input !== 'object') {
      throw new ReviewError('INVALID_INPUT', 'Review input must be an object.');
    }
    const recipeId = requireId(input.recipeId, 'recipeId');
    const userId = requireId(input.userId, 'userId');
    const body = requireBody(input.body);

    const existing = this.getReviewByUserAndRecipe(recipeId, userId);
    const ts = this.nowIso();

    if (existing === null) {
      const title = normalizeOptionalTitle(input.title);
      const rating = normalizeOptionalRating(input.rating, 'rating');
      const language = normalizeLanguage(input.language, 'en');
      const photoAttachmentId = normalizeOptionalAttachmentId(input.photoAttachmentId);
      const id = this.idFactory();
      this.db
        .prepare(
          `INSERT INTO ${RECIPE_REVIEWS_TABLE}
             (id, recipe_id, user_id, rating, title, body, language, status,
              photo_attachment_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'published', ?, ?, ?)`,
        )
        .run(
          id,
          recipeId,
          userId,
          rating,
          title,
          body,
          language,
          photoAttachmentId,
          ts,
          ts,
        );
      return this.getReview(id) as ReviewRecord;
    }

    const title =
      input.title === undefined ? existing.title : normalizeOptionalTitle(input.title);
    const rating =
      input.rating === undefined
        ? existing.rating
        : normalizeOptionalRating(input.rating, 'rating');
    const language =
      input.language === undefined
        ? existing.language
        : normalizeLanguage(input.language, existing.language);
    const photoAttachmentId =
      input.photoAttachmentId === undefined
        ? existing.photoAttachmentId
        : normalizeOptionalAttachmentId(input.photoAttachmentId);

    this.db
      .prepare(
        `UPDATE ${RECIPE_REVIEWS_TABLE}
            SET rating = ?, title = ?, body = ?, language = ?,
                photo_attachment_id = ?, updated_at = ?
          WHERE id = ?`,
      )
      .run(rating, title, body, language, photoAttachmentId, ts, existing.id);
    return this.getReview(existing.id) as ReviewRecord;
  }

  getReview(id: string): ReviewRecord | null {
    const reviewId = requireId(id, 'reviewId');
    const row = this.db
      .prepare(`SELECT * FROM ${RECIPE_REVIEWS_TABLE} WHERE id = ?`)
      .get(reviewId) as ReviewRow | undefined;
    return row === undefined ? null : rowToReview(row);
  }

  /** Returns the user's single review for the recipe, or null. */
  getReviewByUserAndRecipe(recipeId: string, userId: string): ReviewRecord | null {
    const recipe = requireId(recipeId, 'recipeId');
    const user = requireId(userId, 'userId');
    const row = this.db
      .prepare(
        `SELECT * FROM ${RECIPE_REVIEWS_TABLE} WHERE recipe_id = ? AND user_id = ?`,
      )
      .get(recipe, user) as ReviewRow | undefined;
    return row === undefined ? null : rowToReview(row);
  }

  /** Lists a recipe's reviews, newest first. Publicly only published ones. */
  listRecipeReviews(
    recipeId: string,
    options: ListReviewsOptions = {},
  ): ReviewRecord[] {
    const recipe = requireId(recipeId, 'recipeId');
    if (options === null || typeof options !== 'object') {
      throw new ReviewError('INVALID_INPUT', 'List options must be an object.');
    }
    const status = options.status ?? 'published';
    if (status !== 'all' && !isOneOf(status, REVIEW_STATUSES)) {
      throw new ReviewError(
        'INVALID_REVIEW_STATUS',
        `Invalid status filter: ${String(status)}.`,
      );
    }
    const limit = normalizeLimit(options.limit, 100, 500);
    const offset = normalizeOffset(options.offset);
    const params: string[] = [recipe];
    let statusClause = '';
    if (status !== 'all') {
      statusClause = ' AND status = ?';
      params.push(status);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM ${RECIPE_REVIEWS_TABLE}
          WHERE recipe_id = ?${statusClause}
          ORDER BY created_at DESC, rowid DESC
          LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as unknown as ReviewRow[];
    return rows.map(rowToReview);
  }

  /** Lists a user's reviews across recipes, newest first. */
  listUserReviews(userId: string, options: ListReviewsOptions = {}): ReviewRecord[] {
    const user = requireId(userId, 'userId');
    if (options === null || typeof options !== 'object') {
      throw new ReviewError('INVALID_INPUT', 'List options must be an object.');
    }
    const status = options.status ?? 'all';
    if (status !== 'all' && !isOneOf(status, REVIEW_STATUSES)) {
      throw new ReviewError(
        'INVALID_REVIEW_STATUS',
        `Invalid status filter: ${String(status)}.`,
      );
    }
    const limit = normalizeLimit(options.limit, 100, 500);
    const offset = normalizeOffset(options.offset);
    const params: string[] = [user];
    let statusClause = '';
    if (status !== 'all') {
      statusClause = ' AND status = ?';
      params.push(status);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM ${RECIPE_REVIEWS_TABLE}
          WHERE user_id = ?${statusClause}
          ORDER BY created_at DESC, rowid DESC
          LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as unknown as ReviewRow[];
    return rows.map(rowToReview);
  }

  /** Moderator action: changes a review's visibility status. */
  setReviewStatus(id: string, status: ReviewStatus): ReviewRecord {
    const reviewId = requireId(id, 'reviewId');
    const next = normalizeReviewStatus(status);
    const existing = this.getReview(reviewId);
    if (existing === null) {
      throw new ReviewError('REVIEW_NOT_FOUND', `Review ${reviewId} does not exist.`);
    }
    this.db
      .prepare(
        `UPDATE ${RECIPE_REVIEWS_TABLE} SET status = ?, updated_at = ? WHERE id = ?`,
      )
      .run(next, this.nowIso(), reviewId);
    return this.getReview(reviewId) as ReviewRecord;
  }

  /**
   * Links or clears the uploaded photo attachment reference for a review.
   * Attachment metadata lives in the upload-safety repository; this column
   * only stores the opaque attachment id.
   */
  setReviewPhotoAttachment(
    id: string,
    attachmentId: string | null,
  ): ReviewRecord {
    const reviewId = requireId(id, 'reviewId');
    const ref = normalizeOptionalAttachmentId(attachmentId);
    const existing = this.getReview(reviewId);
    if (existing === null) {
      throw new ReviewError('REVIEW_NOT_FOUND', `Review ${reviewId} does not exist.`);
    }
    this.db
      .prepare(
        `UPDATE ${RECIPE_REVIEWS_TABLE}
            SET photo_attachment_id = ?, updated_at = ?
          WHERE id = ?`,
      )
      .run(ref, this.nowIso(), reviewId);
    return this.getReview(reviewId) as ReviewRecord;
  }

  deleteReview(id: string): boolean {
    const reviewId = requireId(id, 'reviewId');
    const result = this.db
      .prepare(`DELETE FROM ${RECIPE_REVIEWS_TABLE} WHERE id = ?`)
      .run(reviewId);
    return Number(result.changes) > 0;
  }

  /* ---------------------------------------------------------------------- */
  /* Cooking-success outcome reports                                        */
  /* ---------------------------------------------------------------------- */

  /** Records how a cooking attempt went: success, partial or failed. */
  createCookingSuccessReport(
    input: CreateCookingSuccessReportInput,
  ): CookingSuccessReportRecord {
    if (input === null || typeof input !== 'object') {
      throw new ReviewError('INVALID_INPUT', 'Cooking-success report input must be an object.');
    }
    const recipeId = requireId(input.recipeId, 'recipeId');
    const userId = requireId(input.userId, 'userId');
    const outcome = normalizeOutcome(input.outcome);
    const notes = normalizeOptionalText(
      input.notes,
      'notes',
      MAX_SUCCESS_NOTE_LENGTH,
      'NOTE_TOO_LONG',
    );
    const id = this.idFactory();
    const ts = this.nowIso();
    this.db
      .prepare(
        `INSERT INTO ${COOKING_SUCCESS_REPORTS_TABLE}
           (id, recipe_id, user_id, outcome, notes, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, recipeId, userId, outcome, notes, ts, ts);
    return this.getCookingSuccessReport(id) as CookingSuccessReportRecord;
  }

  getCookingSuccessReport(id: string): CookingSuccessReportRecord | null {
    const reportId = requireId(id, 'reportId');
    const row = this.db
      .prepare(`SELECT * FROM ${COOKING_SUCCESS_REPORTS_TABLE} WHERE id = ?`)
      .get(reportId) as SuccessReportRow | undefined;
    return row === undefined ? null : rowToSuccessReport(row);
  }

  /** Lists cooking-success reports for a recipe, newest first. */
  listCookingSuccessReports(
    recipeId: string,
    options: ListCookingSuccessReportsOptions = {},
  ): CookingSuccessReportRecord[] {
    const recipe = requireId(recipeId, 'recipeId');
    if (options === null || typeof options !== 'object') {
      throw new ReviewError('INVALID_INPUT', 'List options must be an object.');
    }
    const limit = normalizeLimit(options.limit, 100, 500);
    const offset = normalizeOffset(options.offset);
    const params: string[] = [recipe];
    let outcomeClause = '';
    if (options.outcome !== undefined) {
      outcomeClause = ' AND outcome = ?';
      params.push(normalizeOutcome(options.outcome));
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM ${COOKING_SUCCESS_REPORTS_TABLE}
          WHERE recipe_id = ?${outcomeClause}
          ORDER BY created_at DESC, rowid DESC
          LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as unknown as SuccessReportRow[];
    return rows.map(rowToSuccessReport);
  }

  /** Counts a recipe's cooking-success reports per outcome. */
  countCookingSuccessReports(recipeId: string): CookingSuccessOutcomeCounts {
    const recipe = requireId(recipeId, 'recipeId');
    const rows = this.db
      .prepare(
        `SELECT outcome, COUNT(*) AS total
           FROM ${COOKING_SUCCESS_REPORTS_TABLE}
          WHERE recipe_id = ?
          GROUP BY outcome`,
      )
      .all(recipe) as unknown as Array<{ outcome: string; total: number }>;
    const counts: CookingSuccessOutcomeCounts = {
      success: 0,
      partial: 0,
      failed: 0,
      total: 0,
    };
    for (const row of rows) {
      if (isOneOf(row.outcome, COOKING_SUCCESS_OUTCOMES)) {
        const total = Number(row.total);
        counts[row.outcome] = total;
        counts.total += total;
      }
    }
    return counts;
  }

  /* ---------------------------------------------------------------------- */
  /* Moderation issue reports                                               */
  /* ---------------------------------------------------------------------- */

  /** Creates a moderation report item against any supported target. */
  createReport(input: CreateReportInput): ModerationReportRecord {
    if (input === null || typeof input !== 'object') {
      throw new ReviewError('INVALID_INPUT', 'Report input must be an object.');
    }
    const reporterId = requireId(input.reporterId, 'reporterId');
    const targetType = normalizeTargetType(input.targetType);
    const targetId = requireId(input.targetId, 'targetId');
    const reason = normalizeReason(input.reason);
    const details = normalizeOptionalText(
      input.details,
      'details',
      MAX_REPORT_DETAILS_LENGTH,
      'DETAILS_TOO_LONG',
    );
    const id = this.idFactory();
    const ts = this.nowIso();
    this.db
      .prepare(
        `INSERT INTO ${MODERATION_REPORTS_TABLE}
           (id, reporter_id, target_type, target_id, reason, details, status,
            resolution_note, resolved_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'open', NULL, NULL, ?, ?)`,
      )
      .run(id, reporterId, targetType, targetId, reason, details, ts, ts);
    return this.getReport(id) as ModerationReportRecord;
  }

  /**
   * Reports wrong instructions or missing ingredients on a recipe. Creates a
   * moderation report item with `targetType: 'recipe'`, `targetId: recipeId`
   * and the matching reason category.
   */
  reportRecipeIssue(input: ReportRecipeIssueInput): ModerationReportRecord {
    if (input === null || typeof input !== 'object') {
      throw new ReviewError('INVALID_INPUT', 'Recipe issue report input must be an object.');
    }
    const recipeId = requireId(input.recipeId, 'recipeId');
    const reporterId = requireId(input.reporterId, 'reporterId');
    if (!isOneOf(input.reason, RECIPE_ISSUE_REASONS)) {
      throw new ReviewError(
        'INVALID_REASON',
        `reason must be one of: ${RECIPE_ISSUE_REASONS.join(', ')}.`,
      );
    }
    return this.createReport({
      reporterId,
      targetType: 'recipe',
      targetId: recipeId,
      reason: input.reason,
      details: input.details,
    });
  }

  getReport(id: string): ModerationReportRecord | null {
    const reportId = requireId(id, 'reportId');
    const row = this.db
      .prepare(`SELECT * FROM ${MODERATION_REPORTS_TABLE} WHERE id = ?`)
      .get(reportId) as ModerationReportRow | undefined;
    return row === undefined ? null : rowToModerationReport(row);
  }

  /** Moderator queue: lists report items, newest first, with filters. */
  listReports(options: ListReportsOptions = {}): ReportPage {
    if (options === null || typeof options !== 'object') {
      throw new ReviewError('INVALID_INPUT', 'List options must be an object.');
    }
    const status = options.status ?? 'all';
    if (status !== 'all' && !isOneOf(status, REPORT_STATUSES)) {
      throw new ReviewError(
        'INVALID_REPORT_STATUS',
        `Invalid status filter: ${String(status)}.`,
      );
    }
    const limit = normalizeLimit(options.limit, 50, 200);
    const offset = normalizeOffset(options.offset);
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (status !== 'all') {
      where.push('status = ?');
      params.push(status);
    }
    if (options.targetType !== undefined) {
      where.push('target_type = ?');
      params.push(normalizeTargetType(options.targetType));
    }
    if (options.targetId !== undefined) {
      where.push('target_id = ?');
      params.push(requireId(options.targetId, 'targetId'));
    }
    if (options.reason !== undefined) {
      where.push('reason = ?');
      params.push(normalizeReason(options.reason));
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS total FROM ${MODERATION_REPORTS_TABLE} ${whereSql}`)
      .get(...params) as { total: number } | undefined;
    const rows = this.db
      .prepare(
        `SELECT * FROM ${MODERATION_REPORTS_TABLE}
          ${whereSql}
          ORDER BY created_at DESC, rowid DESC
          LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as unknown as ModerationReportRow[];
    return {
      items: rows.map(rowToModerationReport),
      total: Number(totalRow?.total ?? 0),
      limit,
      offset,
    };
  }

  /** Moves a report through moderation, recording the resolution note/time. */
  updateReportStatus(
    id: string,
    status: ReportStatus,
    resolutionNote?: string | null,
  ): ModerationReportRecord {
    const reportId = requireId(id, 'reportId');
    const next = normalizeReportStatus(status);
    const note =
      resolutionNote === undefined
        ? undefined
        : normalizeOptionalText(
            resolutionNote,
            'resolutionNote',
            MAX_REPORT_DETAILS_LENGTH,
            'DETAILS_TOO_LONG',
          );
    const existing = this.getReport(reportId);
    if (existing === null) {
      throw new ReviewError('REPORT_NOT_FOUND', `Report ${reportId} does not exist.`);
    }
    const ts = this.nowIso();
    const terminal = next === 'resolved' || next === 'dismissed';
    const resolvedAt = terminal ? ts : null;
    const nextNote = note === undefined ? existing.resolutionNote : note;
    this.db
      .prepare(
        `UPDATE ${MODERATION_REPORTS_TABLE}
            SET status = ?, resolution_note = ?, resolved_at = ?, updated_at = ?
          WHERE id = ?`,
      )
      .run(next, nextNote, resolvedAt, ts, reportId);
    return this.getReport(reportId) as ModerationReportRecord;
  }

  countReportsByStatus(): Record<ReportStatus, number> {
    const counts: Record<ReportStatus, number> = {
      open: 0,
      reviewing: 0,
      resolved: 0,
      dismissed: 0,
    };
    const rows = this.db
      .prepare(
        `SELECT status, COUNT(*) AS total FROM ${MODERATION_REPORTS_TABLE} GROUP BY status`,
      )
      .all() as unknown as Array<{ status: string; total: number }>;
    for (const row of rows) {
      if (isOneOf(row.status, REPORT_STATUSES)) {
        counts[row.status] = Number(row.total);
      }
    }
    return counts;
  }

  /* ---------------------------------------------------------------------- */
  /* Aggregate summary                                                      */
  /* ---------------------------------------------------------------------- */

  /**
   * Feedback summary for a recipe. Review/rating aggregates and cooking-success
   * outcome counts are computed from separate tables and never mixed: a
   * success report does not count as a rating, and a review rating does not
   * count as a success report.
   */
  getRecipeFeedbackSummary(recipeId: string): RecipeFeedbackSummary {
    const recipe = requireId(recipeId, 'recipeId');
    const reviewRow = this.db
      .prepare(
        `SELECT
           COUNT(*) AS review_count,
           COALESCE(SUM(CASE WHEN rating IS NOT NULL THEN 1 ELSE 0 END), 0) AS rating_count,
           COALESCE(SUM(CASE WHEN rating IS NOT NULL THEN rating ELSE 0 END), 0) AS rating_sum
          FROM ${RECIPE_REVIEWS_TABLE}
         WHERE recipe_id = ? AND status = 'published'`,
      )
      .get(recipe) as
      | { review_count: number; rating_count: number; rating_sum: number }
      | undefined;
    const reviewCount = reviewRow === undefined ? 0 : Number(reviewRow.review_count);
    const ratingCount = reviewRow === undefined ? 0 : Number(reviewRow.rating_count);
    const ratingSum = reviewRow === undefined ? 0 : Number(reviewRow.rating_sum);
    return {
      recipeId: recipe,
      reviewCount,
      ratingCount,
      averageRating: ratingCount === 0 ? null : ratingSum / ratingCount,
      successReports: this.countCookingSuccessReports(recipe),
    };
  }
}
