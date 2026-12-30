/**
 * Tests for moderator editorial actions (assign reviewer, request changes,
 * approve, reject with reason, publish, archive), their authorized API
 * handlers, workflow-table enforcement, audit trail, reviewer assignment
 * records and localized submitter notifications.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { runSeed } from '../scripts/seed.ts';
import {
  AdminAuthorizationError,
  hasAdminPermission,
} from '../src/server/domain/admin/permissions.ts';
import {
  EditorialConflictError,
  EditorialModerationService,
  EditorialValidationError,
  EDITORIAL_ACTIONS,
} from '../src/server/domain/moderation/editorial-actions.ts';
import { handleModerationRequest } from '../src/server/domain/moderation/routes.ts';
import {
  EditorialRepository,
} from '../src/server/repositories/editorial.repository.ts';
import {
  listNotifications,
  markNotificationRead,
} from '../src/server/repositories/notification.repository.ts';
import { listAuditLog } from '../src/server/repositories/audit.repository.ts';
import { WorkflowRepository } from '../src/server/repositories/workflow.repository.ts';

const NOW = '2026-12-29T12:00:00.000Z';
const LATER = '2026-12-29T13:30:00.000Z';
const PERSIAN_RE = /[\u0600-\u06FF]/;

function seededDatabase(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cookella-moderation-'));
  const dbPath = path.join(root, 'cookella.db');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  runSeed({ dbPath });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  t.after(() => db.close());
  return { db, dbPath };
}

function userId(db, email) {
  const row = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  assert.ok(row, `seeded user ${email} must exist`);
  return Number(row.id);
}

function roleActor(db, email) {
  const row = db.prepare('SELECT id, role FROM users WHERE email = ?').get(email);
  return { id: Number(row.id), role: String(row.role) };
}

function insertSubmission(
  db,
  { status = 'draft', title = 'Test submission', ownerEmail = 'demo@cookella.example', recipeId = null } = {},
) {
  const ownerId = userId(db, ownerEmail);
  const result = db
    .prepare(
      `INSERT INTO submissions (user_id, recipe_id, title, status)
       VALUES (?, ?, ?, ?)`,
    )
    .run(ownerId, recipeId, title, status);
  return Number(result.lastInsertRowid);
}

function insertRecipe(db, { slug, status = 'submitted', nameEn = 'Workflow Recipe', nameFa = 'دستور گردش‌کار' }) {
  const result = db
    .prepare(
      `INSERT INTO recipes (slug, name_en, name_fa, status)
       VALUES (?, ?, ?, ?)`,
    )
    .run(slug, nameEn, nameFa, status);
  return Number(result.lastInsertRowid);
}

function submissionRow(db, id) {
  const row = db
    .prepare(
      `SELECT status, editor_notes, assigned_editor_id, submitted_at,
              reviewed_at, published_at, updated_at
         FROM submissions WHERE id = ?`,
    )
    .get(id);
  return {
    status: String(row.status),
    editorNotes: row.editor_notes === null ? null : String(row.editor_notes),
    assignedEditorId: row.assigned_editor_id === null ? null : Number(row.assigned_editor_id),
    submittedAt: row.submitted_at === null ? null : String(row.submitted_at),
    reviewedAt: row.reviewed_at === null ? null : String(row.reviewed_at),
    publishedAt: row.published_at === null ? null : String(row.published_at),
    updatedAt: row.updated_at === null ? null : String(row.updated_at),
  };
}

function recipeRow(db, id) {
  const row = db.prepare('SELECT status, published_at FROM recipes WHERE id = ?').get(id);
  return {
    status: String(row.status),
    publishedAt: row.published_at === null ? null : String(row.published_at),
  };
}

function setStatusDirect(db, { submissionId, recipeId = null, status }) {
  db.prepare('UPDATE submissions SET status = ? WHERE id = ?').run(status, submissionId);
  if (recipeId !== null) {
    db.prepare('UPDATE recipes SET status = ? WHERE id = ?').run(status, recipeId);
  }
}

function auditCountFor(db, submissionId) {
  return listAuditLog(db, { entityType: 'submission', entityId: String(submissionId), limit: 500 }).length;
}

function notificationCountFor(db, ownerId) {
  return listNotifications(db, { userId: ownerId, limit: 200 }).length;
}

/** A scenario fixture: a legal source state plus the moderator action to run. */
const ACTION_SCENARIOS = [
  {
    action: 'assign_reviewer',
    endpoint: 'assign-reviewer',
    from: 'submitted',
    to: 'under_review',
    run: (service, actor, id, editorId) =>
      service.assignReviewer(actor, id, { reviewerId: editorId, note: 'Please review this recipe.' }),
    body: (editorId) => ({ reviewerId: editorId, note: 'Please review this recipe.' }),
    expectedType: 'submission_status',
  },
  {
    action: 'request_changes',
    endpoint: 'request-changes',
    from: 'under_review',
    to: 'changes_requested',
    run: (service, actor, id) =>
      service.requestChanges(actor, id, { reason: 'Please list the salt quantity.' }),
    body: () => ({ reason: 'Please list the salt quantity.' }),
    expectedType: 'submission_status',
  },
  {
    action: 'approve',
    endpoint: 'approve',
    from: 'under_review',
    to: 'approved',
    run: (service, actor, id) => service.approve(actor, id, { note: 'Looks great.' }),
    body: () => ({ note: 'Looks great.' }),
    expectedType: 'submission_status',
  },
  {
    action: 'reject',
    endpoint: 'reject',
    from: 'under_review',
    to: 'rejected',
    run: (service, actor, id) =>
      service.reject(actor, id, { reason: 'Duplicate of an existing recipe.' }),
    body: () => ({ reason: 'Duplicate of an existing recipe.' }),
    expectedType: 'moderation_outcome',
  },
  {
    action: 'publish',
    endpoint: 'publish',
    from: 'approved',
    to: 'published',
    run: (service, actor, id) => service.publish(actor, id, { note: 'Scheduled for today.' }),
    body: () => ({ note: 'Scheduled for today.' }),
    expectedType: 'submission_status',
  },
  {
    action: 'archive',
    endpoint: 'archive',
    from: 'published',
    to: 'archived',
    run: (service, actor, id) => service.archive(actor, id, { note: 'Seasonal content retired.' }),
    body: () => ({ note: 'Seasonal content retired.' }),
    expectedType: 'moderation_outcome',
  },
];

/* -------------------------------------------------------------------------- */
/* Service: transitions, audit, notifications                                 */
/* -------------------------------------------------------------------------- */

test('each moderator action performs its legal transition and writes an audit entry', (t) => {
  const { db } = seededDatabase(t);
  const service = new EditorialModerationService(db, { now: () => new Date(NOW) });
  const moderator = roleActor(db, 'moderator@cookella.example');
  const editorId = userId(db, 'editor@cookella.example');
  const demoId = userId(db, 'demo@cookella.example');

  for (const [index, scenario] of ACTION_SCENARIOS.entries()) {
    const recipeId = insertRecipe(db, { slug: `zz-mod-audit-${index}`, status: scenario.from });
    const submissionId = insertSubmission(db, {
      status: scenario.from,
      recipeId,
      title: `Audit ${scenario.action}`,
    });
    const auditBefore = auditCountFor(db, submissionId);
    const notificationsBefore = notificationCountFor(db, demoId);

    const result = scenario.run(service, moderator, submissionId, editorId);

    assert.equal(result.action, scenario.action);
    assert.equal(result.from, scenario.from, `${scenario.action}: from state`);
    assert.equal(result.to, scenario.to, `${scenario.action}: to state`);
    assert.equal(result.changedAt, NOW);
    assert.equal(result.actorId, moderator.id);

    const sub = submissionRow(db, submissionId);
    assert.equal(sub.status, scenario.to, `${scenario.action}: submission status`);
    assert.equal(sub.updatedAt, NOW);
    const recipe = recipeRow(db, recipeId);
    assert.equal(recipe.status, scenario.to, `${scenario.action}: linked recipe status`);
    if (scenario.to === 'published') {
      assert.equal(recipe.publishedAt, NOW);
      assert.equal(sub.publishedAt, NOW);
    }
    if (scenario.action === 'request_changes') {
      assert.equal(sub.editorNotes, 'Please list the salt quantity.');
    }
    if (scenario.action === 'reject') {
      assert.equal(sub.editorNotes, 'Duplicate of an existing recipe.');
    }
    if (scenario.action === 'approve') {
      assert.equal(sub.editorNotes, 'Looks great.');
      assert.equal(sub.reviewedAt, NOW);
    }

    // Action-specific audit entry with actor, before/after and timestamp.
    const actionAudit = listAuditLog(db, {
      action: `moderation.${scenario.action}`,
      entityType: 'submission',
      entityId: String(submissionId),
    });
    assert.equal(actionAudit.length, 1, `${scenario.action}: one action audit entry`);
    const entry = actionAudit[0];
    assert.equal(entry.actorId, moderator.id);
    assert.equal(entry.createdAt, NOW);
    assert.deepEqual(entry.beforeState.status, scenario.from);
    assert.deepEqual(entry.afterState.status, scenario.to);
    assert.equal(entry.afterState.action, scenario.action);
    assert.equal(entry.afterState.notificationId, result.notification.id);
    assert.equal(entry.afterState.changedAt, NOW);

    // The underlying workflow transition is audited as well.
    const workflowAudit = listAuditLog(db, {
      action: 'workflow.transition',
      entityType: 'submission',
      entityId: String(submissionId),
    });
    assert.equal(workflowAudit.length, 1, `${scenario.action}: workflow audit entry`);
    assert.equal(workflowAudit[0].actorId, moderator.id);
    assert.equal(workflowAudit[0].afterState.status, scenario.to);

    // Exactly one notification was created for the submitter by this action.
    assert.equal(notificationCountFor(db, demoId), notificationsBefore + 1);
    assert.equal(auditCountFor(db, submissionId), auditBefore + 2);
  }

  // All six actions are covered by the scenario table.
  assert.deepEqual(
    ACTION_SCENARIOS.map((scenario) => scenario.action),
    [...EDITORIAL_ACTIONS],
  );
});

test('every moderator action creates a localized in-app notification for the submitter', (t) => {
  const { db } = seededDatabase(t);
  const service = new EditorialModerationService(db, { now: () => new Date(NOW) });
  const moderator = roleActor(db, 'moderator@cookella.example');
  const editorId = userId(db, 'editor@cookella.example');

  const owners = [
    { email: 'demo@cookella.example', locale: 'en', title: 'Herb Chicken Stew' },
    { email: 'chef@cookella.example', locale: 'fa', title: 'خورش مرغ و سبزیجات' },
  ];

  for (const owner of owners) {
    const ownerId = userId(db, owner.email);
    const before = listNotifications(db, { userId: ownerId, limit: 200 }).length;

    for (const [index, scenario] of ACTION_SCENARIOS.entries()) {
      const submissionId = insertSubmission(db, {
        status: scenario.from,
        ownerEmail: owner.email,
        title: owner.title,
      });
      const result = scenario.run(service, moderator, submissionId, editorId);
      const notification = result.notification;

      assert.equal(notification.userId, ownerId, `${owner.locale}/${scenario.action}: recipient`);
      assert.equal(notification.type, scenario.expectedType);
      assert.equal(notification.channel, 'in_app');
      assert.equal(notification.readAt, null);
      assert.equal(notification.createdAt, NOW);
      assert.ok(notification.title.trim().length > 0);
      assert.ok(notification.body.trim().length > 0);

      // Machine-readable context travels with the notification.
      assert.equal(notification.data.submissionId, submissionId);
      assert.equal(notification.data.action, scenario.action);
      assert.equal(notification.data.from, scenario.from);
      assert.equal(notification.data.to, scenario.to);
      assert.equal(notification.data.locale, owner.locale);

      // The submission title appears in the body of every message.
      assert.ok(
        notification.body.includes(owner.title),
        `${owner.locale}/${scenario.action}: body mentions submission title`,
      );

      if (owner.locale === 'en') {
        assert.equal(PERSIAN_RE.test(notification.title), false);
        assert.equal(PERSIAN_RE.test(notification.body), false);
        assert.ok(notification.body.includes(owner.title));
      } else {
        assert.equal(PERSIAN_RE.test(notification.title), true, `fa/${scenario.action}: Persian title`);
        assert.equal(PERSIAN_RE.test(notification.body), true, `fa/${scenario.action}: Persian body`);
      }

      if (scenario.action === 'reject') {
        assert.ok(notification.body.includes('Duplicate of an existing recipe.'));
      }
      if (scenario.action === 'request_changes') {
        assert.ok(notification.body.includes('Please list the salt quantity.'));
      }
      if (scenario.action === 'assign_reviewer') {
        assert.ok(notification.body.includes('Cookella Editor'));
      }

      // The stored row is retrievable through the repository, localized.
      const listed = listNotifications(db, { userId: ownerId, limit: 200 });
      const stored = listed.find((entry) => entry.id === notification.id);
      assert.ok(stored, 'notification is persisted');
      assert.equal(stored.title, notification.title);
      assert.equal(stored.body, notification.body);

      // A different user's inbox never shows this notification.
      const otherEmail = owner.locale === 'en' ? 'chef@cookella.example' : 'demo@cookella.example';
      const otherInbox = listNotifications(db, { userId: userId(db, otherEmail), limit: 200 });
      assert.equal(otherInbox.some((entry) => entry.id === notification.id), false);
    }

    const after = listNotifications(db, { userId: ownerId, limit: 200 });
    assert.equal(after.length, before + EDITORIAL_ACTIONS.length);
    // EN and FA copy for the same action differ.
    assert.equal(
      after.filter((entry) => entry.type === 'submission_status').length,
      4,
    );
    assert.equal(
      after.filter((entry) => entry.type === 'moderation_outcome').length,
      2,
    );
  }

  // English and Persian copies of the same action are distinct.
  const enAssign = listNotifications(db, { userId: userId(db, 'demo@cookella.example'), limit: 200 })
    .find((entry) => entry.data.action === 'assign_reviewer' && entry.data.from === 'submitted');
  const faAssign = listNotifications(db, { userId: userId(db, 'chef@cookella.example'), limit: 200 })
    .find((entry) => entry.data.action === 'assign_reviewer' && entry.data.from === 'submitted');
  assert.ok(enAssign && faAssign);
  assert.notEqual(enAssign.title, faAssign.title);
  assert.notEqual(enAssign.body, faAssign.body);
  assert.equal(PERSIAN_RE.test(enAssign.title), false);
  assert.equal(PERSIAN_RE.test(faAssign.title), true);

  // Marking read is owner-scoped.
  const read = markNotificationRead(db, enAssign.userId, enAssign.id, () => new Date(LATER));
  assert.equal(read.readAt, LATER);
  assert.equal(
    markNotificationRead(db, faAssign.userId, enAssign.id, () => new Date(LATER)),
    null,
  );
  assert.equal(db.prepare('SELECT read_at FROM notifications WHERE id = ?').get(enAssign.id).read_at, LATER);
});

test('reviewer assignment is recorded with actor and timestamp; reassignment is appended', (t) => {
  const { db } = seededDatabase(t);
  let clock = NOW;
  const service = new EditorialModerationService(db, { now: () => new Date(clock) });
  const repo = new EditorialRepository(db);
  const moderator = roleActor(db, 'moderator@cookella.example');
  const admin = roleActor(db, 'admin@cookella.example');
  const editorId = userId(db, 'editor@cookella.example');
  const adminId = admin.id;

  const submissionId = insertSubmission(db, { status: 'submitted', title: 'Assignment test' });
  const result = service.assignReviewer(moderator, submissionId, {
    reviewerId: editorId,
    note: 'Check the spice levels.',
  });

  assert.ok(result.assignment);
  assert.equal(result.assignment.submissionId, submissionId);
  assert.equal(result.assignment.reviewerId, editorId);
  assert.equal(result.assignment.assignedBy, moderator.id);
  assert.equal(result.assignment.assignedAt, NOW);
  assert.equal(result.assignment.note, 'Check the spice levels.');
  assert.equal(result.assignment.assignedAt, result.changedAt);

  const stored = repo.getLatestAssignment(submissionId);
  assert.deepEqual(stored, result.assignment);
  assert.equal(repo.listAssignments(submissionId).length, 1);
  assert.equal(submissionRow(db, submissionId).status, 'under_review');
  assert.equal(submissionRow(db, submissionId).assignedEditorId, editorId);

  const audit = listAuditLog(db, {
    action: 'moderation.assign_reviewer',
    entityId: String(submissionId),
  });
  assert.equal(audit.length, 1);
  assert.equal(audit[0].actorId, moderator.id);
  assert.equal(audit[0].afterState.assignmentId, result.assignment.id);
  assert.equal(audit[0].afterState.assignedAt, NOW);
  assert.equal(audit[0].afterState.reviewerId, editorId);
  assert.equal(audit[0].beforeState.assignmentId, null);

  // A second moderator reassigns while the submission is already under
  // review: the state is kept, a new row is appended with the new actor/time.
  clock = LATER;
  const reassigned = service.assignReviewer(admin, submissionId, {
    reviewerId: adminId,
    note: 'Escalated to lead editor.',
  });
  assert.equal(reassigned.from, 'under_review');
  assert.equal(reassigned.to, 'under_review');
  assert.equal(reassigned.changedAt, LATER);
  assert.equal(reassigned.assignment.reviewerId, adminId);
  assert.equal(reassigned.assignment.assignedBy, admin.id);
  assert.equal(reassigned.assignment.assignedAt, LATER);

  const history = repo.listAssignments(submissionId);
  assert.equal(history.length, 2);
  assert.equal(history[0].id, reassigned.assignment.id);
  assert.equal(history[0].reviewerId, adminId);
  assert.equal(history[1].id, result.assignment.id);
  assert.equal(submissionRow(db, submissionId).status, 'under_review');
  assert.equal(submissionRow(db, submissionId).assignedEditorId, adminId);
  assert.equal(submissionRow(db, submissionId).editorNotes, 'Escalated to lead editor.');

  const reassignAudit = listAuditLog(db, {
    action: 'moderation.assign_reviewer',
    entityId: String(submissionId),
  });
  assert.equal(reassignAudit.length, 2);
  assert.equal(reassignAudit[0].actorId, admin.id);
  assert.equal(reassignAudit[0].createdAt, LATER);
  assert.equal(reassignAudit[0].beforeState.assignmentId, result.assignment.id);
  assert.equal(reassignAudit[0].afterState.assignmentId, reassigned.assignment.id);

  // Only one workflow transition was needed; the reassignment did not add one.
  assert.equal(
    listAuditLog(db, { action: 'workflow.transition', entityId: String(submissionId) }).length,
    1,
  );
  // The submitter was notified for both the assignment and the reassignment.
  const inbox = listNotifications(db, { userId: userId(db, 'demo@cookella.example'), limit: 50 });
  assert.equal(inbox.filter((entry) => entry.data.action === 'assign_reviewer').length, 2);

  // Ineligible or unknown reviewers are rejected without changing anything.
  const blockedId = insertSubmission(db, { status: 'submitted', title: 'Blocked assignment' });
  const auditBefore = auditCountFor(db, blockedId);
  const notificationsBefore = notificationCountFor(db, userId(db, 'demo@cookella.example'));
  for (const badReviewer of [userId(db, 'demo@cookella.example'), 999999, 0, -1]) {
    assert.throws(
      () => service.assignReviewer(moderator, blockedId, { reviewerId: badReviewer }),
      (error) => error instanceof EditorialValidationError && error.field === 'reviewerId',
    );
  }
  assert.equal(submissionRow(db, blockedId).status, 'submitted');
  assert.equal(submissionRow(db, blockedId).assignedEditorId, null);
  assert.equal(repo.listAssignments(blockedId).length, 0);
  assert.equal(auditCountFor(db, blockedId), auditBefore);
  assert.equal(notificationCountFor(db, userId(db, 'demo@cookella.example')), notificationsBefore);
});

/* -------------------------------------------------------------------------- */
/* Service: authorization                                                     */
/* -------------------------------------------------------------------------- */

test('non-moderator callers receive an authorization error and cause no state change', (t) => {
  const { db } = seededDatabase(t);
  const service = new EditorialModerationService(db, { now: () => new Date(NOW) });
  const editorId = userId(db, 'editor@cookella.example');
  const moderator = roleActor(db, 'moderator@cookella.example');

  const forbiddenActors = [
    roleActor(db, 'demo@cookella.example'), // user
    roleActor(db, 'chef@cookella.example'), // creator
    roleActor(db, 'translator@cookella.example'), // translator (workflow.read only)
    { id: 999001, role: 'support' },
    { id: 999002, role: 'creator_manager' },
    { id: 999003, role: 'unknown_role' },
    { id: 0, role: 'moderator' },
    { id: -5, role: 'moderator' },
    null,
    undefined,
  ];

  // Sanity: only the editorial roles hold workflow.write; malformed actors
  // (bad ids, null) are refused before the role matrix is even consulted.
  for (const actor of forbiddenActors) {
    if (actor === null || actor === undefined || actor.id <= 0) continue;
    assert.equal(
      hasAdminPermission(actor.role, 'workflow.write'),
      false,
      `actor ${JSON.stringify(actor)} must lack workflow.write`,
    );
  }

  const before = { audit: listAuditLog(db, { limit: 500 }).length };
  const demoId = userId(db, 'demo@cookella.example');
  const notificationsBefore = notificationCountFor(db, demoId);

  for (const [index, scenario] of ACTION_SCENARIOS.entries()) {
    const recipeId = insertRecipe(db, { slug: `zz-mod-forbidden-${index}`, status: scenario.from });
    const submissionId = insertSubmission(db, { status: scenario.from, recipeId });
    const submissionAuditBefore = auditCountFor(db, submissionId);

    for (const candidate of forbiddenActors) {
      assert.throws(
        () => scenario.run(service, candidate, submissionId, editorId),
        (error) =>
          error instanceof AdminAuthorizationError && error.code === 'FORBIDDEN',
        `${scenario.action}: forbidden actor ${JSON.stringify(candidate)}`,
      );
    }

    const after = submissionRow(db, submissionId);
    assert.equal(after.status, scenario.from, `${scenario.action}: status untouched`);
    assert.equal(after.editorNotes, null, `${scenario.action}: notes untouched`);
    assert.equal(after.assignedEditorId, null, `${scenario.action}: assignment untouched`);
    assert.equal(after.reviewedAt, null);
    assert.equal(after.publishedAt, null);
    assert.equal(recipeRow(db, recipeId).status, scenario.from, `${scenario.action}: recipe untouched`);
    assert.equal(auditCountFor(db, submissionId), submissionAuditBefore, `${scenario.action}: no audit written`);
    assert.equal(new EditorialRepository(db).listAssignments(submissionId).length, 0);
  }

  assert.equal(listAuditLog(db, { limit: 500 }).length, before.audit);
  assert.equal(notificationCountFor(db, demoId), notificationsBefore);

  // The same submissions are still operable by an authorized moderator.
  const stillSubmitted = insertSubmission(db, { status: 'submitted', title: 'Still movable' });
  const moved = service.assignReviewer(moderator, stillSubmitted, { reviewerId: editorId });
  assert.equal(moved.to, 'under_review');
});

/* -------------------------------------------------------------------------- */
/* API handler                                                                */
/* -------------------------------------------------------------------------- */

function makeCaller(deps) {
  return function call(overrides) {
    const response = handleModerationRequest(
      { method: 'GET', path: '/moderation/submissions', userId: null, ...overrides },
      deps,
    );
    let json = null;
    try {
      json = JSON.parse(response.body);
    } catch {
      json = null;
    }
    return { ...response, json };
  };
}

test('moderation API exposes the full editorial lifecycle to an authorized moderator', (t) => {
  const { db } = seededDatabase(t);
  const call = makeCaller({ db, now: () => new Date(NOW) });
  const moderatorId = String(userId(db, 'moderator@cookella.example'));
  const editorId = userId(db, 'editor@cookella.example');
  const demoId = String(userId(db, 'demo@cookella.example'));

  const recipeId = insertRecipe(db, { slug: 'zz-api-lifecycle', status: 'submitted' });
  const submissionId = insertSubmission(db, { status: 'submitted', recipeId, title: 'API lifecycle' });

  // Listing and detail are authorized and expose assignments.
  const listed = call({ userId: moderatorId, path: '/moderation/submissions?status=submitted' });
  assert.equal(listed.status, 200);
  const listedEntry = listed.json.submissions.find((entry) => entry.id === submissionId);
  assert.ok(listedEntry);
  assert.equal(listedEntry.latestAssignment, null);

  const detailBefore = call({ userId: moderatorId, path: `/moderation/submissions/${submissionId}` });
  assert.equal(detailBefore.status, 200);
  assert.equal(detailBefore.json.submission.status, 'submitted');
  assert.deepEqual(detailBefore.json.assignments, []);

  // assign-reviewer
  const assigned = call({
    userId: moderatorId,
    method: 'POST',
    path: `/moderation/submissions/${submissionId}/assign-reviewer`,
    body: JSON.stringify({ reviewerId: editorId, note: 'Please review.' }),
  });
  assert.equal(assigned.status, 200);
  assert.equal(assigned.json.action, 'assign_reviewer');
  assert.equal(assigned.json.from, 'submitted');
  assert.equal(assigned.json.to, 'under_review');
  assert.equal(assigned.json.assignment.reviewerId, editorId);
  assert.equal(assigned.json.assignment.assignedBy, Number(moderatorId));
  assert.equal(assigned.json.assignment.assignedAt, NOW);
  assert.equal(assigned.json.notification.userId, Number(demoId));
  assert.equal(assigned.json.notification.type, 'submission_status');
  assert.equal(submissionRow(db, submissionId).status, 'under_review');
  assert.equal(submissionRow(db, submissionId).assignedEditorId, editorId);

  // request-changes
  const changes = call({
    userId: moderatorId,
    method: 'POST',
    path: `/moderation/submissions/${submissionId}/request-changes`,
    body: { reason: 'Add the oven temperature.' },
  });
  assert.equal(changes.status, 200);
  assert.equal(changes.json.from, 'under_review');
  assert.equal(changes.json.to, 'changes_requested');
  assert.equal(changes.json.editorNote, 'Add the oven temperature.');
  assert.equal(submissionRow(db, submissionId).status, 'changes_requested');

  // A contributor resubmits (not a moderator action), then the moderator
  // approves, publishes and archives through the API.
  setStatusDirect(db, { submissionId, recipeId, status: 'under_review' });

  const approved = call({
    userId: moderatorId,
    method: 'POST',
    path: `/moderation/submissions/${submissionId}/approve`,
    body: JSON.stringify({ note: 'Ready to publish.' }),
  });
  assert.equal(approved.status, 200);
  assert.equal(approved.json.to, 'approved');
  assert.equal(submissionRow(db, submissionId).status, 'approved');

  const published = call({
    userId: moderatorId,
    method: 'POST',
    path: `/en/moderation/submissions/${submissionId}/publish`,
    body: {},
  });
  assert.equal(published.status, 200);
  assert.equal(published.json.to, 'published');
  assert.equal(submissionRow(db, submissionId).status, 'published');
  assert.equal(recipeRow(db, recipeId).status, 'published');
  assert.equal(recipeRow(db, recipeId).publishedAt, NOW);

  const archived = call({
    userId: moderatorId,
    method: 'POST',
    path: `/moderation/submissions/${submissionId}/archive`,
    body: { note: 'Retired.' },
  });
  assert.equal(archived.status, 200);
  assert.equal(archived.json.to, 'archived');
  assert.equal(submissionRow(db, submissionId).status, 'archived');
  assert.equal(recipeRow(db, recipeId).status, 'archived');

  // Reject with reason on a separate submission reaches the rejected state.
  const rejectId = insertSubmission(db, { status: 'under_review', title: 'Reject me' });
  const rejected = call({
    userId: moderatorId,
    method: 'POST',
    path: `/moderation/submissions/${rejectId}/reject`,
    body: { reason: 'Out of scope for Cookella.' },
  });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.json.to, 'rejected');
  assert.equal(rejected.json.editorNote, 'Out of scope for Cookella.');
  assert.equal(submissionRow(db, rejectId).status, 'rejected');

  // Detail now includes the assignment history.
  const detailAfter = call({ userId: moderatorId, path: `/moderation/submissions/${submissionId}` });
  assert.equal(detailAfter.status, 200);
  assert.equal(detailAfter.json.assignments.length, 1);
  assert.equal(detailAfter.json.latestAssignment.reviewerId, editorId);

  // The submitter reads their own localized inbox and marks a notification.
  const inbox = call({ userId: demoId, path: '/moderation/notifications' });
  assert.equal(inbox.status, 200);
  assert.equal(inbox.json.notifications.length, 6);
  assert.ok(inbox.json.notifications.every((entry) => entry.userId === Number(demoId)));
  const rejectNotification = inbox.json.notifications.find(
    (entry) => entry.data.action === 'reject',
  );
  assert.ok(rejectNotification);
  assert.equal(rejectNotification.type, 'moderation_outcome');
  assert.ok(rejectNotification.body.includes('Out of scope for Cookella.'));
  assert.equal(rejectNotification.readAt, null);

  const read = call({
    userId: demoId,
    method: 'POST',
    path: `/moderation/notifications/${rejectNotification.id}/read`,
  });
  assert.equal(read.status, 200);
  assert.equal(read.json.notification.readAt, NOW);

  // Another user cannot read or mark the submitter's notifications.
  const otherId = String(userId(db, 'chef@cookella.example'));
  const otherInbox = call({ userId: otherId, path: '/moderation/notifications' });
  assert.equal(otherInbox.status, 200);
  assert.equal(otherInbox.json.notifications.length, 0);
  const foreignRead = call({
    userId: otherId,
    method: 'POST',
    path: `/moderation/notifications/${rejectNotification.id}/read`,
  });
  assert.equal(foreignRead.status, 404);
  assert.equal(foreignRead.json.error.code, 'NOT_FOUND');

  // Every action left an API-visible audit trail.
  for (const action of EDITORIAL_ACTIONS) {
    assert.ok(
      listAuditLog(db, { action: `moderation.${action}`, entityType: 'submission' }).length >= 1,
      `audit entry for ${action}`,
    );
  }
});

test('moderation API returns a typed conflict error for illegal transitions and changes nothing', (t) => {
  const { db } = seededDatabase(t);
  const call = makeCaller({ db, now: () => new Date(NOW) });
  const moderatorId = String(userId(db, 'moderator@cookella.example'));
  const editorId = userId(db, 'editor@cookella.example');
  const demoId = userId(db, 'demo@cookella.example');

  const illegalCases = [
    { endpoint: 'publish', from: 'draft', body: {} },
    { endpoint: 'publish', from: 'submitted', body: {} },
    { endpoint: 'publish', from: 'rejected', body: {} },
    { endpoint: 'approve', from: 'submitted', body: {} },
    { endpoint: 'approve', from: 'changes_requested', body: {} },
    { endpoint: 'approve', from: 'approved', body: {} },
    { endpoint: 'request-changes', from: 'submitted', body: { reason: 'Too early' } },
    { endpoint: 'request-changes', from: 'approved', body: { reason: 'Too late' } },
    { endpoint: 'reject', from: 'draft', body: { reason: 'No' } },
    { endpoint: 'reject', from: 'changes_requested', body: { reason: 'No' } },
    { endpoint: 'reject', from: 'archived', body: { reason: 'No' } },
    { endpoint: 'assign-reviewer', from: 'draft', body: { reviewerId: editorId } },
    { endpoint: 'assign-reviewer', from: 'approved', body: { reviewerId: editorId } },
    { endpoint: 'archive', from: 'archived', body: {} },
  ];

  for (const [index, scenario] of illegalCases.entries()) {
    const recipeId = insertRecipe(db, { slug: `zz-api-conflict-${index}`, status: scenario.from });
    const submissionId = insertSubmission(db, {
      status: scenario.from,
      recipeId,
      title: `Conflict ${index}`,
    });
    const auditBefore = auditCountFor(db, submissionId);
    const notificationsBefore = notificationCountFor(db, demoId);

    const response = call({
      userId: moderatorId,
      method: 'POST',
      path: `/moderation/submissions/${submissionId}/${scenario.endpoint}`,
      body: scenario.body,
    });

    assert.equal(response.status, 409, `${scenario.endpoint} from ${scenario.from}: HTTP 409`);
    assert.equal(response.json.error.code, 'ILLEGAL_TRANSITION');
    assert.equal(response.json.error.details.workflowCode, 'INVALID_TRANSITION');
    assert.equal(response.json.error.details.from, scenario.from);
    assert.ok(typeof response.json.error.message === 'string' && response.json.error.message.length > 0);

    // No state change anywhere.
    assert.equal(submissionRow(db, submissionId).status, scenario.from);
    assert.equal(submissionRow(db, submissionId).assignedEditorId, null);
    assert.equal(submissionRow(db, submissionId).editorNotes, null);
    assert.equal(recipeRow(db, recipeId).status, scenario.from);
    assert.equal(auditCountFor(db, submissionId), auditBefore);
    assert.equal(notificationCountFor(db, demoId), notificationsBefore);
    assert.equal(new EditorialRepository(db).listAssignments(submissionId).length, 0);
  }

  // The service exposes the same condition as a typed conflict error.
  const service = new EditorialModerationService(db, { now: () => new Date(NOW) });
  const draftId = insertSubmission(db, { status: 'draft', title: 'Service conflict' });
  assert.throws(
    () => service.publish(roleActor(db, 'moderator@cookella.example'), draftId),
    (error) =>
      error instanceof EditorialConflictError &&
      error.code === 'ILLEGAL_TRANSITION' &&
      error.status === 409 &&
      error.workflowCode === 'INVALID_TRANSITION' &&
      error.from === 'draft' &&
      error.to === 'published',
  );
  assert.equal(submissionRow(db, draftId).status, 'draft');

  // A state disabled by an admin produces the same typed 409 conflict.
  const workflow = new WorkflowRepository(db);
  workflow.updateState(roleActor(db, 'editor@cookella.example'), 'rejected', { isEnabled: false });
  const disabledId = insertSubmission(db, { status: 'under_review', title: 'Disabled target' });
  const disabled = call({
    userId: moderatorId,
    method: 'POST',
    path: `/moderation/submissions/${disabledId}/reject`,
    body: { reason: 'Should be blocked' },
  });
  assert.equal(disabled.status, 409);
  assert.equal(disabled.json.error.code, 'ILLEGAL_TRANSITION');
  assert.equal(disabled.json.error.details.workflowCode, 'STATE_DISABLED');
  assert.equal(disabled.json.error.details.from, 'under_review');
  assert.equal(disabled.json.error.details.to, 'rejected');
  assert.equal(submissionRow(db, disabledId).status, 'under_review');
  assert.equal(notificationCountFor(db, demoId), 0);

  // Unknown or malformed submission identifiers are 404, not conflicts.
  const missing = call({
    userId: moderatorId,
    method: 'POST',
    path: '/moderation/submissions/999999/approve',
    body: {},
  });
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error.code, 'NOT_FOUND');
  const malformed = call({
    userId: moderatorId,
    method: 'POST',
    path: '/moderation/submissions/not-a-number/approve',
    body: {},
  });
  assert.equal(malformed.status, 404);
  assert.equal(malformed.json.error.code, 'NOT_FOUND');
});

test('moderation API rejects anonymous and non-moderator callers and leaves state untouched', (t) => {
  const { db } = seededDatabase(t);
  const call = makeCaller({ db, now: () => new Date(NOW) });
  const moderatorId = String(userId(db, 'moderator@cookella.example'));
  const editorId = userId(db, 'editor@cookella.example');
  const demoId = userId(db, 'demo@cookella.example');
  const demoUserId = String(demoId);
  const chefId = String(userId(db, 'chef@cookella.example'));
  const translatorId = String(userId(db, 'translator@cookella.example'));

  const submissionId = insertSubmission(db, { status: 'under_review', title: 'Protected' });
  const allAuditBefore = listAuditLog(db, { limit: 500 }).length;
  const notificationsBefore = notificationCountFor(db, demoId);

  // Anonymous or unresolvable sessions receive 401.
  for (const userId of [null, undefined, '', '   ', 'abc', '999999', '-1']) {
    const response = call({
      userId,
      method: 'POST',
      path: `/moderation/submissions/${submissionId}/approve`,
      body: {},
    });
    assert.equal(response.status, 401, `anonymous ${JSON.stringify(userId)}: 401`);
    assert.equal(response.json.error.code, 'UNAUTHORIZED');
  }

  // Authenticated non-moderators receive 403 for every action, even with an
  // otherwise invalid payload (authorization is checked first).
  const nonModerators = [demoUserId, chefId, translatorId];
  for (const userId of nonModerators) {
    for (const scenario of ACTION_SCENARIOS) {
      const response = call({
        userId,
        method: 'POST',
        path: `/moderation/submissions/${submissionId}/${scenario.endpoint}`,
        body: scenario.body(editorId),
      });
      assert.equal(response.status, 403, `${userId} ${scenario.action}: 403`);
      assert.equal(response.json.error.code, 'FORBIDDEN');
    }
    const invalidPayload = call({
      userId,
      method: 'POST',
      path: `/moderation/submissions/${submissionId}/reject`,
      body: {},
    });
    assert.equal(invalidPayload.status, 403);
    assert.equal(invalidPayload.json.error.code, 'FORBIDDEN');

    const list = call({ userId, path: '/moderation/submissions' });
    assert.equal(list.status, 403);
    assert.equal(list.json.error.code, 'FORBIDDEN');

    const detail = call({ userId, path: `/moderation/submissions/${submissionId}` });
    assert.equal(detail.status, 403);
    assert.equal(detail.json.error.code, 'FORBIDDEN');
  }

  // No state change, no audit entry, no notification, no assignment.
  assert.equal(submissionRow(db, submissionId).status, 'under_review');
  assert.equal(submissionRow(db, submissionId).editorNotes, null);
  assert.equal(submissionRow(db, submissionId).assignedEditorId, null);
  assert.equal(listAuditLog(db, { limit: 500 }).length, allAuditBefore);
  assert.equal(notificationCountFor(db, demoId), notificationsBefore);
  assert.equal(new EditorialRepository(db).listAssignments(submissionId).length, 0);

  // Localized API errors: /fa paths return Persian messages.
  const faAnonymous = call({
    userId: null,
    path: `/fa/moderation/submissions/${submissionId}/approve`,
    method: 'POST',
    body: {},
  });
  assert.equal(faAnonymous.status, 401);
  assert.equal(PERSIAN_RE.test(faAnonymous.json.error.message), true);
  const faForbidden = call({
    userId: demoUserId,
    path: `/fa/moderation/submissions/${submissionId}/approve`,
    method: 'POST',
    body: {},
  });
  assert.equal(faForbidden.status, 403);
  assert.equal(PERSIAN_RE.test(faForbidden.json.error.message), true);

  // The moderator can still perform the action afterwards.
  const ok = call({
    userId: moderatorId,
    path: `/moderation/submissions/${submissionId}/approve`,
    method: 'POST',
    body: {},
  });
  assert.equal(ok.status, 200);
  assert.equal(submissionRow(db, submissionId).status, 'approved');
});

test('moderation API validates payloads and rejects unknown routes or methods', (t) => {
  const { db } = seededDatabase(t);
  const call = makeCaller({ db, now: () => new Date(NOW) });
  const moderatorId = String(userId(db, 'moderator@cookella.example'));
  const editorId = userId(db, 'editor@cookella.example');
  const demoId = userId(db, 'demo@cookella.example');

  const submissionId = insertSubmission(db, { status: 'under_review', title: 'Validation' });
  const submittedId = insertSubmission(db, { status: 'submitted', title: 'Assignment validation' });
  const auditBefore = auditCountFor(db, submissionId);
  const notificationsBefore = notificationCountFor(db, demoId);

  const missingReason = call({
    userId: moderatorId,
    method: 'POST',
    path: `/moderation/submissions/${submissionId}/reject`,
    body: { reason: '   ' },
  });
  assert.equal(missingReason.status, 422);
  assert.equal(missingReason.json.error.code, 'VALIDATION_ERROR');
  assert.equal(missingReason.json.error.details.field, 'reason');

  const noReason = call({
    userId: moderatorId,
    method: 'POST',
    path: `/moderation/submissions/${submissionId}/request-changes`,
    body: {},
  });
  assert.equal(noReason.status, 422);
  assert.equal(noReason.json.error.details.field, 'reason');

  const missingReviewer = call({
    userId: moderatorId,
    method: 'POST',
    path: `/moderation/submissions/${submittedId}/assign-reviewer`,
    body: {},
  });
  assert.equal(missingReviewer.status, 422);
  assert.equal(missingReviewer.json.error.details.field, 'reviewerId');

  const badReviewer = call({
    userId: moderatorId,
    method: 'POST',
    path: `/moderation/submissions/${submittedId}/assign-reviewer`,
    body: { reviewerId: demoId },
  });
  assert.equal(badReviewer.status, 422);
  assert.equal(badReviewer.json.error.details.field, 'reviewerId');

  const badJson = call({
    userId: moderatorId,
    method: 'POST',
    path: `/moderation/submissions/${submissionId}/approve`,
    body: '{not json',
  });
  assert.equal(badJson.status, 422);
  assert.equal(badJson.json.error.code, 'VALIDATION_ERROR');

  const arrayBody = call({
    userId: moderatorId,
    method: 'POST',
    path: `/moderation/submissions/${submissionId}/approve`,
    body: '[]',
  });
  assert.equal(arrayBody.status, 422);

  assert.equal(submissionRow(db, submissionId).status, 'under_review');
  assert.equal(submissionRow(db, submittedId).status, 'submitted');
  assert.equal(auditCountFor(db, submissionId), auditBefore);
  assert.equal(notificationCountFor(db, demoId), notificationsBefore);

  const wrongMethod = call({
    userId: moderatorId,
    method: 'GET',
    path: `/moderation/submissions/${submissionId}/approve`,
  });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.json.error.code, 'METHOD_NOT_ALLOWED');

  const unknownAction = call({
    userId: moderatorId,
    method: 'POST',
    path: `/moderation/submissions/${submissionId}/explode`,
    body: {},
  });
  assert.equal(unknownAction.status, 404);
  assert.equal(unknownAction.json.error.code, 'NOT_FOUND');

  const unknownRoute = call({ userId: moderatorId, path: '/moderation/unknown' });
  assert.equal(unknownRoute.status, 404);

  // A valid assign-reviewer call with a string id still works after all the
  // rejected attempts.
  const ok = call({
    userId: moderatorId,
    method: 'POST',
    path: `/moderation/submissions/${submittedId}/assign-reviewer`,
    body: JSON.stringify({ reviewerId: String(editorId) }),
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.assignment.reviewerId, editorId);
  assert.equal(submissionRow(db, submittedId).status, 'under_review');
});
