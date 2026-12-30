/**
 * Acceptance tests for the unified reporting and moderation queue:
 *
 *  - creating a report stores reporter, target type/id, reason, detail,
 *    derived severity and status for every supported target type,
 *  - a second report on the same target by the same reporter collapses into
 *    the existing row with an incremented count,
 *  - the open queue sorts by severity then age and honours every filter,
 *  - dismiss / hide content / warn user / escalate each write an audit entry
 *    and notify the reporter,
 *  - hiding content removes it from public queries while it stays visible to
 *    moderators, and
 *  - the HTTP surface under /moderation/reports enforces authentication,
 *    authorization and validation.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { runSeed } from '../scripts/seed.ts';
import { AdminAuthorizationError } from '../src/server/domain/admin/permissions.ts';
import {
  ReportError,
  ReportModerationService,
} from '../src/server/domain/moderation/report-queue.ts';
import { handleModerationRequest } from '../src/server/domain/moderation/routes.ts';
import {
  ReportRepository,
  REPORT_REASONS,
  REPORT_TARGET_TYPES,
  SEVERITY_RANK,
  severityForReason,
} from '../src/server/repositories/report.repository.ts';
import { listAuditLog } from '../src/server/repositories/audit.repository.ts';
import { listNotifications } from '../src/server/repositories/notification.repository.ts';
import { SocialRepository } from '../src/server/repositories/social.repository.ts';
import { RecipeDetailRepository } from '../src/server/repositories/recipe-detail.repository.ts';

const PERSIAN_RE = /[\u0600-\u06FF]/;

function seededDatabase(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cookella-reports-'));
  const dbPath = path.join(root, 'cookella.db');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  runSeed({ dbPath });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  t.after(() => db.close());
  return db;
}

function userId(db, email) {
  const row = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  assert.ok(row, `seeded user ${email} must exist`);
  return Number(row.id);
}

function actor(db, email) {
  const row = db.prepare('SELECT id, role FROM users WHERE email = ?').get(email);
  assert.ok(row, `seeded user ${email} must exist`);
  return { id: Number(row.id), role: String(row.role) };
}

function firstPublishedRecipe(db) {
  const row = db
    .prepare(
      "SELECT id, slug, author_id FROM recipes WHERE status = 'published' AND deleted_at IS NULL ORDER BY id ASC LIMIT 1",
    )
    .get();
  assert.ok(row, 'seed must contain a published recipe');
  return { id: Number(row.id), slug: String(row.slug), authorId: Number(row.author_id) };
}

function publishedRecipeIds(db, count) {
  const rows = db
    .prepare(
      "SELECT id, slug, author_id FROM recipes WHERE status = 'published' AND deleted_at IS NULL ORDER BY id ASC LIMIT ?",
    )
    .all(count);
  assert.equal(rows.length, count, 'seed must contain enough published recipes');
  return rows.map((row) => ({
    id: Number(row.id),
    slug: String(row.slug),
    authorId: Number(row.author_id),
  }));
}

function insertReview(db, { recipeId, ownerId, title = 'A review', status = 'published' }) {
  const ts = '2026-01-01T00:00:00.000Z';
  const result = db
    .prepare(
      `INSERT INTO reviews (recipe_id, user_id, rating, title, body, status, created_at, updated_at)
       VALUES (?, ?, 4, ?, 'Review body', ?, ?, ?)`,
    )
    .run(recipeId, ownerId, title, status, ts, ts);
  return Number(result.lastInsertRowid);
}

function insertSubmission(db, { ownerId, title = 'Submitted recipe', status = 'published' }) {
  const result = db
    .prepare('INSERT INTO submissions (user_id, title, status) VALUES (?, ?, ?)')
    .run(ownerId, title, status);
  return Number(result.lastInsertRowid);
}

function insertCollection(db, { ownerId, name = 'Public collection', isPublic = 1 }) {
  const slug = `collection-${Math.random().toString(36).slice(2, 10)}`;
  const result = db
    .prepare(
      'INSERT INTO collections (user_id, slug, name, description, is_public) VALUES (?, ?, ?, ?, ?)',
    )
    .run(ownerId, slug, name, 'Collection description', isPublic);
  return Number(result.lastInsertRowid);
}

function insertComment(db, { id = 501, recipeId, ownerId, body = 'A community comment' }) {
  // Ensures the namespaced social tables exist.
  new SocialRepository(db);
  const ts = '2026-01-01T00:00:00.000Z';
  db.prepare(
    `INSERT INTO social_comments
       (id, target_type, target_id, parent_id, user_id, body, status, created_at, updated_at)
     VALUES (?, 'recipe', ?, NULL, ?, ?, 'visible', ?, ?)`,
  ).run(String(id), String(recipeId), String(ownerId), body, ts, ts);
  return id;
}

/* -------------------------------------------------------------------------- */
/* 1. Creating reports stores all required fields per target type             */
/* -------------------------------------------------------------------------- */

test('creating a report stores all required fields for every supported target type', (t) => {
  const db = seededDatabase(t);
  const service = new ReportModerationService(db);
  const repo = new ReportRepository(db);
  const reporter = userId(db, 'demo@cookella.example');
  const recipe = firstPublishedRecipe(db);
  const chef = userId(db, 'chef@cookella.example');

  const reviewId = insertReview(db, { recipeId: recipe.id, ownerId: chef });
  const commentId = insertComment(db, { recipeId: recipe.id, ownerId: chef });
  const submissionId = insertSubmission(db, { ownerId: chef });
  const collectionId = insertCollection(db, { ownerId: chef });

  const cases = [
    { targetType: 'recipe', targetId: recipe.id, reason: 'wrong_instructions' },
    { targetType: 'review', targetId: reviewId, reason: 'spam' },
    { targetType: 'comment', targetId: commentId, reason: 'abuse' },
    { targetType: 'submission', targetId: submissionId, reason: 'copyright' },
    { targetType: 'user', targetId: chef, reason: 'safety' },
    { targetType: 'collection', targetId: collectionId, reason: 'inaccurate_allergen' },
  ];
  assert.deepEqual(
    cases.map((item) => item.targetType),
    [...REPORT_TARGET_TYPES],
  );

  for (const item of cases) {
    const details = `details for ${item.targetType}`;
    const outcome = service.submitReport({
      reporterId: reporter,
      targetType: item.targetType,
      targetId: item.targetId,
      reason: item.reason,
      details,
    });
    assert.equal(outcome.collapsed, false);
    const report = outcome.report;
    assert.ok(report.id > 0);
    assert.equal(report.reporterId, reporter);
    assert.equal(report.targetType, item.targetType);
    assert.equal(report.targetId, item.targetId);
    assert.equal(report.reason, item.reason);
    assert.equal(report.details, details);
    assert.equal(report.status, 'open');
    assert.equal(report.severity, severityForReason(item.reason));
    assert.equal(report.reportCount, 1);
    assert.equal(report.escalated, false);
    assert.equal(report.resolutionAction, null);
    assert.equal(report.resolutionNote, null);
    assert.equal(report.handledBy, null);
    assert.equal(report.resolvedAt, null);
    assert.ok(report.createdAt);
    assert.equal(report.updatedAt, report.createdAt);

    // Round-trips through the repository.
    assert.deepEqual(repo.getReport(report.id), report);

    // Every required column is persisted on the canonical `reports` row.
    const row = db
      .prepare(
        `SELECT reporter_id, target_type, target_id, reason, details, status, severity, report_count
           FROM reports WHERE id = ?`,
      )
      .get(report.id);
    assert.equal(Number(row.reporter_id), reporter);
    assert.equal(row.target_type, item.targetType);
    assert.equal(Number(row.target_id), item.targetId);
    assert.equal(row.reason, item.reason);
    assert.equal(row.details, details);
    assert.equal(row.status, 'open');
    assert.equal(row.severity, severityForReason(item.reason));
    assert.equal(Number(row.report_count), 1);
  }

  // Reason categories cover the full supported set.
  assert.deepEqual(
    [...new Set(cases.map((item) => item.reason))].sort(),
    ['abuse', 'copyright', 'inaccurate_allergen', 'safety', 'spam', 'wrong_instructions'].sort(),
  );
  assert.equal(REPORT_REASONS.length, 8);

  // Detail is optional and blank details normalise to null.
  const bare = service.submitReport({
    reporterId: chef,
    targetType: 'recipe',
    targetId: recipe.id,
    reason: 'missing_ingredient',
    details: '   ',
  });
  assert.equal(bare.report.details, null);
  assert.equal(bare.report.severity, 'medium');

  // Invalid inputs are rejected with typed errors and write nothing.
  const before = Number(db.prepare('SELECT COUNT(*) AS c FROM reports').get().c);
  const invalid = [
    [{ reporterId: 0, targetType: 'recipe', targetId: recipe.id, reason: 'spam' }, 'INVALID_REPORTER'],
    [{ reporterId: reporter, targetType: 'video', targetId: 1, reason: 'spam' }, 'INVALID_TARGET_TYPE'],
    [{ reporterId: reporter, targetType: 'recipe', targetId: 0, reason: 'spam' }, 'INVALID_TARGET_ID'],
    [{ reporterId: reporter, targetType: 'recipe', targetId: recipe.id, reason: 'rude' }, 'INVALID_REASON'],
    [
      { reporterId: reporter, targetType: 'recipe', targetId: recipe.id, reason: 'spam', details: 'x'.repeat(2001) },
      'INVALID_DETAILS',
    ],
  ];
  for (const [input, code] of invalid) {
    assert.throws(
      () => service.submitReport(input),
      (error) => error instanceof ReportError && error.code === code,
    );
  }
  assert.equal(
    Number(db.prepare('SELECT COUNT(*) AS c FROM reports').get().c),
    before,
  );
});

/* -------------------------------------------------------------------------- */
/* 2. Duplicate reports collapse per reporter + target                        */
/* -------------------------------------------------------------------------- */

test('a second report on the same target by the same user collapses into the existing report with an incremented count', (t) => {
  const db = seededDatabase(t);
  let current = new Date('2026-02-01T10:00:00.000Z');
  const service = new ReportModerationService(db, { now: () => current });
  const repo = new ReportRepository(db, { now: () => current });
  const demo = userId(db, 'demo@cookella.example');
  const chef = userId(db, 'chef@cookella.example');
  const [recipeA, recipeB] = publishedRecipeIds(db, 2);

  const first = service.submitReport({
    reporterId: demo,
    targetType: 'recipe',
    targetId: recipeA.id,
    reason: 'spam',
    details: 'first detail',
  });
  assert.equal(first.collapsed, false);
  assert.equal(first.report.reportCount, 1);
  assert.equal(first.report.severity, 'low');
  assert.equal(first.report.createdAt, '2026-02-01T10:00:00.000Z');

  current = new Date('2026-02-01T11:00:00.000Z');
  const second = service.submitReport({
    reporterId: demo,
    targetType: 'recipe',
    targetId: recipeA.id,
    reason: 'safety',
    details: 'second detail is not lost',
  });
  assert.equal(second.collapsed, true);
  assert.equal(second.report.id, first.report.id);
  assert.equal(second.report.reportCount, 2);
  // Collapsed row keeps its original timestamp and detail, bumps severity.
  assert.equal(second.report.createdAt, '2026-02-01T10:00:00.000Z');
  assert.equal(second.report.updatedAt, '2026-02-01T11:00:00.000Z');
  assert.equal(second.report.details, 'first detail');
  assert.equal(second.report.severity, 'critical');
  assert.equal(second.report.status, 'open');

  // Still a single row for this reporter+target.
  const rows = db
    .prepare(
      "SELECT * FROM reports WHERE reporter_id = ? AND target_type = 'recipe' AND target_id = ?",
    )
    .all(demo, recipeA.id);
  assert.equal(rows.length, 1);
  assert.equal(Number(rows[0].report_count), 2);

  // A different reporter on the same target gets a separate report.
  current = new Date('2026-02-01T12:00:00.000Z');
  const otherReporter = service.submitReport({
    reporterId: chef,
    targetType: 'recipe',
    targetId: recipeA.id,
    reason: 'spam',
  });
  assert.equal(otherReporter.collapsed, false);
  assert.notEqual(otherReporter.report.id, first.report.id);
  assert.equal(otherReporter.report.reportCount, 1);

  // The same reporter on a different target gets a separate report.
  current = new Date('2026-02-01T13:00:00.000Z');
  const otherTarget = service.submitReport({
    reporterId: demo,
    targetType: 'recipe',
    targetId: recipeB.id,
    reason: 'other',
  });
  assert.equal(otherTarget.collapsed, false);
  assert.notEqual(otherTarget.report.id, first.report.id);
  assert.equal(otherTarget.report.reportCount, 1);

  // A duplicate filed after resolution reopens the collapsed row.
  const moderator = actor(db, 'moderator@cookella.example');
  current = new Date('2026-02-01T14:00:00.000Z');
  const resolved = service.resolve(moderator, {
    reportId: first.report.id,
    action: 'dismiss',
    note: 'no issue',
  });
  assert.equal(resolved.report.status, 'dismissed');
  assert.ok(resolved.report.resolvedAt);

  current = new Date('2026-02-01T15:00:00.000Z');
  const reopened = service.submitReport({
    reporterId: demo,
    targetType: 'recipe',
    targetId: recipeA.id,
    reason: 'spam',
  });
  assert.equal(reopened.collapsed, true);
  assert.equal(reopened.report.id, first.report.id);
  assert.equal(reopened.report.reportCount, 3);
  assert.equal(reopened.report.status, 'open');
  assert.equal(reopened.report.resolvedAt, null);
  assert.equal(reopened.report.resolutionAction, null);
  assert.equal(reopened.report.handledBy, null);
  assert.equal(reopened.report.escalated, false);
  assert.equal(repo.getReport(first.report.id).reportCount, 3);
});

/* -------------------------------------------------------------------------- */
/* 3. Queue ordering and filters                                              */
/* -------------------------------------------------------------------------- */

test('the open queue sorts by severity then age and honours filters', (t) => {
  const db = seededDatabase(t);
  let current = new Date('2026-03-01T00:00:00.000Z');
  const service = new ReportModerationService(db, { now: () => current });
  const moderator = actor(db, 'moderator@cookella.example');
  const demo = userId(db, 'demo@cookella.example');
  const chef = userId(db, 'chef@cookella.example');
  const recipes = publishedRecipeIds(db, 6);
  const submissionId = insertSubmission(db, { ownerId: chef });

  const submit = (reporterId, targetType, targetId, reason, minutes) => {
    current = new Date(Date.UTC(2026, 2, 1, 0, minutes, 0));
    return service.submitReport({ reporterId, targetType, targetId, reason }).report;
  };

  const lowOld = submit(demo, 'recipe', recipes[0].id, 'spam', 1);
  const critical = submit(demo, 'recipe', recipes[1].id, 'safety', 2);
  const highOld = submit(demo, 'recipe', recipes[2].id, 'abuse', 3);
  const mediumOld = submit(demo, 'recipe', recipes[3].id, 'wrong_instructions', 4);
  const mediumNew = submit(demo, 'recipe', recipes[4].id, 'missing_ingredient', 5);
  const highNew = submit(demo, 'recipe', recipes[5].id, 'copyright', 6);
  const lowNew = submit(chef, 'submission', submissionId, 'other', 7);

  const ids = (page) => page.items.map((item) => item.id);
  const expected = [
    critical.id,
    highOld.id,
    highNew.id,
    mediumOld.id,
    mediumNew.id,
    lowOld.id,
    lowNew.id,
  ];

  const all = service.listQueue(moderator);
  assert.equal(all.status, 'active');
  assert.equal(all.total, 7);
  assert.deepEqual(ids(all), expected);
  // Severity is non-increasing across the list.
  for (let i = 1; i < all.items.length; i += 1) {
    assert.ok(SEVERITY_RANK[all.items[i - 1].severity] >= SEVERITY_RANK[all.items[i].severity]);
  }

  // Severity contract per reason.
  assert.equal(lowOld.severity, 'low');
  assert.equal(critical.severity, 'critical');
  assert.equal(highOld.severity, 'high');
  assert.equal(mediumOld.severity, 'medium');

  // Filters.
  assert.deepEqual(ids(service.listQueue(moderator, { targetType: 'recipe' })), expected.slice(0, 6));
  assert.deepEqual(ids(service.listQueue(moderator, { targetType: 'submission' })), [lowNew.id]);
  assert.deepEqual(ids(service.listQueue(moderator, { reason: 'spam' })), [lowOld.id]);
  assert.deepEqual(ids(service.listQueue(moderator, { reporterId: chef })), [lowNew.id]);
  assert.deepEqual(ids(service.listQueue(moderator, { reporterId: demo })), expected.slice(0, 6));
  assert.deepEqual(ids(service.listQueue(moderator, { targetId: recipes[2].id })), [highOld.id]);
  assert.deepEqual(ids(service.listQueue(moderator, { severity: 'medium' })), [mediumOld.id, mediumNew.id]);
  assert.deepEqual(ids(service.listQueue(moderator, { minSeverity: 'high' })), [
    critical.id,
    highOld.id,
    highNew.id,
  ]);
  assert.deepEqual(ids(service.listQueue(moderator, { minSeverity: 'critical' })), [critical.id]);
  assert.deepEqual(ids(service.listQueue(moderator, { escalated: true })), []);

  // Pagination keeps total and slice consistent.
  const page = service.listQueue(moderator, { limit: 2, offset: 1 });
  assert.equal(page.total, 7);
  assert.equal(page.limit, 2);
  assert.equal(page.offset, 1);
  assert.deepEqual(ids(page), [highOld.id, highNew.id]);

  // Escalation lifts a report to critical and keeps it in the active queue.
  const escalated = service.resolve(moderator, {
    reportId: lowOld.id,
    action: 'escalate',
    note: 'needs senior review',
  });
  assert.equal(escalated.report.status, 'reviewing');
  assert.equal(escalated.report.severity, 'critical');
  assert.equal(escalated.report.escalated, true);
  assert.equal(escalated.report.resolvedAt, null);

  const afterEscalation = service.listQueue(moderator);
  // Same severity as critical, but older, so it moves to the top of the queue.
  const expectedAfterEscalation = [lowOld.id, ...expected.filter((id) => id !== lowOld.id)];
  assert.deepEqual(ids(afterEscalation), expectedAfterEscalation);
  assert.equal(afterEscalation.total, 7);
  assert.deepEqual(ids(service.listQueue(moderator, { status: 'reviewing' })), [lowOld.id]);
  assert.deepEqual(
    ids(service.listQueue(moderator, { status: 'open' })),
    expected.filter((id) => id !== lowOld.id),
  );
  assert.deepEqual(ids(service.listQueue(moderator, { escalated: true })), [lowOld.id]);
  assert.deepEqual(ids(service.listQueue(moderator, { severity: 'critical' })), [lowOld.id, critical.id]);

  // Resolved/dismissed reports leave the active queue and appear under status filters.
  service.resolve(moderator, { reportId: critical.id, action: 'dismiss' });
  assert.equal(service.listQueue(moderator).total, 6);
  assert.deepEqual(ids(service.listQueue(moderator, { status: 'dismissed' })), [critical.id]);
  assert.equal(service.listQueue(moderator, { status: 'all' }).total, 7);

  // Invalid filters are typed errors.
  assert.throws(
    () => service.listQueue(moderator, { status: 'bogus' }),
    (error) => error instanceof ReportError && error.code === 'INVALID_FILTER',
  );
  assert.throws(
    () => service.listQueue(moderator, { severity: 'extreme' }),
    (error) => error instanceof ReportError && error.code === 'INVALID_FILTER',
  );
  assert.throws(
    () => service.listQueue(moderator, { reason: 'rude' }),
    (error) => error instanceof ReportError && error.code === 'INVALID_FILTER',
  );
});

/* -------------------------------------------------------------------------- */
/* 4. Resolution actions: audit + reporter notification                       */
/* -------------------------------------------------------------------------- */

test('each resolution action writes an audit entry and notifies the reporter', (t) => {
  const db = seededDatabase(t);
  let current = new Date('2026-04-01T09:00:00.000Z');
  const service = new ReportModerationService(db, { now: () => current });
  const moderator = actor(db, 'moderator@cookella.example');
  const demo = actor(db, 'demo@cookella.example');
  const chef = actor(db, 'chef@cookella.example');
  const translator = actor(db, 'translator@cookella.example');
  const recipes = publishedRecipeIds(db, 3);
  const submissionId = insertSubmission(db, { ownerId: chef.id });

  const dismissReport = service.submitReport({
    reporterId: demo.id,
    targetType: 'recipe',
    targetId: recipes[0].id,
    reason: 'spam',
    details: 'looks like spam',
  }).report;
  const hideReport = service.submitReport({
    reporterId: chef.id,
    targetType: 'recipe',
    targetId: recipes[1].id,
    reason: 'wrong_instructions',
    details: 'steps are wrong',
  }).report;
  const warnReport = service.submitReport({
    reporterId: translator.id,
    targetType: 'recipe',
    targetId: recipes[2].id,
    reason: 'abuse',
    details: 'abusive description',
  }).report;
  const escalateReport = service.submitReport({
    reporterId: demo.id,
    targetType: 'submission',
    targetId: submissionId,
    reason: 'copyright',
    details: 'copied from a cookbook',
  }).report;

  const cases = [
    { report: dismissReport, action: 'dismiss', reporter: demo, expectStatus: 'dismissed' },
    { report: hideReport, action: 'hide_content', reporter: chef, expectStatus: 'resolved' },
    { report: warnReport, action: 'warn_user', reporter: translator, expectStatus: 'resolved' },
    { report: escalateReport, action: 'escalate', reporter: demo, expectStatus: 'reviewing' },
  ];

  for (const scenario of cases) {
    const minute = cases.indexOf(scenario) + 1;
    current = new Date(Date.UTC(2026, 3, 1, 9, minute, 0));
    const beforeReporterNotifications = listNotifications(db, {
      userId: scenario.reporter.id,
      type: 'moderation_outcome',
    }).length;

    const result = service.resolve(moderator, {
      reportId: scenario.report.id,
      action: scenario.action,
      note: `note for ${scenario.action}`,
    });

    assert.equal(result.action, scenario.action);
    assert.equal(result.report.id, scenario.report.id);
    assert.equal(result.report.status, scenario.expectStatus);
    assert.equal(result.report.resolutionAction, scenario.action);
    assert.equal(result.report.resolutionNote, `note for ${scenario.action}`);
    assert.equal(result.report.handledBy, moderator.id);
    assert.equal(result.report.updatedAt, current.toISOString());
    if (scenario.action === 'escalate') {
      assert.equal(result.report.resolvedAt, null);
      assert.equal(result.report.severity, 'critical');
      assert.equal(result.report.escalated, true);
    } else {
      assert.equal(result.report.resolvedAt, current.toISOString());
    }

    // Audit entry describes the action, actor and before/after state.
    assert.ok(result.auditId > 0);
    const audit = listAuditLog(db, {
      entityType: 'report',
      entityId: String(scenario.report.id),
    });
    const entry = audit.find((row) => row.id === result.auditId);
    assert.ok(entry, `audit entry ${result.auditId} must exist`);
    assert.equal(entry.actorId, moderator.id);
    assert.equal(entry.action, `report.${scenario.action}`);
    assert.equal(entry.entityType, 'report');
    assert.equal(entry.entityId, String(scenario.report.id));
    assert.equal(entry.beforeState.status, 'open');
    assert.equal(entry.beforeState.severity, scenario.report.severity);
    assert.equal(entry.afterState.status, scenario.expectStatus);
    assert.equal(entry.afterState.resolutionAction, scenario.action);
    if (scenario.action === 'hide_content') {
      assert.equal(entry.afterState.hiddenContent.targetType, 'recipe');
      assert.equal(entry.afterState.hiddenContent.targetId, recipes[1].id);
    }
    if (scenario.action === 'warn_user') {
      assert.equal(entry.afterState.targetAuthorId, recipes[2].authorId);
    }

    // Reporter notification is created and linked to the report.
    const notifications = listNotifications(db, {
      userId: scenario.reporter.id,
      type: 'moderation_outcome',
    });
    assert.equal(notifications.length, beforeReporterNotifications + 1);
    const reporterNotification = notifications[0];
    assert.ok(result.notifications.some((n) => n.id === reporterNotification.id));
    assert.equal(reporterNotification.data.reportId, scenario.report.id);
    assert.equal(reporterNotification.data.action, scenario.action);
    assert.equal(reporterNotification.data.auditId, result.auditId);
    assert.equal(reporterNotification.data.targetType, scenario.report.targetType);
    assert.ok(reporterNotification.title.trim().length > 0);
    assert.ok(reporterNotification.body.trim().length > 0);

    // Persian reporters receive Persian copy.
    if (scenario.reporter === chef || scenario.reporter === translator) {
      assert.match(reporterNotification.title, PERSIAN_RE);
      assert.match(reporterNotification.body, PERSIAN_RE);
    } else {
      assert.doesNotMatch(reporterNotification.title, PERSIAN_RE);
    }
  }

  // warn_user additionally warns the content author (chef authored the recipe).
  const chefNotifications = listNotifications(db, {
    userId: chef.id,
    type: 'moderation_outcome',
  });
  const warning = chefNotifications.find(
    (notification) => notification.data.warning === true && notification.data.action === 'warn_user',
  );
  assert.ok(warning, 'target author must receive a moderation warning');
  assert.equal(warning.data.reportId, warnReport.id);
  assert.match(warning.title, PERSIAN_RE);

  // dismiss/hide/warn resolve the report; escalate leaves it active.
  assert.equal(service.getReportForModerator(moderator, dismissReport.id).status, 'dismissed');
  assert.equal(service.getReportForModerator(moderator, hideReport.id).status, 'resolved');
  assert.equal(service.getReportForModerator(moderator, warnReport.id).status, 'resolved');
  assert.equal(service.getReportForModerator(moderator, escalateReport.id).status, 'reviewing');

  // Hiding removed the recipe from the public detail query; the others remain.
  const detailRepo = new RecipeDetailRepository(db);
  assert.equal(detailRepo.findPublishedBySlug(recipes[1].slug), null);
  assert.ok(detailRepo.findPublishedBySlug(recipes[0].slug));
  assert.ok(detailRepo.findPublishedBySlug(recipes[2].slug));

  // Terminal reports cannot be resolved again; no extra audit/notification.
  const auditCountBefore = listAuditLog(db, { entityType: 'report' }).length;
  for (const report of [dismissReport, hideReport, warnReport]) {
    assert.throws(
      () => service.resolve(moderator, { reportId: report.id, action: 'dismiss' }),
      (error) => error instanceof ReportError && error.code === 'REPORT_ALREADY_RESOLVED',
    );
  }
  assert.equal(listAuditLog(db, { entityType: 'report' }).length, auditCountBefore);

  // Escalated reports can still be resolved afterwards.
  const closedAfterEscalation = service.resolve(moderator, {
    reportId: escalateReport.id,
    action: 'dismiss',
    note: 'copyright claim withdrawn',
  });
  assert.equal(closedAfterEscalation.report.status, 'dismissed');

  // Authorization and validation errors.
  assert.throws(
    () => service.resolve({ id: demo.id, role: 'user' }, { reportId: dismissReport.id, action: 'dismiss' }),
    AdminAuthorizationError,
  );
  assert.throws(
    () => service.resolve({ id: chef.id, role: 'creator' }, { reportId: warnReport.id, action: 'dismiss' }),
    AdminAuthorizationError,
  );
  assert.throws(
    () => service.listQueue({ id: demo.id, role: 'user' }),
    AdminAuthorizationError,
  );
  assert.throws(
    () => service.resolve(moderator, { reportId: 999999, action: 'dismiss' }),
    (error) => error instanceof ReportError && error.code === 'REPORT_NOT_FOUND',
  );
  assert.throws(
    () => service.resolve(moderator, { reportId: escalateReport.id, action: 'explode' }),
    (error) => error instanceof ReportError && error.code === 'INVALID_ACTION',
  );

  // A failing hide on a missing target rolls back report, audit and notification.
  const ghost = service.submitReport({
    reporterId: demo.id,
    targetType: 'recipe',
    targetId: 999999,
    reason: 'spam',
  }).report;
  const ghostAuditBefore = listAuditLog(db, { entityType: 'report' }).length;
  const ghostNotificationsBefore = listNotifications(db, {
    userId: demo.id,
    type: 'moderation_outcome',
  }).length;
  assert.throws(
    () => service.resolve(moderator, { reportId: ghost.id, action: 'hide_content' }),
    (error) => error instanceof ReportError && error.code === 'TARGET_NOT_FOUND',
  );
  assert.equal(service.getReportForModerator(moderator, ghost.id).status, 'open');
  assert.equal(listAuditLog(db, { entityType: 'report' }).length, ghostAuditBefore);
  assert.equal(
    listNotifications(db, { userId: demo.id, type: 'moderation_outcome' }).length,
    ghostNotificationsBefore,
  );
});

/* -------------------------------------------------------------------------- */
/* 5. Hiding removes content from public queries but not from moderators      */
/* -------------------------------------------------------------------------- */

test('hiding content removes it from public queries while it remains visible to moderators', (t) => {
  const db = seededDatabase(t);
  let current = new Date('2026-05-01T08:00:00.000Z');
  const service = new ReportModerationService(db, { now: () => current });
  const repo = new ReportRepository(db);
  const moderator = actor(db, 'moderator@cookella.example');
  const reporter = userId(db, 'demo@cookella.example');
  const chef = userId(db, 'chef@cookella.example');
  const recipe = firstPublishedRecipe(db);
  const detailRepo = new RecipeDetailRepository(db);
  const socialRepo = new SocialRepository(db);

  const reviewId = insertReview(db, { recipeId: recipe.id, ownerId: chef });
  const commentId = insertComment(db, { recipeId: recipe.id, ownerId: chef, id: 601 });
  const submissionId = insertSubmission(db, { ownerId: chef });
  const collectionId = insertCollection(db, { ownerId: chef });

  // Public queries see all targets before any hiding.
  assert.ok(detailRepo.findPublishedBySlug(recipe.slug));
  assert.ok(repo.listPublicContent('recipe').some((item) => item.targetId === recipe.id));
  assert.ok(repo.listPublicContent('review').some((item) => item.targetId === reviewId));
  assert.ok(repo.listPublicContent('comment').some((item) => item.targetId === commentId));
  assert.ok(repo.listPublicContent('submission').some((item) => item.targetId === submissionId));
  assert.ok(repo.listPublicContent('collection').some((item) => item.targetId === collectionId));
  assert.ok(
    socialRepo.listComments('recipe', String(recipe.id)).some((comment) => comment.id === String(commentId)),
  );

  const hide = (targetType, targetId, reason) => {
    current = new Date(current.getTime() + 60_000);
    const report = service.submitReport({ reporterId: reporter, targetType, targetId, reason }).report;
    const result = service.resolve(moderator, {
      reportId: report.id,
      action: 'hide_content',
      note: `hide ${targetType}`,
    });
    assert.equal(result.hiddenContent.targetType, targetType);
    assert.equal(result.hiddenContent.targetId, targetId);
    assert.equal(result.report.status, 'resolved');
    return result;
  };

  // Recipe.
  hide('recipe', recipe.id, 'safety');
  assert.equal(detailRepo.findPublishedBySlug(recipe.slug), null);
  assert.ok(!repo.listPublicContent('recipe').some((item) => item.targetId === recipe.id));
  const recipeForModerators = repo
    .listContentForModerators('recipe')
    .find((item) => item.targetId === recipe.id);
  assert.ok(recipeForModerators, 'hidden recipe must remain visible to moderators');
  assert.equal(recipeForModerators.hidden, true);
  assert.equal(repo.isHiddenFromPublic('recipe', recipe.id), true);
  const hiddenRow = db.prepare('SELECT status, deleted_at FROM recipes WHERE id = ?').get(recipe.id);
  assert.equal(hiddenRow.status, 'archived');
  assert.ok(hiddenRow.deleted_at);

  // Review.
  hide('review', reviewId, 'abuse');
  assert.ok(!repo.listPublicContent('review').some((item) => item.targetId === reviewId));
  const reviewForModerators = repo
    .listContentForModerators('review')
    .find((item) => item.targetId === reviewId);
  assert.ok(reviewForModerators);
  assert.equal(reviewForModerators.hidden, true);
  assert.equal(reviewForModerators.title, 'A review');
  assert.equal(db.prepare('SELECT status FROM reviews WHERE id = ?').get(reviewId).status, 'hidden');

  // Comment.
  hide('comment', commentId, 'spam');
  assert.ok(
    !socialRepo.listComments('recipe', String(recipe.id)).some((comment) => comment.id === String(commentId)),
  );
  assert.ok(!repo.listPublicContent('comment').some((item) => item.targetId === commentId));
  const commentForModerators = repo
    .listContentForModerators('comment')
    .find((item) => item.targetId === commentId);
  assert.ok(commentForModerators);
  assert.equal(commentForModerators.hidden, true);
  assert.equal(commentForModerators.title, 'A community comment');

  // Submission.
  hide('submission', submissionId, 'copyright');
  assert.ok(!repo.listPublicContent('submission').some((item) => item.targetId === submissionId));
  const submissionForModerators = repo
    .listContentForModerators('submission')
    .find((item) => item.targetId === submissionId);
  assert.ok(submissionForModerators);
  assert.equal(submissionForModerators.hidden, true);
  assert.equal(submissionForModerators.status, 'archived');

  // Collection.
  hide('collection', collectionId, 'other');
  assert.ok(!repo.listPublicContent('collection').some((item) => item.targetId === collectionId));
  const collectionForModerators = repo
    .listContentForModerators('collection')
    .find((item) => item.targetId === collectionId);
  assert.ok(collectionForModerators);
  assert.equal(collectionForModerators.hidden, true);
  assert.equal(db.prepare('SELECT is_public FROM collections WHERE id = ?').get(collectionId).is_public, 0);

  // User: suspended users disappear from public listings, moderators see them.
  hide('user', chef, 'abuse');
  assert.ok(!repo.listPublicContent('user').some((item) => item.targetId === chef));
  assert.ok(repo.listContentForModerators('user').some((item) => item.targetId === chef && item.hidden));
  assert.equal(db.prepare('SELECT status FROM users WHERE id = ?').get(chef).status, 'suspended');

  // Hidden marker rows record who hid the content and why.
  const marker = repo.getHiddenContent('recipe', recipe.id);
  assert.ok(marker);
  assert.equal(marker.hiddenBy, moderator.id);
  assert.equal(marker.reason, 'safety');
  assert.ok(marker.hiddenAt);
  assert.equal(marker.title, recipeForModerators.title);

  // The queue reflects all six resolved hide reports.
  const queue = service.listQueue(moderator, { status: 'resolved' });
  assert.equal(queue.total, 6);
  assert.ok(queue.items.every((item) => item.resolutionAction === 'hide_content'));
});

/* -------------------------------------------------------------------------- */
/* 6. HTTP routes under /moderation/reports                                   */
/* -------------------------------------------------------------------------- */

test('moderation report routes enforce authentication, authorization and validation', (t) => {
  const db = seededDatabase(t);
  const recipe = firstPublishedRecipe(db);
  const demo = actor(db, 'demo@cookella.example');
  const moderator = actor(db, 'moderator@cookella.example');
  const now = () => new Date('2026-06-01T12:00:00.000Z');

  const call = (overrides) =>
    handleModerationRequest(
      {
        method: 'GET',
        path: '/moderation/reports',
        userId: null,
        ...overrides,
      },
      { db, now },
    );
  const parse = (response) => JSON.parse(response.body);

  // Anonymous requests are rejected before routing.
  const anonymous = call({ userId: null, path: '/moderation/reports' });
  assert.equal(anonymous.status, 401);

  // Any signed-in user can file a report.
  const created = call({
    method: 'POST',
    path: '/moderation/reports',
    userId: String(demo.id),
    body: JSON.stringify({
      targetType: 'recipe',
      targetId: recipe.id,
      reason: 'spam',
      details: 'spammy description',
    }),
  });
  assert.equal(created.status, 201);
  const createdBody = parse(created);
  assert.equal(createdBody.collapsed, false);
  assert.equal(createdBody.report.reporterId, demo.id);
  assert.equal(createdBody.report.reason, 'spam');
  const reportId = createdBody.report.id;

  // Duplicate from the same user collapses.
  const duplicate = call({
    method: 'POST',
    path: '/moderation/reports',
    userId: String(demo.id),
    body: {
      targetType: 'recipe',
      targetId: recipe.id,
      reason: 'safety',
      details: 'escalated detail',
    },
  });
  assert.equal(duplicate.status, 200);
  assert.equal(parse(duplicate).collapsed, true);
  assert.equal(parse(duplicate).report.id, reportId);
  assert.equal(parse(duplicate).report.reportCount, 2);

  // Regular users cannot read the queue or resolve reports.
  assert.equal(call({ userId: String(demo.id), path: '/moderation/reports' }).status, 403);
  assert.equal(
    call({
      method: 'POST',
      userId: String(demo.id),
      path: `/moderation/reports/${reportId}/resolve`,
      body: { action: 'dismiss' },
    }).status,
    403,
  );

  // Moderator queue with filters (also under a locale prefix).
  const queue = call({
    userId: String(moderator.id),
    path: '/fa/moderation/reports',
    query: new URLSearchParams({ status: 'active', targetType: 'recipe', minSeverity: 'medium' }),
  });
  assert.equal(queue.status, 200);
  const queueBody = parse(queue);
  assert.equal(queueBody.total, 1);
  assert.equal(queueBody.items[0].id, reportId);
  assert.equal(queueBody.items[0].reportCount, 2);

  const invalidFilter = call({
    userId: String(moderator.id),
    path: '/moderation/reports',
    query: { severity: 'extreme' },
  });
  assert.equal(invalidFilter.status, 422);
  assert.equal(parse(invalidFilter).error.code, 'INVALID_FILTER');

  // Single report lookup.
  const single = call({ userId: String(moderator.id), path: `/moderation/reports/${reportId}` });
  assert.equal(single.status, 200);
  assert.equal(parse(single).report.id, reportId);
  assert.equal(call({ userId: String(moderator.id), path: '/moderation/reports/999999' }).status, 404);

  // Resolution through the route writes audit + notification.
  const resolved = call({
    method: 'POST',
    userId: String(moderator.id),
    path: `/moderation/reports/${reportId}/resolve`,
    body: { action: 'dismiss', note: 'not spam after all' },
  });
  assert.equal(resolved.status, 200);
  const resolvedBody = parse(resolved);
  assert.equal(resolvedBody.report.status, 'dismissed');
  assert.equal(resolvedBody.action, 'dismiss');
  assert.ok(resolvedBody.auditId > 0);
  assert.equal(resolvedBody.notifications[0].userId, demo.id);

  const audit = listAuditLog(db, { entityType: 'report', entityId: String(reportId) });
  assert.equal(audit.length, 1);
  assert.equal(audit[0].action, 'report.dismiss');
  const notifications = listNotifications(db, { userId: demo.id, type: 'moderation_outcome' });
  assert.equal(notifications.length, 1);

  // Resolving twice conflicts.
  const again = call({
    method: 'POST',
    userId: String(moderator.id),
    path: `/moderation/reports/${reportId}/resolve`,
    body: { action: 'dismiss' },
  });
  assert.equal(again.status, 409);
  assert.equal(parse(again).error.code, 'CONFLICT');

  // Validation errors.
  const badReason = call({
    method: 'POST',
    path: '/moderation/reports',
    userId: String(demo.id),
    body: { targetType: 'recipe', targetId: recipe.id, reason: 'rude' },
  });
  assert.equal(badReason.status, 422);
  assert.equal(parse(badReason).error.code, 'INVALID_REASON');

  const badAction = call({
    method: 'POST',
    userId: String(moderator.id),
    path: `/moderation/reports/${reportId}/resolve`,
    body: { action: 'explode' },
  });
  assert.equal(badAction.status, 422);
  assert.equal(parse(badAction).error.code, 'INVALID_ACTION');

  const badJson = call({
    method: 'POST',
    userId: String(demo.id),
    path: '/moderation/reports',
    body: '{not json',
  });
  assert.equal(badJson.status, 422);

  // Routing errors.
  assert.equal(call({ userId: String(moderator.id), path: '/moderation/reports/abc' }).status, 404);
  assert.equal(call({ userId: String(moderator.id), path: '/moderation/reports/1/unknown' }).status, 404);
  const wrongMethod = call({
    method: 'DELETE',
    userId: String(moderator.id),
    path: '/moderation/reports',
  });
  assert.equal(wrongMethod.status, 405);
  const wrongResolveMethod = call({
    method: 'GET',
    userId: String(moderator.id),
    path: `/moderation/reports/${reportId}/resolve`,
  });
  assert.equal(wrongResolveMethod.status, 405);
});
