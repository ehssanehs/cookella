/**
 * Tests for the admin-managed publication workflow
 * (src/server/domain/workflow/publication-workflow.ts and
 * src/server/repositories/workflow.repository.ts).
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
  SUBMISSION_WORKFLOW_STATES,
  SUBMISSION_WORKFLOW_TRANSITIONS,
  isCanonicalWorkflowTransition,
  isSubmissionWorkflowState,
} from '../src/server/domain/workflow/publication-workflow.ts';
import {
  WorkflowError,
  WorkflowRepository,
  isWorkflowError,
} from '../src/server/repositories/workflow.repository.ts';
import { listAuditLog } from '../src/server/repositories/audit.repository.ts';

function seededDatabase(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cookella-workflow-'));
  const dbPath = path.join(root, 'cookella.db');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  runSeed({ dbPath });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  t.after(() => db.close());
  return { db, dbPath };
}

function userId(db, email) {
  return Number(db.prepare('SELECT id FROM users WHERE email = ?').get(email).id);
}

function actor(db, email, role) {
  return { id: userId(db, email), role };
}

function insertSubmission(db, { status = 'draft', recipeId = null, title = 'Test submission' } = {}) {
  const demoId = userId(db, 'demo@cookella.example');
  const result = db
    .prepare(
      `INSERT INTO submissions (user_id, recipe_id, title, status)
       VALUES (?, ?, ?, ?)`,
    )
    .run(demoId, recipeId, title, status);
  return Number(result.lastInsertRowid);
}

function insertDraftRecipe(db, slug = 'zz-workflow-recipe') {
  const result = db
    .prepare(
      `INSERT INTO recipes (slug, name_en, name_fa, status)
       VALUES (?, 'Workflow Recipe', 'دستور گردش‌کار', 'draft')`,
    )
    .run(slug);
  return Number(result.lastInsertRowid);
}

function submissionRow(db, id) {
  const row = db
    .prepare('SELECT status, editor_notes, submitted_at, reviewed_at, published_at FROM submissions WHERE id = ?')
    .get(id);
  return {
    status: String(row.status),
    editorNotes: row.editor_notes === null ? null : String(row.editor_notes),
    submittedAt: row.submitted_at === null ? null : String(row.submitted_at),
    reviewedAt: row.reviewed_at === null ? null : String(row.reviewed_at),
    publishedAt: row.published_at === null ? null : String(row.published_at),
  };
}

function recipeRow(db, id) {
  const row = db.prepare('SELECT status, published_at FROM recipes WHERE id = ?').get(id);
  return {
    status: String(row.status),
    publishedAt: row.published_at === null ? null : String(row.published_at),
  };
}

/**
 * Extracts the state list from the `submissions.status` CHECK constraint in
 * the live schema, so the test compares against the real submission workflow
 * table rather than a duplicate constant.
 */
function submissionCheckStates(db) {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'submissions'")
    .get();
  const match = /CHECK\s*\(\s*status\s+IN\s*\(([^)]*)\)/.exec(String(row.sql));
  assert.ok(match, 'submissions table must declare a status CHECK constraint');
  return [...match[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
}

test('admin workflow states mirror the submissions status CHECK constraint exactly', (t) => {
  const { db } = seededDatabase(t);
  const repo = new WorkflowRepository(db);

  const tableStates = submissionCheckStates(db);
  assert.deepEqual(tableStates, [...SUBMISSION_WORKFLOW_STATES]);
  assert.deepEqual(repo.listStates().map((entry) => entry.state), tableStates);
  assert.equal(repo.listStates().length, tableStates.length);

  // Every canonical state is accepted by the submissions table, and a
  // non-workflow state is rejected by its CHECK constraint.
  db.exec('BEGIN');
  try {
    for (const state of tableStates) {
      db.prepare(
        'INSERT INTO submissions (user_id, title, status) VALUES (?, ?, ?)',
      ).run(userId(db, 'demo@cookella.example'), `Probe ${state}`, state);
    }
    db.exec('ROLLBACK');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  assert.throws(() =>
    db
      .prepare('INSERT INTO submissions (user_id, title, status) VALUES (?, ?, ?)')
      .run(userId(db, 'demo@cookella.example'), 'Bad status', 'not_a_workflow_state'),
  );

  // Bilingual labels, ordering and default transitions are materialized.
  const states = repo.listStates();
  assert.deepEqual(
    states.map((entry) => entry.position),
    [1, 2, 3, 4, 5, 6, 7, 8],
  );
  for (const entry of states) {
    assert.ok(entry.labelEn.length > 0, `${entry.state} needs an English label`);
    assert.ok(entry.labelFa.length > 0, `${entry.state} needs a Persian label`);
    assert.deepEqual(
      [...entry.allowedNext],
      [...SUBMISSION_WORKFLOW_TRANSITIONS[entry.state]],
    );
    assert.equal(entry.isEnabled, true);
    assert.equal(entry.isTerminal, entry.allowedNext.length === 0);
  }
  assert.equal(repo.getState('archived').isTerminal, true);
  assert.equal(repo.getState('draft').isTerminal, false);
  assert.equal(repo.getState('published').isTerminal, false);
  assert.equal(repo.getState('bogus'), undefined);
  assert.equal(isCanonicalWorkflowTransition('draft', 'published'), false);
  assert.equal(isCanonicalWorkflowTransition('approved', 'published'), true);
  assert.equal(isSubmissionWorkflowState('under_review'), true);
  assert.equal(isSubmissionWorkflowState('pending'), false);
});

test('admins can relabel, reorder and rewire workflow states; every edit is persisted and audited', (t) => {
  const { db } = seededDatabase(t);
  const repo = new WorkflowRepository(db);
  const editor = actor(db, 'editor@cookella.example', 'editor');

  const updated = repo.updateState(editor, 'under_review', {
    labelEn: 'Editorial review',
    labelFa: 'بررسی تحریریه',
    descriptionEn: 'Assigned editor is checking the recipe.',
    descriptionFa: 'ویرایشگر در حال بررسی دستورپخت است.',
    position: 20,
    allowedNext: ['approved', 'rejected'],
  });
  assert.equal(updated.labelEn, 'Editorial review');
  assert.equal(updated.labelFa, 'بررسی تحریریه');
  assert.equal(updated.position, 20);
  assert.deepEqual([...updated.allowedNext], ['approved', 'rejected']);
  assert.equal(updated.updatedBy, editor.id);

  const reread = new WorkflowRepository(db).getState('under_review');
  assert.equal(reread.labelEn, 'Editorial review');
  assert.deepEqual([...reread.allowedNext], ['approved', 'rejected']);

  const audit = listAuditLog(db, {
    action: 'workflow.state.update',
    entityId: 'under_review',
  });
  assert.equal(audit.length, 1);
  assert.equal(audit[0].actorId, editor.id);
  assert.equal(audit[0].beforeState.labelEn, 'Under review');
  assert.equal(audit[0].afterState.labelEn, 'Editorial review');

  // Reorder all eight states.
  const reversed = [...SUBMISSION_WORKFLOW_STATES].reverse();
  const reordered = repo.reorderStates(editor, reversed);
  assert.deepEqual(reordered.map((entry) => entry.state), reversed);
  assert.deepEqual(
    reordered.map((entry) => entry.position),
    [1, 2, 3, 4, 5, 6, 7, 8],
  );
  assert.equal(
    listAuditLog(db, { action: 'workflow.reorder' }).length,
    1,
  );

  // A fresh repository never overwrites stored edits.
  const after = new WorkflowRepository(db);
  assert.equal(after.getState('under_review').labelEn, 'Editorial review');
  assert.deepEqual(after.listStates().map((entry) => entry.state), reversed);

  // Invalid edits are rejected with typed errors and leave state unchanged.
  assert.throws(
    () => repo.updateState(editor, 'pending', { labelEn: 'Pending' }),
    (error) => error instanceof WorkflowError && error.code === 'INVALID_STATE',
  );
  assert.throws(
    () => repo.updateState(editor, 'draft', { allowedNext: ['submitted', 'bogus'] }),
    (error) => error instanceof WorkflowError && error.code === 'INVALID_TRANSITION_TARGET',
  );
  assert.throws(
    () => repo.updateState(editor, 'draft', { allowedNext: ['draft'] }),
    (error) => error instanceof WorkflowError && error.code === 'INVALID_TRANSITION_TARGET',
  );
  assert.throws(
    () => repo.updateState(editor, 'draft', { labelEn: '  ' }),
    (error) => error instanceof WorkflowError && error.code === 'INVALID_LABEL',
  );
  assert.throws(
    () => repo.reorderStates(editor, ['draft', 'submitted']),
    (error) => error instanceof WorkflowError && error.code === 'INVALID_REORDER',
  );
  assert.equal(repo.getState('under_review').labelEn, 'Editorial review');
  assert.deepEqual([...repo.getState('draft').allowedNext], ['submitted', 'archived']);
});

test('applying transitions enforces the admin graph and updates submission and linked recipe', (t) => {
  const { db } = seededDatabase(t);
  const repo = new WorkflowRepository(db);
  const editor = actor(db, 'editor@cookella.example', 'editor');

  const recipeId = insertDraftRecipe(db);
  const submissionId = insertSubmission(db, { recipeId });

  // draft -> published is not allowed.
  assert.throws(
    () => repo.applyTransition(editor, submissionId, 'published'),
    (error) => isWorkflowError(error) && error.code === 'INVALID_TRANSITION',
  );
  assert.equal(submissionRow(db, submissionId).status, 'draft');
  assert.equal(recipeRow(db, recipeId).status, 'draft');

  // Full happy path through publication.
  let result = repo.applyTransition(editor, submissionId, 'submitted', {
    note: 'Thanks for submitting.',
  });
  assert.equal(result.from, 'draft');
  assert.equal(result.to, 'submitted');
  assert.equal(result.recipeId, recipeId);
  assert.equal(result.editorNote, 'Thanks for submitting.');
  let sub = submissionRow(db, submissionId);
  assert.equal(sub.status, 'submitted');
  assert.equal(sub.editorNotes, 'Thanks for submitting.');
  assert.ok(sub.submittedAt);
  assert.equal(recipeRow(db, recipeId).status, 'submitted');

  result = repo.applyTransition(editor, submissionId, 'under_review');
  assert.equal(submissionRow(db, submissionId).status, 'under_review');
  assert.ok(submissionRow(db, submissionId).reviewedAt);
  assert.equal(recipeRow(db, recipeId).status, 'under_review');

  result = repo.applyTransition(editor, submissionId, 'changes_requested', {
    note: 'Please list the salt quantity.',
  });
  assert.equal(submissionRow(db, submissionId).editorNotes, 'Please list the salt quantity.');
  assert.equal(recipeRow(db, recipeId).status, 'changes_requested');

  repo.applyTransition(editor, submissionId, 'submitted');
  repo.applyTransition(editor, submissionId, 'under_review');
  repo.applyTransition(editor, submissionId, 'approved');
  result = repo.applyTransition(editor, submissionId, 'published');
  assert.equal(result.to, 'published');
  sub = submissionRow(db, submissionId);
  assert.equal(sub.status, 'published');
  assert.ok(sub.publishedAt);
  const recipe = recipeRow(db, recipeId);
  assert.equal(recipe.status, 'published');
  assert.equal(recipe.publishedAt, sub.publishedAt);

  // published -> archived is allowed, archived is terminal.
  repo.applyTransition(editor, submissionId, 'archived');
  assert.equal(submissionRow(db, submissionId).status, 'archived');
  assert.equal(recipeRow(db, recipeId).status, 'archived');
  assert.throws(
    () => repo.applyTransition(editor, submissionId, 'draft'),
    (error) => error instanceof WorkflowError && error.code === 'INVALID_TRANSITION',
  );

  // Rejection path.
  const rejectedId = insertSubmission(db, { title: 'Reject me' });
  repo.applyTransition(editor, rejectedId, 'submitted');
  repo.applyTransition(editor, rejectedId, 'under_review');
  repo.applyTransition(editor, rejectedId, 'rejected', { note: 'Out of scope' });
  assert.equal(submissionRow(db, rejectedId).status, 'rejected');
  repo.applyTransition(editor, rejectedId, 'archived');
  assert.equal(submissionRow(db, rejectedId).status, 'archived');

  // Audit trail records every transition.
  const transitions = listAuditLog(db, { action: 'workflow.transition' });
  assert.ok(transitions.length >= 11);
  assert.ok(transitions.every((entry) => entry.actorId === editor.id));
  assert.equal(transitions[0].entityType, 'submission');

  // Unknown submission.
  assert.throws(
    () => repo.applyTransition(editor, 999999, 'submitted'),
    (error) => error instanceof WorkflowError && error.code === 'SUBMISSION_NOT_FOUND',
  );
});

test('admin edits to enabled flags and transition edges take effect on the next transition', (t) => {
  const { db } = seededDatabase(t);
  const repo = new WorkflowRepository(db);
  const editor = actor(db, 'editor@cookella.example', 'editor');

  // Rewire draft to allow direct approval only.
  repo.updateState(editor, 'draft', { allowedNext: ['approved'] });
  const direct = insertSubmission(db, { title: 'Direct approval' });
  assert.throws(
    () => repo.applyTransition(editor, direct, 'submitted'),
    (error) => error instanceof WorkflowError && error.code === 'INVALID_TRANSITION',
  );
  repo.applyTransition(editor, direct, 'approved');
  assert.equal(submissionRow(db, direct).status, 'approved');

  // Disable a target state: the transition is refused and nothing changes.
  repo.updateState(editor, 'rejected', { isEnabled: false });
  const blocked = insertSubmission(db, { status: 'under_review', title: 'Blocked rejection' });
  assert.throws(
    () => repo.applyTransition(editor, blocked, 'rejected'),
    (error) => error instanceof WorkflowError && error.code === 'STATE_DISABLED',
  );
  assert.equal(submissionRow(db, blocked).status, 'under_review');

  // Disable a source state.
  repo.updateState(editor, 'under_review', { isEnabled: false });
  assert.throws(
    () => repo.applyTransition(editor, blocked, 'approved'),
    (error) => error instanceof WorkflowError && error.code === 'STATE_DISABLED',
  );
  assert.equal(submissionRow(db, blocked).status, 'under_review');
});

test('unauthorized roles cannot edit the workflow or transition submissions', (t) => {
  const { db } = seededDatabase(t);
  const repo = new WorkflowRepository(db);
  const submissionId = insertSubmission(db, { title: 'Protected submission' });
  const beforeStates = repo.listStates();
  const auditBefore = listAuditLog(db, { entityType: 'submission' }).length;

  const forbidden = [
    actor(db, 'translator@cookella.example', 'translator'),
    { id: 999, role: 'support' },
    { id: 999, role: 'creator_manager' },
    { id: 999, role: 'creator' },
    { id: 999, role: 'user' },
    { id: 999, role: 'unknown' },
    null,
  ];

  for (const candidate of forbidden) {
    assert.throws(
      () => repo.updateState(candidate, 'draft', { labelEn: 'Hacked' }),
      (error) => error instanceof AdminAuthorizationError && error.code === 'FORBIDDEN',
    );
    assert.throws(
      () => repo.reorderStates(candidate, [...SUBMISSION_WORKFLOW_STATES].reverse()),
      (error) => error instanceof AdminAuthorizationError,
    );
    assert.throws(
      () => repo.applyTransition(candidate, submissionId, 'submitted'),
      (error) => error instanceof AdminAuthorizationError,
    );
  }

  assert.deepEqual(
    repo.listStates().map((entry) => [entry.state, entry.labelEn, entry.position]),
    beforeStates.map((entry) => [entry.state, entry.labelEn, entry.position]),
  );
  assert.equal(submissionRow(db, submissionId).status, 'draft');
  assert.equal(
    listAuditLog(db, { entityType: 'submission' }).length,
    auditBefore,
  );

  // Moderators are allowed to operate the workflow per the role matrix.
  const moderator = actor(db, 'moderator@cookella.example', 'moderator');
  const moved = repo.applyTransition(moderator, submissionId, 'submitted');
  assert.equal(moved.to, 'submitted');
  assert.equal(submissionRow(db, submissionId).status, 'submitted');
});
