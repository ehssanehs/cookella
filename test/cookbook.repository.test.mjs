import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import {
  COOKBOOK_COLLECTION_ITEMS_TABLE,
  COOKBOOK_COLLECTIONS_TABLE,
  COOKBOOK_DDL,
  COOKBOOK_FAVORITES_TABLE,
  COOKBOOK_HISTORY_TABLE,
  COOKBOOK_NOTES_TABLE,
  COOKBOOK_SAVED_AI_TABLE,
  CookbookError,
  CookbookRepository,
  isCookbookError,
} from '../src/server/repositories/cookbook.repository.ts';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function makeRepo(options = {}) {
  const db = new DatabaseSync(':memory:');
  let current = new Date('2026-12-29T10:00:00.000Z');
  let nextId = 0;
  const repo = new CookbookRepository(db, {
    now: () => new Date(current.getTime()),
    idFactory: () => `id-${++nextId}`,
    ...options,
  });
  return {
    db,
    repo,
    now: () => new Date(current.getTime()),
    setNow(iso) {
      current = new Date(iso);
    },
    advance(ms) {
      current = new Date(current.getTime() + ms);
    },
  };
}

function expectCookbookError(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof CookbookError, `expected CookbookError, got ${error}`);
    assert.equal(isCookbookError(error), true);
    assert.equal(error.code, code);
    return true;
  });
}

/* -------------------------------------------------------------------------- */
/* Favourites                                                                 */
/* -------------------------------------------------------------------------- */

test('favourites can be added, added again idempotently, and removed', (t) => {
  const { db, repo, advance, setNow } = makeRepo();
  t.after(() => db.close());

  const first = repo.addFavorite('user-1', 'recipe-1');
  assert.deepEqual(first, {
    userId: 'user-1',
    recipeId: 'recipe-1',
    createdAt: '2026-12-29T10:00:00.000Z',
  });
  assert.equal(repo.isFavorite('user-1', 'recipe-1'), true);
  assert.deepEqual(repo.getFavorite('user-1', 'recipe-1'), first);

  // Duplicate add is idempotent: same record, original timestamp, one row.
  advance(60_000);
  const duplicate = repo.addFavorite('user-1', 'recipe-1');
  assert.deepEqual(duplicate, first);
  assert.equal(repo.countFavorites('user-1'), 1);
  const rows = db
    .prepare(`SELECT COUNT(*) AS count FROM ${COOKBOOK_FAVORITES_TABLE}`)
    .get();
  assert.equal(Number(rows.count), 1);

  // Another recipe for the same user is a separate favourite, newest first.
  setNow('2026-12-29T12:00:00.000Z');
  const second = repo.addFavorite('user-1', 'recipe-2');
  assert.equal(second.createdAt, '2026-12-29T12:00:00.000Z');
  assert.equal(repo.countFavorites('user-1'), 2);
  assert.deepEqual(
    repo.listFavorites('user-1').map((row) => row.recipeId),
    ['recipe-2', 'recipe-1'],
  );

  // Favourites are scoped per user.
  repo.addFavorite('user-2', 'recipe-1');
  assert.equal(repo.isFavorite('user-2', 'recipe-1'), true);
  assert.equal(repo.countFavorites('user-2'), 1);
  assert.deepEqual(repo.listFavorites('user-2').map((row) => row.recipeId), ['recipe-1']);
  assert.deepEqual(repo.listFavorites('user-1').map((row) => row.recipeId), [
    'recipe-2',
    'recipe-1',
  ]);

  // Removal only affects the requesting user's pair.
  assert.equal(repo.removeFavorite('user-1', 'recipe-1'), true);
  assert.equal(repo.removeFavorite('user-1', 'recipe-1'), false);
  assert.equal(repo.isFavorite('user-1', 'recipe-1'), false);
  assert.equal(repo.getFavorite('user-1', 'recipe-1'), null);
  assert.equal(repo.isFavorite('user-2', 'recipe-1'), true);
  assert.deepEqual(repo.listFavorites('user-1').map((row) => row.recipeId), ['recipe-2']);

  // Invalid identifiers are rejected with a typed error.
  expectCookbookError(() => repo.addFavorite('', 'recipe-1'), 'INVALID_INPUT');
  expectCookbookError(() => repo.addFavorite('user-1', '   '), 'INVALID_INPUT');
  expectCookbookError(() => repo.removeFavorite(null, 'recipe-1'), 'INVALID_INPUT');
});

/* -------------------------------------------------------------------------- */
/* Collections                                                                */
/* -------------------------------------------------------------------------- */

test('collections can be created, renamed and deleted with user scoping', (t) => {
  const { db, repo, advance, setNow } = makeRepo();
  t.after(() => db.close());

  const created = repo.createCollection('user-1', { name: '  Weeknight dinners  ' });
  assert.deepEqual(created, {
    id: 'id-1',
    userId: 'user-1',
    name: 'Weeknight dinners',
    description: null,
    visibility: 'private',
    createdAt: '2026-12-29T10:00:00.000Z',
    updatedAt: '2026-12-29T10:00:00.000Z',
  });
  assert.deepEqual(repo.getCollection('user-1', 'id-1'), created);

  const shared = repo.createCollection('user-1', {
    name: 'Persian classics',
    description: '  Family favourites ',
    visibility: 'shared',
  });
  assert.equal(shared.description, 'Family favourites');
  assert.equal(shared.visibility, 'shared');

  // Another user's collection does not exist from this user's perspective.
  repo.createCollection('user-2', { name: 'Other user list' });
  assert.equal(repo.getCollection('user-2', 'id-1'), null);
  assert.deepEqual(repo.listCollections('user-1').map((c) => c.id), ['id-1', 'id-2']);
  assert.deepEqual(repo.listCollections('user-2').map((c) => c.name), ['Other user list']);

  // Rename updates the name and updated_at but preserves created_at.
  advance(5_000);
  const renamed = repo.renameCollection('user-1', 'id-1', '  Quick suppers ');
  assert.equal(renamed.name, 'Quick suppers');
  assert.equal(renamed.createdAt, '2026-12-29T10:00:00.000Z');
  assert.equal(renamed.updatedAt, '2026-12-29T10:00:05.000Z');
  assert.equal(renamed.description, null);
  assert.equal(renamed.visibility, 'private');
  assert.equal(repo.getCollection('user-1', 'id-1').name, 'Quick suppers');

  // Update can change description and visibility; omitted fields are kept.
  setNow('2026-12-29T10:01:00.000Z');
  const updated = repo.updateCollection('user-1', 'id-1', {
    description: '  Thirty minutes or less ',
    visibility: 'shared',
  });
  assert.equal(updated.name, 'Quick suppers');
  assert.equal(updated.description, 'Thirty minutes or less');
  assert.equal(updated.visibility, 'shared');
  assert.equal(updated.updatedAt, '2026-12-29T10:01:00.000Z');

  // Renaming someone else's collection is refused and changes nothing.
  expectCookbookError(
    () => repo.renameCollection('user-2', 'id-1', 'Hijacked'),
    'COLLECTION_NOT_FOUND',
  );
  assert.equal(repo.getCollection('user-1', 'id-1').name, 'Quick suppers');

  // Validation.
  expectCookbookError(() => repo.createCollection('user-1', { name: '   ' }), 'INVALID_INPUT');
  expectCookbookError(() => repo.createCollection('user-1', null), 'INVALID_INPUT');
  expectCookbookError(
    () => repo.createCollection('user-1', { name: 'x', visibility: 'public' }),
    'INVALID_INPUT',
  );
  expectCookbookError(() => repo.renameCollection('user-1', 'id-1', ''), 'INVALID_INPUT');
  expectCookbookError(() => repo.createCollection('', { name: 'x' }), 'INVALID_INPUT');

  // Delete removes the collection and its items; another user cannot delete it.
  repo.addRecipeToCollection('user-1', 'id-1', 'recipe-a');
  repo.addRecipeToCollection('user-1', 'id-1', 'recipe-b');
  assert.equal(repo.deleteCollection('user-2', 'id-1'), false);
  assert.notEqual(repo.getCollection('user-1', 'id-1'), null);
  assert.equal(repo.deleteCollection('user-1', 'id-1'), true);
  assert.equal(repo.deleteCollection('user-1', 'id-1'), false);
  assert.equal(repo.getCollection('user-1', 'id-1'), null);
  assert.deepEqual(repo.listCollectionItems('user-1', 'id-1'), []);
  const leftover = db
    .prepare(
      `SELECT COUNT(*) AS count FROM ${COOKBOOK_COLLECTION_ITEMS_TABLE}
        WHERE collection_id = ?`,
    )
    .get('id-1');
  assert.equal(Number(leftover.count), 0);
  // The other collection is untouched.
  assert.deepEqual(repo.listCollectionItems('user-1', 'id-2'), []);
  assert.equal(repo.getCollection('user-1', 'id-2').name, 'Persian classics');
});

test('collection items keep contiguous positions across add, reorder and remove', (t) => {
  const { db, repo, advance } = makeRepo();
  t.after(() => db.close());

  const collection = repo.createCollection('user-1', { name: 'Menu' });
  const id = collection.id;

  // Append items in order; positions are 0, 1, 2.
  advance(1_000);
  const a = repo.addRecipeToCollection('user-1', id, 'recipe-a');
  advance(1_000);
  const b = repo.addRecipeToCollection('user-1', id, 'recipe-b');
  advance(1_000);
  const c = repo.addRecipeToCollection('user-1', id, 'recipe-c');
  assert.deepEqual([a.position, b.position, c.position], [0, 1, 2]);
  assert.equal(a.addedAt, '2026-12-29T10:00:01.000Z');
  assert.deepEqual(
    repo.listCollectionItems('user-1', id).map((item) => [item.recipeId, item.position]),
    [
      ['recipe-a', 0],
      ['recipe-b', 1],
      ['recipe-c', 2],
    ],
  );

  // Duplicate add is idempotent and leaves ordering untouched.
  const duplicate = repo.addRecipeToCollection('user-1', id, 'recipe-b');
  assert.deepEqual(duplicate, b);
  assert.equal(repo.listCollectionItems('user-1', id).length, 3);

  // Inserting at an explicit position shifts later items down.
  advance(1_000);
  const inserted = repo.addRecipeToCollection('user-1', id, 'recipe-x', 1);
  assert.equal(inserted.position, 1);
  assert.deepEqual(
    repo.listCollectionItems('user-1', id).map((item) => item.recipeId),
    ['recipe-a', 'recipe-x', 'recipe-b', 'recipe-c'],
  );

  // Reorder rewrites positions to 0..n-1 and persists them.
  advance(1_000);
  const reordered = repo.reorderCollection('user-1', id, [
    'recipe-c',
    'recipe-a',
    'recipe-b',
    'recipe-x',
  ]);
  assert.deepEqual(
    reordered.map((item) => [item.recipeId, item.position]),
    [
      ['recipe-c', 0],
      ['recipe-a', 1],
      ['recipe-b', 2],
      ['recipe-x', 3],
    ],
  );
  assert.deepEqual(
    repo.listCollectionItems('user-1', id).map((item) => [item.recipeId, item.position]),
    [
      ['recipe-c', 0],
      ['recipe-a', 1],
      ['recipe-b', 2],
      ['recipe-x', 3],
    ],
  );
  const stored = db
    .prepare(
      `SELECT recipe_id, position FROM ${COOKBOOK_COLLECTION_ITEMS_TABLE}
        WHERE collection_id = ? ORDER BY position ASC`,
    )
    .all(id);
  assert.deepEqual(
    stored.map((row) => [row.recipe_id, Number(row.position)]),
    [
      ['recipe-c', 0],
      ['recipe-a', 1],
      ['recipe-b', 2],
      ['recipe-x', 3],
    ],
  );

  // Invalid reorders are refused and leave the previous order in place.
  for (const bad of [
    ['recipe-c', 'recipe-a', 'recipe-b'],
    ['recipe-c', 'recipe-c', 'recipe-b', 'recipe-x'],
    ['recipe-c', 'recipe-a', 'recipe-b', 'recipe-x', 'recipe-extra'],
    ['recipe-c', 'recipe-a', 'recipe-b', 'not-in-collection'],
  ]) {
    expectCookbookError(() => repo.reorderCollection('user-1', id, bad), 'INVALID_REORDER');
  }
  expectCookbookError(() => repo.reorderCollection('user-1', id, 'nope'), 'INVALID_REORDER');
  assert.deepEqual(
    repo.listCollectionItems('user-1', id).map((item) => item.recipeId),
    ['recipe-c', 'recipe-a', 'recipe-b', 'recipe-x'],
  );

  // Removing an item compacts the remaining positions.
  assert.equal(repo.removeRecipeFromCollection('user-1', id, 'recipe-a'), true);
  assert.equal(repo.removeRecipeFromCollection('user-1', id, 'recipe-a'), false);
  assert.deepEqual(
    repo.listCollectionItems('user-1', id).map((item) => [item.recipeId, item.position]),
    [
      ['recipe-c', 0],
      ['recipe-b', 1],
      ['recipe-x', 2],
    ],
  );
  assert.equal(repo.removeRecipeFromCollection('user-1', id, 'missing'), false);

  // A new append lands after the compacted items.
  advance(1_000);
  const appended = repo.addRecipeToCollection('user-1', id, 'recipe-d');
  assert.equal(appended.position, 3);

  // getCollectionWithItems returns the collection and ordered items together.
  const withItems = repo.getCollectionWithItems('user-1', id);
  assert.equal(withItems.collection.id, id);
  assert.deepEqual(
    withItems.items.map((item) => item.recipeId),
    ['recipe-c', 'recipe-b', 'recipe-x', 'recipe-d'],
  );

  // Non-owned or unknown collections leak nothing and reject mutations.
  assert.equal(repo.getCollectionWithItems('user-2', id), null);
  assert.deepEqual(repo.listCollectionItems('user-2', id), []);
  expectCookbookError(
    () => repo.addRecipeToCollection('user-2', id, 'recipe-a'),
    'COLLECTION_NOT_FOUND',
  );
  expectCookbookError(
    () => repo.removeRecipeFromCollection('user-2', id, 'recipe-a'),
    'COLLECTION_NOT_FOUND',
  );
  expectCookbookError(
    () => repo.reorderCollection('user-2', id, ['recipe-c', 'recipe-b', 'recipe-x', 'recipe-d']),
    'COLLECTION_NOT_FOUND',
  );
  assert.deepEqual(
    repo.listCollectionItems('user-1', id).map((item) => item.recipeId),
    ['recipe-c', 'recipe-b', 'recipe-x', 'recipe-d'],
  );

  // Positions outside the valid range are rejected.
  expectCookbookError(
    () => repo.addRecipeToCollection('user-1', id, 'recipe-z', 99),
    'INVALID_POSITION',
  );
  expectCookbookError(
    () => repo.addRecipeToCollection('user-1', id, 'recipe-z', -1),
    'INVALID_POSITION',
  );
  expectCookbookError(
    () => repo.addRecipeToCollection('user-1', id, 'recipe-z', 1.5),
    'INVALID_POSITION',
  );

  // Deleting the collection removes every item row.
  assert.equal(repo.deleteCollection('user-1', id), true);
  const remaining = db
    .prepare(
      `SELECT COUNT(*) AS count FROM ${COOKBOOK_COLLECTION_ITEMS_TABLE}
        WHERE collection_id = ?`,
    )
    .get(id);
  assert.equal(Number(remaining.count), 0);
});

/* -------------------------------------------------------------------------- */
/* Notes                                                                      */
/* -------------------------------------------------------------------------- */

test('notes are private to a user-recipe pair and scoped queries return nothing for others', (t) => {
  const { db, repo, advance, setNow } = makeRepo();
  t.after(() => db.close());

  advance(1_000);
  const aliceNote = repo.setNote('alice', 'recipe-1', '  Use less salt next time  ');
  assert.deepEqual(aliceNote, {
    userId: 'alice',
    recipeId: 'recipe-1',
    body: 'Use less salt next time',
    createdAt: '2026-12-29T10:00:01.000Z',
    updatedAt: '2026-12-29T10:00:01.000Z',
  });
  assert.deepEqual(repo.getNote('alice', 'recipe-1'), aliceNote);

  // Another user querying the same recipe gets nothing.
  assert.equal(repo.getNote('bob', 'recipe-1'), null);
  assert.deepEqual(repo.listNotes('bob'), []);

  // Bob's own note on the same recipe is stored independently.
  setNow('2026-12-29T10:05:00.000Z');
  const bobNote = repo.setNote('bob', 'recipe-1', 'Double the garlic');
  assert.equal(bobNote.body, 'Double the garlic');
  assert.equal(repo.getNote('alice', 'recipe-1').body, 'Use less salt next time');
  assert.equal(repo.getNote('bob', 'recipe-1').body, 'Double the garlic');

  // A note on a different recipe for the same user is a separate pair.
  repo.setNote('alice', 'recipe-2', 'Freezes well');
  assert.equal(repo.listNotes('alice').length, 2);

  // Updating a note preserves createdAt and advances updatedAt.
  setNow('2026-12-29T11:00:00.000Z');
  const edited = repo.setNote('alice', 'recipe-1', 'Use half the salt next time');
  assert.equal(edited.body, 'Use half the salt next time');
  assert.equal(edited.createdAt, '2026-12-29T10:00:01.000Z');
  assert.equal(edited.updatedAt, '2026-12-29T11:00:00.000Z');
  assert.equal(repo.listNotes('alice')[0].recipeId, 'recipe-1', 'most recently updated first');
  assert.equal(repo.getNote('bob', 'recipe-1').body, 'Double the garlic');

  // Deleting is scoped to the owner.
  assert.equal(repo.deleteNote('bob', 'recipe-1'), true);
  assert.equal(repo.deleteNote('bob', 'recipe-1'), false);
  assert.equal(repo.getNote('bob', 'recipe-1'), null);
  assert.equal(repo.getNote('alice', 'recipe-1').body, 'Use half the salt next time');
  assert.equal(repo.listNotes('bob').length, 0);

  // Empty and non-string bodies are rejected.
  expectCookbookError(() => repo.setNote('alice', 'recipe-1', '   '), 'INVALID_INPUT');
  expectCookbookError(() => repo.setNote('alice', 'recipe-1', 42), 'INVALID_INPUT');
  expectCookbookError(() => repo.setNote('alice', '', 'note'), 'INVALID_INPUT');
  assert.equal(repo.getNote('alice', 'recipe-1').body, 'Use half the salt next time');
});

/* -------------------------------------------------------------------------- */
/* Cooking history                                                            */
/* -------------------------------------------------------------------------- */

test('mark-cooked appends history entries with timestamp and optional rating, newest first', (t) => {
  const { db, repo, advance, setNow } = makeRepo();
  t.after(() => db.close());

  // First entry: no rating, timestamp comes from the clock.
  advance(10_000);
  const first = repo.markCooked('user-1', 'recipe-1');
  assert.deepEqual(first, {
    id: 'id-1',
    userId: 'user-1',
    recipeId: 'recipe-1',
    cookedAt: '2026-12-29T10:00:10.000Z',
    personalRating: null,
    servings: null,
    notes: null,
    createdAt: '2026-12-29T10:00:10.000Z',
  });

  // Second entry with a personal rating and serving details.
  setNow('2026-12-29T12:00:00.000Z');
  const second = repo.markCooked('user-1', 'recipe-1', {
    personalRating: 4,
    servings: 2,
    notes: '  Crispier this time ',
  });
  assert.equal(second.id, 'id-2');
  assert.equal(second.personalRating, 4);
  assert.equal(second.servings, 2);
  assert.equal(second.notes, 'Crispier this time');
  assert.equal(second.cookedAt, '2026-12-29T12:00:00.000Z');

  // Third entry for another recipe; marking cooked appends, never replaces.
  setNow('2026-12-29T13:00:00.000Z');
  const third = repo.markCooked('user-1', 'recipe-2', { personalRating: 5 });
  assert.equal(third.id, 'id-3');
  assert.equal(third.recipeId, 'recipe-2');
  assert.equal(third.personalRating, 5);
  assert.equal(third.servings, null);

  // History is newest first and keeps every entry for repeated cooking.
  assert.deepEqual(
    repo.listCookingHistory('user-1').map((entry) => entry.id),
    ['id-3', 'id-2', 'id-1'],
  );
  assert.equal(repo.countTimesCooked('user-1', 'recipe-1'), 2);
  assert.equal(repo.countTimesCooked('user-1', 'recipe-2'), 1);
  assert.equal(repo.countTimesCooked('user-2', 'recipe-1'), 0);

  // An explicit cookedAt backdates an entry, which then sorts by cooked time.
  const backdated = repo.markCooked('user-1', 'recipe-1', {
    cookedAt: '2026-12-28T08:00:00.000Z',
    personalRating: 3,
  });
  assert.equal(backdated.cookedAt, '2026-12-28T08:00:00.000Z');
  assert.equal(backdated.createdAt, '2026-12-29T13:00:00.000Z');
  assert.deepEqual(
    repo.listCookingHistory('user-1').map((entry) => entry.cookedAt),
    [
      '2026-12-29T13:00:00.000Z',
      '2026-12-29T12:00:00.000Z',
      '2026-12-29T10:00:10.000Z',
      '2026-12-28T08:00:00.000Z',
    ],
  );

  // Two entries sharing a timestamp keep insertion order (newest insert first).
  setNow('2026-12-30T09:00:00.000Z');
  const tieA = repo.markCooked('user-1', 'recipe-1', { personalRating: 1 });
  const tieB = repo.markCooked('user-1', 'recipe-1', { personalRating: 2 });
  const tied = repo.listCookingHistory('user-1').slice(0, 2);
  assert.deepEqual(tied.map((entry) => entry.id), [tieB.id, tieA.id]);

  // History is per user and filterable by recipe, limit and offset.
  assert.deepEqual(repo.listCookingHistory('user-2'), []);
  assert.equal(repo.getCookingHistoryEntry('user-2', first.id), null);
  assert.equal(repo.getCookingHistoryEntry('user-1', first.id).id, first.id);
  assert.deepEqual(
    repo.listCookingHistory('user-1', { recipeId: 'recipe-2' }).map((entry) => entry.id),
    ['id-3'],
  );
  assert.deepEqual(
    repo.listCookingHistory('user-1', { limit: 2 }).map((entry) => entry.id),
    [tieB.id, tieA.id],
  );
  assert.deepEqual(
    repo.listCookingHistory('user-1', { limit: 2, offset: 2 }).map((entry) => entry.cookedAt),
    ['2026-12-29T13:00:00.000Z', '2026-12-29T12:00:00.000Z'],
  );

  // Ratings are validated as integers 1..5; other fields are validated too.
  for (const bad of [0, 6, 2.5, '5', Number.NaN]) {
    expectCookbookError(
      () => repo.markCooked('user-1', 'recipe-1', { personalRating: bad }),
      'INVALID_RATING',
    );
  }
  expectCookbookError(
    () => repo.markCooked('user-1', 'recipe-1', { servings: 0 }),
    'INVALID_INPUT',
  );
  expectCookbookError(
    () => repo.markCooked('user-1', 'recipe-1', { cookedAt: 'not-a-date' }),
    'INVALID_INPUT',
  );
  expectCookbookError(() => repo.markCooked('', 'recipe-1'), 'INVALID_INPUT');
  assert.equal(
    Number(db.prepare(`SELECT COUNT(*) AS count FROM ${COOKBOOK_HISTORY_TABLE}`).get().count),
    6,
  );

  // Deleting is scoped to the owner.
  assert.equal(repo.deleteCookingHistoryEntry('user-2', first.id), false);
  assert.equal(repo.deleteCookingHistoryEntry('user-1', first.id), true);
  assert.equal(repo.getCookingHistoryEntry('user-1', first.id), null);
  assert.equal(repo.countTimesCooked('user-1', 'recipe-1'), 4);
});

/* -------------------------------------------------------------------------- */
/* Saved AI-generated recipes                                                 */
/* -------------------------------------------------------------------------- */

test('saving an AI-generated recipe stores the job reference and AI-generated flag', (t) => {
  const { db, repo, advance, setNow } = makeRepo();
  t.after(() => db.close());

  const snapshot = {
    title: { en: 'Saffron rice', fa: 'برنج زعفرانی' },
    ingredients: [{ name: 'rice', quantity: 300, unit: 'g' }],
    steps: [{ order: 1, text: 'Rinse the rice.' }],
  };

  advance(5_000);
  const saved = repo.saveAiGeneratedRecipe('user-1', {
    generationJobId: 'job-123',
    title: '  Saffron rice draft ',
    locale: 'en',
    snapshot,
  });
  assert.equal(saved.id, 'id-1');
  assert.equal(saved.userId, 'user-1');
  assert.equal(saved.generationJobId, 'job-123');
  assert.equal(saved.recipeId, null);
  assert.equal(saved.title, 'Saffron rice draft');
  assert.equal(saved.locale, 'en');
  assert.deepEqual(saved.snapshot, snapshot);
  assert.equal(saved.aiGenerated, true);
  assert.equal(saved.createdAt, '2026-12-29T10:00:05.000Z');

  // The persisted row carries the job reference and the AI-generated flag.
  const row = db
    .prepare(`SELECT * FROM ${COOKBOOK_SAVED_AI_TABLE} WHERE id = ?`)
    .get('id-1');
  assert.equal(row.generation_job_id, 'job-123');
  assert.equal(Number(row.ai_generated), 1);
  assert.equal(row.user_id, 'user-1');
  assert.deepEqual(JSON.parse(row.snapshot_json), snapshot);

  // Lookups by id and by job, scoped to the owner.
  assert.deepEqual(repo.getSavedAiRecipe('user-1', 'id-1'), saved);
  assert.deepEqual(repo.getSavedAiRecipeByJob('user-1', 'job-123'), saved);
  assert.equal(repo.getSavedAiRecipe('user-2', 'id-1'), null);
  assert.equal(repo.getSavedAiRecipeByJob('user-2', 'job-123'), null);

  // Saving the same generation job again is idempotent.
  advance(60_000);
  const duplicate = repo.saveAiGeneratedRecipe('user-1', {
    generationJobId: 'job-123',
    title: 'Changed title',
    snapshot: { changed: true },
  });
  assert.deepEqual(duplicate, saved);
  assert.equal(repo.listSavedAiRecipes('user-1').length, 1);

  // A second job with a linked recipe is stored separately, newest first.
  setNow('2026-12-29T11:00:00.000Z');
  const second = repo.saveAiGeneratedRecipe('user-1', {
    generationJobId: 'job-456',
    recipeId: 'recipe-99',
    title: 'Herb omelette',
    locale: 'fa',
    snapshot: { title: { fa: 'املت سبزی' } },
  });
  assert.equal(second.recipeId, 'recipe-99');
  assert.equal(second.aiGenerated, true);
  assert.equal(second.generationJobId, 'job-456');
  assert.deepEqual(
    repo.listSavedAiRecipes('user-1').map((entry) => entry.generationJobId),
    ['job-456', 'job-123'],
  );

  // The same job can be saved independently by another user.
  const otherUser = repo.saveAiGeneratedRecipe('user-2', {
    generationJobId: 'job-123',
    title: 'Saffron rice',
    snapshot,
  });
  assert.equal(otherUser.userId, 'user-2');
  assert.notEqual(otherUser.id, saved.id);
  assert.equal(otherUser.aiGenerated, true);
  assert.equal(repo.listSavedAiRecipes('user-2').length, 1);

  // Validation: a generation job reference and title are required.
  expectCookbookError(
    () => repo.saveAiGeneratedRecipe('user-1', { generationJobId: '', title: 'x', snapshot: {} }),
    'INVALID_INPUT',
  );
  expectCookbookError(
    () => repo.saveAiGeneratedRecipe('user-1', { generationJobId: 'job', title: '  ', snapshot: {} }),
    'INVALID_INPUT',
  );
  expectCookbookError(
    () => repo.saveAiGeneratedRecipe('user-1', { title: 'x', snapshot: {} }),
    'INVALID_INPUT',
  );
  const circular = {};
  circular.self = circular;
  expectCookbookError(
    () =>
      repo.saveAiGeneratedRecipe('user-1', {
        generationJobId: 'job-circular',
        title: 'x',
        snapshot: circular,
      }),
    'INVALID_INPUT',
  );
  assert.equal(repo.listSavedAiRecipes('user-1').length, 2);

  // Deletion is scoped to the owner.
  assert.equal(repo.deleteSavedAiRecipe('user-2', 'id-1'), false);
  assert.equal(repo.deleteSavedAiRecipe('user-1', 'id-1'), true);
  assert.equal(repo.deleteSavedAiRecipe('user-1', 'id-1'), false);
  assert.equal(repo.getSavedAiRecipe('user-1', 'id-1'), null);
  assert.equal(repo.getSavedAiRecipeByJob('user-1', 'job-123'), null);
  assert.equal(repo.getSavedAiRecipe('user-2', 'id-1'), null);
  assert.equal(repo.getSavedAiRecipe('user-2', otherUser.id).id, otherUser.id);
});

/* -------------------------------------------------------------------------- */
/* Export payload assembly                                                    */
/* -------------------------------------------------------------------------- */

test('export payload assembles favourites, collections, notes, history and saved AI recipes', (t) => {
  const { db, repo, advance, setNow } = makeRepo();
  t.after(() => db.close());

  // Populate user-1 with data in every area.
  const collectionA = repo.createCollection('user-1', { name: 'Dinner' });
  const collectionB = repo.createCollection('user-1', { name: 'Baking', visibility: 'shared' });
  advance(1_000);
  repo.addFavorite('user-1', 'recipe-1');
  repo.addFavorite('user-1', 'recipe-2');
  repo.addFavorite('user-1', 'recipe-3');
  repo.addRecipeToCollection('user-1', collectionA.id, 'recipe-1');
  repo.addRecipeToCollection('user-1', collectionA.id, 'recipe-2');
  repo.addRecipeToCollection('user-1', collectionB.id, 'recipe-3');
  repo.reorderCollection('user-1', collectionA.id, ['recipe-2', 'recipe-1']);
  repo.setNote('user-1', 'recipe-1', 'Needs more spice');
  repo.setNote('user-1', 'recipe-3', 'Chill overnight');
  repo.markCooked('user-1', 'recipe-1', { personalRating: 5, servings: 4 });
  repo.markCooked('user-1', 'recipe-2', { personalRating: 3 });
  repo.saveAiGeneratedRecipe('user-1', {
    generationJobId: 'job-1',
    recipeId: 'recipe-1',
    title: 'AI soup',
    snapshot: { step: 'simmer' },
  });
  repo.saveAiGeneratedRecipe('user-1', {
    generationJobId: 'job-2',
    title: 'Unlinked AI draft',
    snapshot: { step: 'bake' },
  });

  // Data belonging to another user is never included.
  repo.addFavorite('user-2', 'recipe-1');
  const otherCollection = repo.createCollection('user-2', { name: 'Private' });
  repo.addRecipeToCollection('user-2', otherCollection.id, 'recipe-1');
  repo.setNote('user-2', 'recipe-1', 'Someone else');
  repo.markCooked('user-2', 'recipe-1', { personalRating: 1 });
  repo.saveAiGeneratedRecipe('user-2', {
    generationJobId: 'job-1',
    title: 'Other AI soup',
    snapshot: {},
  });

  setNow('2026-12-29T15:00:00.000Z');
  const payload = repo.assembleExportPayload('user-1');

  assert.equal(payload.schemaVersion, 1);
  assert.equal(payload.exportedAt, '2026-12-29T15:00:00.000Z');
  assert.equal(payload.userId, 'user-1');

  assert.deepEqual(payload.favorites.map((entry) => entry.recipeId).sort(), [
    'recipe-1',
    'recipe-2',
    'recipe-3',
  ]);
  assert.equal(payload.collections.length, 2);
  const exportedA = payload.collections.find((c) => c.id === collectionA.id);
  const exportedB = payload.collections.find((c) => c.id === collectionB.id);
  assert.deepEqual(exportedA.items.map((item) => [item.recipeId, item.position]), [
    ['recipe-2', 0],
    ['recipe-1', 1],
  ]);
  assert.deepEqual(exportedB.items.map((item) => item.recipeId), ['recipe-3']);
  assert.equal(exportedB.visibility, 'shared');

  assert.deepEqual(payload.notes.map((note) => note.recipeId).sort(), ['recipe-1', 'recipe-3']);
  assert.equal(payload.cookingHistory.length, 2);
  assert.equal(payload.cookingHistory.find((e) => e.recipeId === 'recipe-1').personalRating, 5);
  assert.equal(payload.savedAiRecipes.length, 2);
  assert.ok(payload.savedAiRecipes.every((entry) => entry.aiGenerated === true));
  assert.deepEqual(
    payload.savedAiRecipes.map((entry) => entry.generationJobId).sort(),
    ['job-1', 'job-2'],
  );
  assert.deepEqual(payload.totals, {
    favorites: 3,
    collections: 2,
    collectionItems: 3,
    notes: 2,
    cookingHistory: 2,
    savedAiRecipes: 2,
  });

  // The payload is JSON-serialisable and round-trips losslessly.
  const json = repo.exportCookbookToJson('user-1');
  assert.deepEqual(JSON.parse(json), payload);

  // Selecting specific recipes filters every section consistently.
  const selected = repo.assembleExportPayload('user-1', { recipeIds: ['recipe-1'] });
  assert.deepEqual(selected.favorites.map((entry) => entry.recipeId), ['recipe-1']);
  assert.deepEqual(selected.collections.map((c) => c.id), [collectionA.id]);
  assert.deepEqual(selected.collections[0].items.map((item) => item.recipeId), ['recipe-1']);
  assert.deepEqual(selected.notes.map((note) => note.recipeId), ['recipe-1']);
  assert.deepEqual(selected.cookingHistory.map((entry) => entry.recipeId), ['recipe-1']);
  assert.deepEqual(selected.savedAiRecipes.map((entry) => entry.generationJobId), ['job-1']);
  assert.deepEqual(selected.totals, {
    favorites: 1,
    collections: 1,
    collectionItems: 1,
    notes: 1,
    cookingHistory: 1,
    savedAiRecipes: 1,
  });

  // Selecting a collection with no recipe filter keeps all of its items.
  const oneCollection = repo.assembleExportPayload('user-1', {
    collectionIds: [collectionB.id],
  });
  assert.deepEqual(oneCollection.collections.map((c) => c.id), [collectionB.id]);
  assert.deepEqual(oneCollection.collections[0].items.map((item) => item.recipeId), ['recipe-3']);
  assert.equal(oneCollection.favorites.length, 3);

  // Selecting both narrows items within the chosen collection.
  const narrowed = repo.assembleExportPayload('user-1', {
    collectionIds: [collectionA.id],
    recipeIds: ['recipe-2'],
  });
  assert.equal(narrowed.collections.length, 1);
  assert.deepEqual(narrowed.collections[0].items.map((item) => item.recipeId), ['recipe-2']);

  // A recipe that only exists in a saved AI draft with no recipeId is excluded
  // when filtering by recipe ids, while an empty user exports empty arrays.
  const empty = repo.assembleExportPayload('user-3');
  assert.deepEqual(empty.favorites, []);
  assert.deepEqual(empty.collections, []);
  assert.deepEqual(empty.notes, []);
  assert.deepEqual(empty.cookingHistory, []);
  assert.deepEqual(empty.savedAiRecipes, []);
  assert.deepEqual(empty.totals, {
    favorites: 0,
    collections: 0,
    collectionItems: 0,
    notes: 0,
    cookingHistory: 0,
    savedAiRecipes: 0,
  });

  expectCookbookError(() => repo.assembleExportPayload(''), 'INVALID_INPUT');
  expectCookbookError(
    () => repo.assembleExportPayload('user-1', { recipeIds: 'recipe-1' }),
    'INVALID_INPUT',
  );
  expectCookbookError(
    () => repo.assembleExportPayload('user-1', { collectionIds: [''] }),
    'INVALID_INPUT',
  );
});

/* -------------------------------------------------------------------------- */
/* Schema / persistence                                                       */
/* -------------------------------------------------------------------------- */

test('constructor creates all cookbook tables idempotently and preserves existing data', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());

  const first = new CookbookRepository(db, {
    now: () => new Date('2026-12-29T10:00:00.000Z'),
  });
  const collection = first.createCollection('user-1', { name: 'Kept' });
  first.addFavorite('user-1', 'recipe-1');
  first.setNote('user-1', 'recipe-1', 'Remember me');
  first.markCooked('user-1', 'recipe-1', { personalRating: 5 });
  first.saveAiGeneratedRecipe('user-1', {
    generationJobId: 'job-keep',
    title: 'Kept AI recipe',
    snapshot: { ok: true },
  });

  // Constructing again on the same handle is a no-op for schema and data.
  const second = new CookbookRepository(db, {
    now: () => new Date('2026-12-29T11:00:00.000Z'),
  });
  assert.equal(second.listFavorites('user-1').length, 1);
  assert.equal(second.getCollection('user-1', collection.id).name, 'Kept');
  assert.equal(second.getNote('user-1', 'recipe-1').body, 'Remember me');
  assert.equal(second.listCookingHistory('user-1').length, 1);
  assert.equal(second.listSavedAiRecipes('user-1')[0].generationJobId, 'job-keep');

  // All six tables exist and are independent of the uploads table.
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => row.name);
  for (const expected of [
    COOKBOOK_COLLECTION_ITEMS_TABLE,
    COOKBOOK_COLLECTIONS_TABLE,
    COOKBOOK_FAVORITES_TABLE,
    COOKBOOK_HISTORY_TABLE,
    COOKBOOK_NOTES_TABLE,
    COOKBOOK_SAVED_AI_TABLE,
  ]) {
    assert.ok(tables.includes(expected), `missing table ${expected}`);
  }

  // The exported DDL can be executed directly without error.
  assert.doesNotThrow(() => db.exec(COOKBOOK_DDL));

  // Favourites survive a repository re-instantiation and keep their timestamp.
  assert.equal(second.listFavorites('user-1')[0].createdAt, '2026-12-29T10:00:00.000Z');
});
