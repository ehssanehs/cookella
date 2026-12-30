import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { CookbookRepository } from '../src/server/repositories/cookbook.repository.ts';
import { MapRecipeCatalog } from '../src/server/domain/cookbook/catalog.ts';
import {
  COOKBOOK_SORT_OPTIONS,
  DEFAULT_COOKBOOK_SORT,
  compareCookbookEntries,
  compareTextDeterministic,
  isCookbookSortOption,
  parseCookbookSort,
  sortCookbookEntries,
} from '../src/server/domain/cookbook/sorting.ts';
import {
  buildCookbookOverview,
  CookbookService,
} from '../src/server/domain/cookbook/surface.ts';

const ENTRIES = [
  { recipeId: 'r3', addedAt: '2026-01-03T10:00:00.000Z', title: 'cherry soup', rating: 4.5 },
  { recipeId: 'r1', addedAt: '2026-01-01T10:00:00.000Z', title: 'Apple pie', rating: 4.5 },
  { recipeId: 'r2', addedAt: '2026-01-02T10:00:00.000Z', title: 'banana bread', rating: null },
  { recipeId: 'r4', addedAt: '2026-01-02T10:00:00.000Z', title: 'Banana bread', rating: 5 },
  { recipeId: 'r0', addedAt: '2026-01-02T10:00:00.000Z', title: 'äpfel strudel', rating: 3 },
];

function ids(entries) {
  return entries.map((entry) => entry.recipeId);
}

/* -------------------------------------------------------------------------- */
/* Sort options                                                               */
/* -------------------------------------------------------------------------- */

test('sort options are exposed in a fixed order with a default', () => {
  assert.deepEqual([...COOKBOOK_SORT_OPTIONS], ['recently_added', 'alphabetical', 'rating']);
  assert.equal(DEFAULT_COOKBOOK_SORT, 'recently_added');
  assert.equal(isCookbookSortOption('rating'), true);
  assert.equal(isCookbookSortOption('recent'), false);
  assert.equal(parseCookbookSort('rating'), 'rating');
  assert.equal(parseCookbookSort('bogus'), 'recently_added');
  assert.equal(parseCookbookSort(undefined), 'recently_added');
  assert.equal(parseCookbookSort('title'), 'alphabetical');
  assert.equal(parseCookbookSort('newest'), 'recently_added');
});

test('recently added sorts newest first with a deterministic id tiebreaker', () => {
  const sorted = sortCookbookEntries(ENTRIES, 'recently_added');
  assert.deepEqual(ids(sorted), ['r3', 'r0', 'r2', 'r4', 'r1']);
  // The three entries added at the same instant are ordered by recipe id.
  assert.deepEqual(ids(sorted).slice(1, 4), ['r0', 'r2', 'r4']);
  // The default is recently added.
  assert.deepEqual(ids(sortCookbookEntries(ENTRIES)), ids(sorted));
});

test('alphabetical sorting is case- and diacritic-insensitive with id tiebreak', () => {
  const sorted = sortCookbookEntries(ENTRIES, 'alphabetical');
  assert.deepEqual(ids(sorted), ['r0', 'r1', 'r2', 'r4', 'r3']);
  // "banana bread" (r2) and "Banana bread" (r4) fold to the same key; the tied
  // pair is ordered by recipe id.
  const titles = sorted.map((entry) => entry.title.toLowerCase());
  assert.deepEqual(titles, ['äpfel strudel', 'apple pie', 'banana bread', 'banana bread', 'cherry soup']);
});

test('rating sorting puts highest first and unrated recipes last', () => {
  const sorted = sortCookbookEntries(ENTRIES, 'rating');
  assert.deepEqual(ids(sorted), ['r4', 'r1', 'r3', 'r0', 'r2']);
  // Equal ratings (r1, r3 at 4.5) fall back to title, then id.
  assert.deepEqual(ids(sorted).slice(1, 3), ['r1', 'r3']);
  assert.equal(sorted[sorted.length - 1].rating, null);
});

test('ordering is deterministic across every input permutation', () => {
  const base = ENTRIES.slice(0, 4);
  function permutations(items) {
    if (items.length <= 1) return [items];
    const result = [];
    items.forEach((item, index) => {
      const rest = [...items.slice(0, index), ...items.slice(index + 1)];
      for (const tail of permutations(rest)) result.push([item, ...tail]);
    });
    return result;
  }
  for (const option of COOKBOOK_SORT_OPTIONS) {
    const outputs = new Set(
      permutations(base).map((permutation) =>
        ids(sortCookbookEntries(permutation, option)).join(','),
      ),
    );
    assert.equal(outputs.size, 1, `${option} produced more than one ordering`);
  }
});

test('reversed input yields the same sorted output and the input is not mutated', () => {
  const input = ENTRIES.map((entry) => ({ ...entry }));
  const snapshot = JSON.stringify(input);
  for (const option of COOKBOOK_SORT_OPTIONS) {
    const forward = sortCookbookEntries(input, option);
    const backward = sortCookbookEntries([...input].reverse(), option);
    assert.deepEqual(ids(forward), ids(backward));
    assert.notEqual(forward, input);
  }
  assert.equal(JSON.stringify(input), snapshot);
});

test('comparator is a total order for equal timestamps, titles and ratings', () => {
  const a = { recipeId: 'a', addedAt: '2026-01-01T00:00:00.000Z', title: 'Same', rating: 4 };
  const b = { recipeId: 'b', addedAt: '2026-01-01T00:00:00.000Z', title: 'Same', rating: 4 };
  for (const option of COOKBOOK_SORT_OPTIONS) {
    assert.ok(compareCookbookEntries(a, b, option) < 0);
    assert.ok(compareCookbookEntries(b, a, option) > 0);
    assert.equal(compareCookbookEntries(a, { ...a }, option), 0);
  }
  assert.equal(compareTextDeterministic('A', 'a'), 0);
  assert.ok(compareTextDeterministic('a', 'b') < 0);
  assert.ok(compareTextDeterministic('ä', 'b') < 0);
});

/* -------------------------------------------------------------------------- */
/* Surface integration                                                        */
/* -------------------------------------------------------------------------- */

function makeService() {
  const db = new DatabaseSync(':memory:');
  let tick = 0;
  let nextId = 0;
  const repo = new CookbookRepository(db, {
    now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)),
    idFactory: () => `id-${++nextId}`,
  });
  const catalog = new MapRecipeCatalog([
    { id: 'r1', title: 'Zereshk Polo', rating: 4.8 },
    { id: 'r2', title: 'Adas Polo', rating: null },
    { id: 'r3', title: 'Baghali Polo', rating: 4.4 },
  ]);
  const service = new CookbookService(repo, catalog);
  return { db, repo, service, catalog };
}

test('service sorts favourites according to the requested option', (t) => {
  const { db, repo, service, catalog } = makeService();
  t.after(() => db.close());

  // Add out of alphabetical order; timestamps advance per call.
  repo.addFavorite('user-1', 'r2');
  repo.addFavorite('user-1', 'r3');
  repo.addFavorite('user-1', 'r1');
  // Another user's favourite must not influence the result.
  repo.addFavorite('user-2', 'r9');

  assert.deepEqual(
    service.favorites('user-1', { sort: 'recently_added' }).map((entry) => entry.recipeId),
    ['r1', 'r3', 'r2'],
  );
  assert.deepEqual(
    service.favorites('user-1', { sort: 'alphabetical' }).map((entry) => entry.recipeId),
    ['r2', 'r3', 'r1'],
  );
  assert.deepEqual(
    service.favorites('user-1', { sort: 'rating' }).map((entry) => entry.recipeId),
    ['r1', 'r3', 'r2'],
  );
  // Unknown sort values fall back to recently added.
  assert.deepEqual(
    service.favorites('user-1', { sort: 'nonsense' }).map((entry) => entry.recipeId),
    ['r1', 'r3', 'r2'],
  );

  const overview = buildCookbookOverview(repo, 'user-1', {
    sort: 'alphabetical',
    catalog,
  });
  assert.equal(overview.sort, 'alphabetical');
  assert.deepEqual(overview.favorites.map((entry) => entry.recipeId), ['r2', 'r3', 'r1']);
  assert.equal(overview.favorites[0].title, 'Adas Polo');
  assert.equal(overview.favorites[0].rating, null);
});

test('service refuses anonymous access to every read and write', (t) => {
  const { db, service } = makeService();
  t.after(() => db.close());

  for (const userId of [undefined, null, '', '   ']) {
    assert.throws(
      () => service.overview(userId),
      (error) => error.name === 'CookbookAuthError' && error.code === 'UNAUTHORIZED' && error.status === 401,
    );
    assert.throws(
      () => service.addFavorite(userId, 'r1'),
      (error) => error.name === 'CookbookAuthError',
    );
    assert.throws(
      () => service.setNote(userId, 'r1', 'x'),
      (error) => error.name === 'CookbookAuthError',
    );
    assert.throws(
      () => service.exportDocument(userId),
      (error) => error.name === 'CookbookAuthError',
    );
  }
});

test('collection items keep position order while favourites are sorted', (t) => {
  const { db, repo, service, catalog } = makeService();
  t.after(() => db.close());

  repo.addFavorite('user-1', 'r1');
  const collection = service.createCollection('user-1', { name: 'Party' });
  service.addRecipeToCollection('user-1', collection.id, 'r3');
  service.addRecipeToCollection('user-1', collection.id, 'r1');
  service.addRecipeToCollection('user-1', collection.id, 'r2');

  const collections = service.collections('user-1', { sort: 'alphabetical' });
  assert.equal(collections.length, 1);
  assert.equal(collections[0].name, 'Party');
  assert.equal(collections[0].itemCount, 3);
  assert.deepEqual(
    collections[0].items.map((item) => item.recipeId),
    ['r3', 'r1', 'r2'],
  );
  assert.deepEqual(
    collections[0].items.map((item) => item.position),
    [0, 1, 2],
  );
  assert.equal(collections[0].items[0].title, 'Baghali Polo');
});
