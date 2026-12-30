import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import {
  COOKING_SUCCESS_REPORTS_TABLE,
  MAX_REPORT_DETAILS_LENGTH,
  MAX_REVIEW_BODY_LENGTH,
  MAX_REVIEW_TITLE_LENGTH,
  MAX_SUCCESS_NOTE_LENGTH,
  MODERATION_REPORTS_TABLE,
  RECIPE_REVIEWS_TABLE,
  REVIEWS_DDL,
  ReviewError,
  ReviewRepository,
  isReviewError,
} from '../src/server/repositories/review.repository.ts';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function makeRepo(options = {}) {
  const db = new DatabaseSync(':memory:');
  let current = new Date('2026-12-29T10:00:00.000Z');
  let nextId = 0;
  const repo = new ReviewRepository(db, {
    now: () => new Date(current.getTime()),
    idFactory: () => `id-${++nextId}`,
    ...options,
  });
  return {
    db,
    repo,
    setNow(iso) {
      current = new Date(iso);
    },
    advance(ms) {
      current = new Date(current.getTime() + ms);
    },
  };
}

function expectReviewError(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof ReviewError, `expected ReviewError, got ${error}`);
    assert.equal(isReviewError(error), true);
    assert.equal(error.code, code);
    return true;
  });
}

function countRows(db, table) {
  return Number(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count);
}

/* -------------------------------------------------------------------------- */
/* Written reviews                                                            */
/* -------------------------------------------------------------------------- */

test('a review is stored once per user per recipe and editing updates the existing review', (t) => {
  const { db, repo, advance, setNow } = makeRepo();
  t.after(() => db.close());

  const created = repo.upsertReview({
    recipeId: 'recipe-1',
    userId: 'user-1',
    body: '  Delicious and easy to follow.  ',
    title: '  Great stew  ',
    rating: 5,
    language: 'en',
  });
  assert.deepEqual(created, {
    id: 'id-1',
    recipeId: 'recipe-1',
    userId: 'user-1',
    rating: 5,
    title: 'Great stew',
    body: 'Delicious and easy to follow.',
    language: 'en',
    status: 'published',
    photoAttachmentId: null,
    createdAt: '2026-12-29T10:00:00.000Z',
    updatedAt: '2026-12-29T10:00:00.000Z',
  });
  assert.equal(countRows(db, RECIPE_REVIEWS_TABLE), 1);
  assert.deepEqual(repo.getReviewByUserAndRecipe('recipe-1', 'user-1'), created);

  // Editing the same user's review for the same recipe updates in place.
  setNow('2026-12-29T10:05:00.000Z');
  const edited = repo.upsertReview({
    recipeId: 'recipe-1',
    userId: 'user-1',
    body: 'Even better the second time.',
    rating: 4,
  });
  assert.equal(edited.id, created.id);
  assert.equal(edited.createdAt, created.createdAt);
  assert.equal(edited.updatedAt, '2026-12-29T10:05:00.000Z');
  assert.equal(edited.body, 'Even better the second time.');
  assert.equal(edited.rating, 4);
  // Omitted optional fields are kept on update.
  assert.equal(edited.title, 'Great stew');
  assert.equal(edited.language, 'en');
  assert.equal(edited.status, 'published');
  // Still exactly one row for this (recipe, user).
  assert.equal(countRows(db, RECIPE_REVIEWS_TABLE), 1);

  // Explicit null clears an optional field; undefined keeps the rest.
  advance(60_000);
  const cleared = repo.upsertReview({
    recipeId: 'recipe-1',
    userId: 'user-1',
    body: 'Updated again.',
    title: null,
    rating: null,
  });
  assert.equal(cleared.id, created.id);
  assert.equal(cleared.title, null);
  assert.equal(cleared.rating, null);
  assert.equal(cleared.body, 'Updated again.');
  assert.equal(cleared.updatedAt, '2026-12-29T10:06:00.000Z');
  assert.equal(countRows(db, RECIPE_REVIEWS_TABLE), 1);

  // Another user reviewing the same recipe is a separate row.
  setNow('2026-12-29T10:07:00.000Z');
  const other = repo.upsertReview({
    recipeId: 'recipe-1',
    userId: 'user-2',
    body: 'Needed more salt.',
    rating: 3,
  });
  assert.notEqual(other.id, created.id);
  assert.equal(countRows(db, RECIPE_REVIEWS_TABLE), 2);

  // A second review by the same user on a different recipe is also separate.
  repo.upsertReview({ recipeId: 'recipe-2', userId: 'user-1', body: 'Lovely.' });
  assert.equal(countRows(db, RECIPE_REVIEWS_TABLE), 3);
  assert.equal(repo.listRecipeReviews('recipe-1').length, 2);
  assert.equal(repo.listRecipeReviews('recipe-1', { status: 'all' }).length, 2);

  // Newest first ordering and pagination.
  assert.deepEqual(
    repo.listRecipeReviews('recipe-1').map((review) => review.userId),
    ['user-2', 'user-1'],
  );
  assert.deepEqual(
    repo.listRecipeReviews('recipe-1', { limit: 1, offset: 1 }).map((r) => r.userId),
    ['user-1'],
  );
  assert.deepEqual(repo.listRecipeReviews('recipe-1', { limit: 0 }), []);
  assert.equal(repo.listUserReviews('user-1').length, 2);

  // Unknown lookups return null; deletion removes the row.
  assert.equal(repo.getReviewByUserAndRecipe('recipe-1', 'nobody'), null);
  assert.equal(repo.getReview('missing'), null);
  assert.equal(repo.deleteReview(created.id), true);
  assert.equal(repo.deleteReview(created.id), false);
  assert.equal(countRows(db, RECIPE_REVIEWS_TABLE), 2);
  assert.equal(repo.getReviewByUserAndRecipe('recipe-1', 'user-1'), null);

  // Deleting lets the user submit a fresh review as a new record.
  const recreated = repo.upsertReview({
    recipeId: 'recipe-1',
    userId: 'user-1',
    body: 'Fresh review after deletion.',
  });
  assert.notEqual(recreated.id, created.id);
  assert.equal(countRows(db, RECIPE_REVIEWS_TABLE), 3);
});

test('review text length limits are enforced with typed errors', (t) => {
  const { db, repo } = makeRepo();
  t.after(() => db.close());

  // Empty or non-string bodies are refused with INVALID_INPUT.
  for (const bad of ['', '   ', null, undefined, 42]) {
    expectReviewError(
      () => repo.upsertReview({ recipeId: 'r-1', userId: 'u-1', body: bad }),
      'INVALID_INPUT',
    );
  }
  expectReviewError(() => repo.upsertReview(null), 'INVALID_INPUT');
  expectReviewError(() => repo.upsertReview({ recipeId: '', userId: 'u-1', body: 'ok' }), 'INVALID_INPUT');
  expectReviewError(() => repo.upsertReview({ recipeId: 'r-1', userId: '  ', body: 'ok' }), 'INVALID_INPUT');
  assert.equal(countRows(db, RECIPE_REVIEWS_TABLE), 0);

  // Before limits are enforced nothing is stored.
  expectReviewError(
    () =>
      repo.upsertReview({
        recipeId: 'r-1',
        userId: 'u-1',
        body: 'x'.repeat(MAX_REVIEW_BODY_LENGTH + 1),
      }),
    'BODY_TOO_LONG',
  );
  expectReviewError(
    () =>
      repo.upsertReview({
        recipeId: 'r-1',
        userId: 'u-1',
        body: 'ok',
        title: 't'.repeat(MAX_REVIEW_TITLE_LENGTH + 1),
      }),
    'TITLE_TOO_LONG',
  );
  assert.equal(countRows(db, RECIPE_REVIEWS_TABLE), 0);

  // Exact limits are accepted. A title of only whitespace is treated as absent.
  const atLimit = repo.upsertReview({
    recipeId: 'r-1',
    userId: 'u-1',
    body: 'b'.repeat(MAX_REVIEW_BODY_LENGTH),
    title: 't'.repeat(MAX_REVIEW_TITLE_LENGTH),
  });
  assert.equal(atLimit.body.length, MAX_REVIEW_BODY_LENGTH);
  assert.equal(atLimit.title.length, MAX_REVIEW_TITLE_LENGTH);

  // Limits also apply when editing an existing review; the original stays intact.
  expectReviewError(
    () =>
      repo.upsertReview({
        recipeId: 'r-1',
        userId: 'u-1',
        body: 'x'.repeat(MAX_REVIEW_BODY_LENGTH + 1),
      }),
    'BODY_TOO_LONG',
  );
  expectReviewError(
    () =>
      repo.upsertReview({
        recipeId: 'r-1',
        userId: 'u-1',
        body: 'valid',
        title: 't'.repeat(MAX_REVIEW_TITLE_LENGTH + 1),
      }),
    'TITLE_TOO_LONG',
  );
  const afterFailedEdit = repo.getReviewByUserAndRecipe('r-1', 'u-1');
  assert.equal(afterFailedEdit.body.length, MAX_REVIEW_BODY_LENGTH);

  // Invalid rating, language and status values are typed errors too.
  for (const bad of [0, 6, 2.5, '5', Number.NaN]) {
    expectReviewError(
      () => repo.upsertReview({ recipeId: 'r-1', userId: 'u-2', body: 'ok', rating: bad }),
      'INVALID_RATING',
    );
  }
  expectReviewError(
    () => repo.upsertReview({ recipeId: 'r-1', userId: 'u-2', body: 'ok', language: 'de' }),
    'INVALID_LANGUAGE',
  );
  expectReviewError(() => repo.setReviewStatus(atLimit.id, 'deleted'), 'INVALID_REVIEW_STATUS');
  expectReviewError(() => repo.setReviewStatus('missing', 'hidden'), 'REVIEW_NOT_FOUND');
});

test('moderator status changes hide a review from public listings without deleting it', (t) => {
  const { db, repo, setNow } = makeRepo();
  t.after(() => db.close());

  const review = repo.upsertReview({
    recipeId: 'r-1',
    userId: 'u-1',
    body: 'Published review.',
    rating: 4,
  });
  repo.upsertReview({ recipeId: 'r-1', userId: 'u-2', body: 'Second review.' });

  setNow('2026-12-29T11:00:00.000Z');
  const hidden = repo.setReviewStatus(review.id, 'hidden');
  assert.equal(hidden.status, 'hidden');
  assert.equal(hidden.updatedAt, '2026-12-29T11:00:00.000Z');

  // Public recipe listing only returns published reviews.
  assert.deepEqual(
    repo.listRecipeReviews('r-1').map((entry) => entry.userId),
    ['u-2'],
  );
  // Moderators can still see everything, or filter by status.
  assert.equal(repo.listRecipeReviews('r-1', { status: 'all' }).length, 2);
  assert.deepEqual(
    repo.listRecipeReviews('r-1', { status: 'hidden' }).map((entry) => entry.id),
    [review.id],
  );
  // Hidden reviews are excluded from the public feedback summary.
  const summary = repo.getRecipeFeedbackSummary('r-1');
  assert.equal(summary.reviewCount, 1);
  assert.equal(summary.ratingCount, 0);
  assert.equal(summary.averageRating, null);

  // Removing keeps the row for auditability; listing it explicitly still works.
  repo.setReviewStatus(review.id, 'removed');
  assert.equal(repo.getReview(review.id).status, 'removed');
  assert.equal(repo.listRecipeReviews('r-1', { status: 'removed' }).length, 1);
  assert.equal(countRows(db, RECIPE_REVIEWS_TABLE), 2);
});

/* -------------------------------------------------------------------------- */
/* Cooking-success reports                                                    */
/* -------------------------------------------------------------------------- */

test('cooking-success reports store outcome and optional notes and are counted separately from ratings', (t) => {
  const { db, repo, setNow } = makeRepo();
  t.after(() => db.close());

  // A published review with a rating exists on the recipe.
  const review = repo.upsertReview({
    recipeId: 'r-1',
    userId: 'rater-1',
    body: 'Loved it.',
    rating: 4,
    language: 'fa',
  });
  repo.upsertReview({ recipeId: 'r-1', userId: 'rater-2', body: 'Good.', rating: 2 });

  // Cooking-success reports with each outcome, notes optional.
  const success = repo.createCookingSuccessReport({
    recipeId: 'r-1',
    userId: 'cook-1',
    outcome: 'success',
    notes: '  Turned out perfectly  ',
  });
  assert.deepEqual(success, {
    id: 'id-3',
    recipeId: 'r-1',
    userId: 'cook-1',
    outcome: 'success',
    notes: 'Turned out perfectly',
    createdAt: '2026-12-29T10:00:00.000Z',
    updatedAt: '2026-12-29T10:00:00.000Z',
  });

  setNow('2026-12-29T10:10:00.000Z');
  const partial = repo.createCookingSuccessReport({
    recipeId: 'r-1',
    userId: 'cook-2',
    outcome: 'partial',
    notes: '   ',
  });
  assert.equal(partial.outcome, 'partial');
  assert.equal(partial.notes, null);

  setNow('2026-12-29T10:20:00.000Z');
  const failed = repo.createCookingSuccessReport({
    recipeId: 'r-1',
    userId: 'cook-3',
    outcome: 'failed',
  });
  assert.equal(failed.outcome, 'failed');
  assert.equal(failed.notes, null);
  assert.equal(repo.getCookingSuccessReport(success.id).notes, 'Turned out perfectly');
  assert.equal(repo.getCookingSuccessReport('missing'), null);

  // A second success report by another cook increments the outcome count.
  setNow('2026-12-29T10:30:00.000Z');
  repo.createCookingSuccessReport({
    recipeId: 'r-1',
    userId: 'cook-4',
    outcome: 'success',
    notes: 'Would cook again.',
  });
  // A report on another recipe is not counted for r-1.
  repo.createCookingSuccessReport({ recipeId: 'r-2', userId: 'cook-1', outcome: 'failed' });

  assert.deepEqual(repo.countCookingSuccessReports('r-1'), {
    success: 2,
    partial: 1,
    failed: 1,
    total: 4,
  });
  assert.deepEqual(repo.countCookingSuccessReports('r-2'), {
    success: 0,
    partial: 0,
    failed: 1,
    total: 1,
  });
  assert.deepEqual(repo.countCookingSuccessReports('unknown'), {
    success: 0,
    partial: 0,
    failed: 0,
    total: 0,
  });

  // Outcome filtering and newest-first ordering.
  assert.deepEqual(
    repo.listCookingSuccessReports('r-1').map((report) => report.id),
    ['id-6', 'id-5', 'id-4', 'id-3'],
  );
  assert.deepEqual(
    repo.listCookingSuccessReports('r-1', { outcome: 'success' }).map((report) => report.id),
    ['id-6', 'id-3'],
  );
  assert.deepEqual(
    repo.listCookingSuccessReports('r-1', { limit: 2, offset: 1 }).map((report) => report.id),
    ['id-5', 'id-4'],
  );

  // The feedback summary keeps ratings and success reports independent.
  const summary = repo.getRecipeFeedbackSummary('r-1');
  assert.equal(summary.recipeId, 'r-1');
  assert.equal(summary.reviewCount, 2);
  assert.equal(summary.ratingCount, 2);
  assert.equal(summary.averageRating, 3); // (4 + 2) / 2
  assert.deepEqual(summary.successReports, {
    success: 2,
    partial: 1,
    failed: 1,
    total: 4,
  });
  // Success reports never alter review or rating aggregates.
  assert.equal(review.rating, 4);
  assert.equal(summary.reviewCount, 2);

  // Adding another success report leaves rating aggregates unchanged.
  repo.createCookingSuccessReport({ recipeId: 'r-1', userId: 'cook-5', outcome: 'failed' });
  const after = repo.getRecipeFeedbackSummary('r-1');
  assert.equal(after.reviewCount, 2);
  assert.equal(after.ratingCount, 2);
  assert.equal(after.averageRating, 3);
  assert.deepEqual(after.successReports, {
    success: 2,
    partial: 1,
    failed: 2,
    total: 5,
  });

  // A recipe with no reviews has null average and zero counts.
  const empty = repo.getRecipeFeedbackSummary('r-3');
  assert.deepEqual(empty, {
    recipeId: 'r-3',
    reviewCount: 0,
    ratingCount: 0,
    averageRating: null,
    successReports: { success: 0, partial: 0, failed: 0, total: 0 },
  });

  // Validation: outcome, ids and note length limits.
  for (const bad of ['maybe', '', null, 1, 'SUCCESS']) {
    expectReviewError(
      () => repo.createCookingSuccessReport({ recipeId: 'r-1', userId: 'u-1', outcome: bad }),
      'INVALID_OUTCOME',
    );
  }
  expectReviewError(
    () => repo.createCookingSuccessReport({ recipeId: '', userId: 'u-1', outcome: 'success' }),
    'INVALID_INPUT',
  );
  expectReviewError(
    () => repo.createCookingSuccessReport({ recipeId: 'r-1', userId: '', outcome: 'success' }),
    'INVALID_INPUT',
  );
  expectReviewError(
    () =>
      repo.createCookingSuccessReport({
        recipeId: 'r-1',
        userId: 'u-1',
        outcome: 'success',
        notes: 'n'.repeat(MAX_SUCCESS_NOTE_LENGTH + 1),
      }),
    'NOTE_TOO_LONG',
  );
  expectReviewError(
    () => repo.listCookingSuccessReports('r-1', { outcome: 'great' }),
    'INVALID_OUTCOME',
  );
  // Exact note limit is accepted; failed writes stored nothing.
  const atLimit = repo.createCookingSuccessReport({
    recipeId: 'r-1',
    userId: 'u-1',
    outcome: 'partial',
    notes: 'n'.repeat(MAX_SUCCESS_NOTE_LENGTH),
  });
  assert.equal(atLimit.notes.length, MAX_SUCCESS_NOTE_LENGTH);
  assert.equal(countRows(db, COOKING_SUCCESS_REPORTS_TABLE), 7);
});

/* -------------------------------------------------------------------------- */
/* Moderation issue reports                                                   */
/* -------------------------------------------------------------------------- */

test('reporting wrong instructions or missing ingredients creates a moderation report item with the correct target and reason', (t) => {
  const { db, repo, setNow } = makeRepo();
  t.after(() => db.close());

  setNow('2026-12-29T09:00:00.000Z');
  const wrong = repo.reportRecipeIssue({
    reporterId: 'user-1',
    recipeId: 'recipe-42',
    reason: 'wrong_instructions',
    details: '  Step 3 says bake for 20 minutes but the video shows 40.  ',
  });
  assert.deepEqual(wrong, {
    id: 'id-1',
    reporterId: 'user-1',
    targetType: 'recipe',
    targetId: 'recipe-42',
    reason: 'wrong_instructions',
    details: 'Step 3 says bake for 20 minutes but the video shows 40.',
    status: 'open',
    resolutionNote: null,
    resolvedAt: null,
    createdAt: '2026-12-29T09:00:00.000Z',
    updatedAt: '2026-12-29T09:00:00.000Z',
  });
  assert.deepEqual(repo.getReport(wrong.id), wrong);

  setNow('2026-12-29T09:05:00.000Z');
  const missing = repo.reportRecipeIssue({
    reporterId: 'user-2',
    recipeId: 'recipe-42',
    reason: 'missing_ingredient',
    details: 'Salt is used in step 2 but not listed.',
  });
  assert.equal(missing.targetType, 'recipe');
  assert.equal(missing.targetId, 'recipe-42');
  assert.equal(missing.reason, 'missing_ingredient');
  assert.equal(missing.status, 'open');
  assert.equal(missing.id, 'id-2');

  // A report without details stores null.
  setNow('2026-12-29T09:10:00.000Z');
  const bare = repo.reportRecipeIssue({
    reporterId: 'user-3',
    recipeId: 'recipe-7',
    reason: 'missing_ingredient',
  });
  assert.equal(bare.details, null);
  assert.equal(bare.targetType, 'recipe');

  // All three are moderation report items, listed for the moderator queue.
  const all = repo.listReports();
  assert.equal(all.total, 3);
  assert.deepEqual(
    all.items.map((item) => item.id),
    ['id-3', 'id-2', 'id-1'],
  );
  assert.deepEqual(repo.countReportsByStatus(), {
    open: 3,
    reviewing: 0,
    resolved: 0,
    dismissed: 0,
  });

  // Filters by target, reason and status.
  const forRecipe = repo.listReports({ targetType: 'recipe', targetId: 'recipe-42' });
  assert.equal(forRecipe.total, 2);
  assert.deepEqual(
    forRecipe.items.map((item) => item.reason).sort(),
    ['missing_ingredient', 'wrong_instructions'],
  );
  const missingIngredients = repo.listReports({ reason: 'missing_ingredient' });
  assert.equal(missingIngredients.total, 2);
  assert.ok(missingIngredients.items.every((item) => item.reason === 'missing_ingredient'));
  assert.equal(repo.listReports({ targetType: 'recipe', targetId: 'recipe-42', status: 'open' }).total, 2);
  assert.equal(repo.listReports({ targetId: 'recipe-42', limit: 1 }).items.length, 1);
  assert.equal(repo.listReports({ targetId: 'recipe-42', limit: 1 }).total, 2);

  // Moderator workflow: open -> reviewing -> resolved records note and timestamp.
  setNow('2026-12-29T09:20:00.000Z');
  const reviewing = repo.updateReportStatus(wrong.id, 'reviewing');
  assert.equal(reviewing.status, 'reviewing');
  assert.equal(reviewing.resolvedAt, null);

  setNow('2026-12-29T09:30:00.000Z');
  const resolved = repo.updateReportStatus(wrong.id, 'resolved', 'Corrected step 3.');
  assert.equal(resolved.status, 'resolved');
  assert.equal(resolved.resolutionNote, 'Corrected step 3.');
  assert.equal(resolved.resolvedAt, '2026-12-29T09:30:00.000Z');
  assert.equal(resolved.updatedAt, '2026-12-29T09:30:00.000Z');

  setNow('2026-12-29T09:40:00.000Z');
  const dismissed = repo.updateReportStatus(missing.id, 'dismissed', 'Ingredient is in the notes.');
  assert.equal(dismissed.status, 'dismissed');
  assert.equal(dismissed.resolvedAt, '2026-12-29T09:40:00.000Z');

  assert.deepEqual(repo.countReportsByStatus(), {
    open: 1,
    reviewing: 0,
    resolved: 1,
    dismissed: 1,
  });
  assert.equal(repo.listReports({ status: 'open' }).total, 1);
  assert.equal(repo.listReports({ status: 'resolved' }).items[0].id, wrong.id);

  // Generic report creation supports other targets and reasons.
  setNow('2026-12-29T09:50:00.000Z');
  const reviewReport = repo.createReport({
    reporterId: 'user-4',
    targetType: 'review',
    targetId: 'review-9',
    reason: 'spam',
    details: 'Advertising links in review.',
  });
  assert.equal(reviewReport.targetType, 'review');
  assert.equal(reviewReport.targetId, 'review-9');
  assert.equal(reviewReport.reason, 'spam');

  // Reopening a resolved item clears resolvedAt; note is kept unless replaced.
  setNow('2026-12-29T10:00:00.000Z');
  const reopened = repo.updateReportStatus(wrong.id, 'reviewing');
  assert.equal(reopened.resolvedAt, null);
  assert.equal(reopened.resolutionNote, 'Corrected step 3.');

  // Validation: recipe issue reason restricted to issue categories, target/reason
  // enumerations enforced, details length typed error.
  for (const bad of ['spam', 'other', '', null]) {
    expectReviewError(
      () => repo.reportRecipeIssue({ reporterId: 'u', recipeId: 'r', reason: bad }),
      'INVALID_REASON',
    );
  }
  expectReviewError(
    () => repo.reportRecipeIssue({ reporterId: '', recipeId: 'r', reason: 'wrong_instructions' }),
    'INVALID_INPUT',
  );
  expectReviewError(
    () => repo.reportRecipeIssue({ reporterId: 'u', recipeId: '', reason: 'wrong_instructions' }),
    'INVALID_INPUT',
  );
  expectReviewError(
    () =>
      repo.createReport({
        reporterId: 'u',
        targetType: 'planet',
        targetId: 'x',
        reason: 'spam',
      }),
    'INVALID_TARGET_TYPE',
  );
  expectReviewError(
    () =>
      repo.createReport({
        reporterId: 'u',
        targetType: 'recipe',
        targetId: 'x',
        reason: 'not_a_reason',
      }),
    'INVALID_REASON',
  );
  expectReviewError(
    () =>
      repo.reportRecipeIssue({
        reporterId: 'u',
        recipeId: 'r',
        reason: 'wrong_instructions',
        details: 'd'.repeat(MAX_REPORT_DETAILS_LENGTH + 1),
      }),
    'DETAILS_TOO_LONG',
  );
  expectReviewError(() => repo.updateReportStatus(wrong.id, 'archived'), 'INVALID_REPORT_STATUS');
  expectReviewError(() => repo.updateReportStatus('missing', 'resolved'), 'REPORT_NOT_FOUND');
  expectReviewError(() => repo.listReports({ targetType: 'planet' }), 'INVALID_TARGET_TYPE');
  expectReviewError(() => repo.listReports({ reason: 'nope' }), 'INVALID_REASON');
  expectReviewError(() => repo.listReports({ status: 'closed' }), 'INVALID_REPORT_STATUS');
  assert.equal(countRows(db, MODERATION_REPORTS_TABLE), 4);

  // Exact details limit is accepted.
  const detailed = repo.reportRecipeIssue({
    reporterId: 'u',
    recipeId: 'r',
    reason: 'missing_ingredient',
    details: 'd'.repeat(MAX_REPORT_DETAILS_LENGTH),
  });
  assert.equal(detailed.details.length, MAX_REPORT_DETAILS_LENGTH);
});

/* -------------------------------------------------------------------------- */
/* Photo attachment reference column                                          */
/* -------------------------------------------------------------------------- */

test('review records support an optional photo attachment reference column', (t) => {
  const { db, repo, setNow } = makeRepo();
  t.after(() => db.close());

  // The column exists and is nullable: attachment storage is deferred to the
  // upload-safety feature, so a review never requires a photo.
  const columns = db.prepare(`PRAGMA table_info(${RECIPE_REVIEWS_TABLE})`).all();
  const photoColumn = columns.find((column) => column.name === 'photo_attachment_id');
  assert.ok(photoColumn, 'expected photo_attachment_id column on recipe_reviews');
  assert.equal(Number(photoColumn.notnull), 0);
  assert.equal(photoColumn.dflt_value, null);

  // A review created without a photo stores NULL in the reference column.
  const plain = repo.upsertReview({
    recipeId: 'r-1',
    userId: 'u-1',
    body: 'No photo attached.',
  });
  assert.equal(plain.photoAttachmentId, null);
  const rawPlain = db
    .prepare(`SELECT photo_attachment_id FROM ${RECIPE_REVIEWS_TABLE} WHERE id = ?`)
    .get(plain.id);
  assert.equal(rawPlain.photo_attachment_id, null);

  // A review can be created with an attachment reference.
  const withPhoto = repo.upsertReview({
    recipeId: 'r-1',
    userId: 'u-2',
    body: 'Photo attached.',
    photoAttachmentId: '  attachment-abc  ',
  });
  assert.equal(withPhoto.photoAttachmentId, 'attachment-abc');

  // The reference can be set and cleared later without touching other fields.
  setNow('2026-12-29T11:00:00.000Z');
  const linked = repo.setReviewPhotoAttachment(plain.id, 'attachment-xyz');
  assert.equal(linked.photoAttachmentId, 'attachment-xyz');
  assert.equal(linked.body, 'No photo attached.');
  assert.equal(linked.rating, null);
  assert.equal(linked.updatedAt, '2026-12-29T11:00:00.000Z');

  const cleared = repo.setReviewPhotoAttachment(plain.id, null);
  assert.equal(cleared.photoAttachmentId, null);

  // Editing a review keeps an existing photo reference unless explicitly changed.
  setNow('2026-12-29T11:05:00.000Z');
  const editedKeep = repo.upsertReview({
    recipeId: 'r-1',
    userId: 'u-2',
    body: 'Edited body, photo kept.',
  });
  assert.equal(editedKeep.photoAttachmentId, 'attachment-abc');
  const editedClear = repo.upsertReview({
    recipeId: 'r-1',
    userId: 'u-2',
    body: 'Edited body, photo removed.',
    photoAttachmentId: null,
  });
  assert.equal(editedClear.photoAttachmentId, null);

  // Invalid attachment references are rejected and unknown reviews typed.
  expectReviewError(
    () => repo.upsertReview({ recipeId: 'r-1', userId: 'u-3', body: 'x', photoAttachmentId: 123 }),
    'INVALID_INPUT',
  );
  expectReviewError(() => repo.setReviewPhotoAttachment('missing', 'a'), 'REVIEW_NOT_FOUND');
  assert.equal(repo.listRecipeReviews('r-1').length, 2);
});

/* -------------------------------------------------------------------------- */
/* Schema / persistence                                                       */
/* -------------------------------------------------------------------------- */

test('constructor creates review tables idempotently and preserves existing data', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());

  let next = 0;
  const first = new ReviewRepository(db, {
    now: () => new Date('2026-12-29T10:00:00.000Z'),
    idFactory: () => `first-${++next}`,
  });
  const review = first.upsertReview({
    recipeId: 'r-1',
    userId: 'u-1',
    body: 'Kept review.',
    rating: 5,
    photoAttachmentId: 'att-1',
  });
  const success = first.createCookingSuccessReport({
    recipeId: 'r-1',
    userId: 'u-1',
    outcome: 'success',
    notes: 'Kept note.',
  });
  const report = first.reportRecipeIssue({
    reporterId: 'u-1',
    recipeId: 'r-1',
    reason: 'wrong_instructions',
  });

  // A second repository over the same handle is a no-op for schema and data.
  const second = new ReviewRepository(db, {
    now: () => new Date('2026-12-29T12:00:00.000Z'),
    idFactory: () => `second-${++next}`,
  });
  assert.deepEqual(second.getReview(review.id), review);
  assert.deepEqual(second.getCookingSuccessReport(success.id), success);
  assert.deepEqual(second.getReport(report.id), report);
  assert.equal(countRows(db, RECIPE_REVIEWS_TABLE), 1);
  assert.equal(countRows(db, COOKING_SUCCESS_REPORTS_TABLE), 1);
  assert.equal(countRows(db, MODERATION_REPORTS_TABLE), 1);

  // Editing after reopen still targets the single existing review.
  const edited = second.upsertReview({
    recipeId: 'r-1',
    userId: 'u-1',
    body: 'Edited after reopen.',
  });
  assert.equal(edited.id, review.id);
  assert.equal(edited.createdAt, review.createdAt);
  assert.equal(edited.updatedAt, '2026-12-29T12:00:00.000Z');
  assert.equal(edited.photoAttachmentId, 'att-1');
  assert.equal(countRows(db, RECIPE_REVIEWS_TABLE), 1);

  // Exported DDL can be executed directly without error.
  assert.doesNotThrow(() => db.exec(REVIEWS_DDL));

  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => row.name);
  for (const expected of [
    COOKING_SUCCESS_REPORTS_TABLE,
    MODERATION_REPORTS_TABLE,
    RECIPE_REVIEWS_TABLE,
  ]) {
    assert.ok(tables.includes(expected), `missing table ${expected}`);
  }
});
