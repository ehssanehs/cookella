import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  MapShoppingRecipeCatalog,
  SHOPPING_ITEMS_TABLE,
  SHOPPING_LISTS_TABLE,
  ShoppingError,
  ShoppingRepository,
  aggregateShoppingItems,
  canonicalShoppingUnit,
  isShoppingError,
  normalizeShoppingName,
} from '../src/server/repositories/shopping.repository.ts';

/* -------------------------------------------------------------------------- */
/* Fixtures and helpers                                                       */
/* -------------------------------------------------------------------------- */

const RECIPES = [
  {
    id: 'r1',
    title: 'Herb Stew',
    servings: 4,
    ingredients: [
      {
        key: 'ing-rice',
        name: 'Rice',
        quantity: 200,
        unit: 'g',
        category: 'pantry',
        densityGPerMl: 0.85,
      },
      { key: 'ing-tomato', name: 'Tomatoes', quantity: 2, unit: 'piece', category: 'produce' },
      { key: 'ing-oil', name: 'Olive Oil', quantity: 2, unit: 'tbsp', category: 'pantry' },
    ],
  },
  {
    id: 'r2',
    title: 'Rice Bowl',
    servings: 2,
    ingredients: [
      // Plural alias and different casing should aggregate with r1's Rice.
      { name: 'rice', quantity: 100, unit: 'grams', category: 'pantry' },
      { name: 'Salt', quantity: 1, unit: 'tsp', category: 'spices' },
    ],
  },
];

const CATALOG = new MapShoppingRecipeCatalog(RECIPES);

function makeRepo(options = {}) {
  const db = new DatabaseSync(':memory:');
  let current = new Date('2026-12-29T10:00:00.000Z');
  let nextId = 0;
  const repo = new ShoppingRepository(db, {
    now: () => new Date(current.getTime()),
    idFactory: () => `id-${++nextId}`,
    catalog: CATALOG,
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

function expectShoppingError(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof ShoppingError, `expected ShoppingError, got ${error}`);
    assert.equal(isShoppingError(error), true);
    assert.equal(error.code, code);
    return true;
  });
}

/* -------------------------------------------------------------------------- */
/* Recipe-derived lines and aggregation                                       */
/* -------------------------------------------------------------------------- */

test('adding a recipe stores scaled lines and re-reading returns the aggregated view', (t) => {
  const { db, repo } = makeRepo();
  t.after(() => db.close());

  const list = repo.createList('user-1', { title: 'Weekend groceries' });
  assert.equal(list.userId, 'user-1');
  assert.equal(list.sourceType, 'manual');

  // r1 makes 4 servings; request 8 -> every ingredient is doubled.
  const added = repo.addRecipe('user-1', list.id, 'r1', { servings: 8 });
  assert.equal(added.length, 3);
  assert.deepEqual(
    added.map((item) => ({ name: item.name, quantity: item.quantity, unit: item.unit })),
    [
      { name: 'Rice', quantity: 400, unit: 'g' },
      { name: 'Tomatoes', quantity: 4, unit: 'piece' },
      { name: 'Olive Oil', quantity: 4, unit: 'tbsp' },
    ],
  );
  for (const item of added) {
    assert.equal(item.recipeId, 'r1');
    assert.equal(item.isPurchased, false);
    assert.equal(item.listId, list.id);
  }

  // Stored lines keep per-recipe provenance.
  const stored = repo.listItems('user-1', list.id);
  assert.equal(stored.length, 3);
  assert.equal(stored[0].ingredientKey, 'ing-rice');
  assert.equal(stored[0].densityGPerMl, 0.85);

  // Add a second recipe at its base 2 servings: 100 g rice + 1 tsp salt.
  const addedSecond = repo.addRecipe('user-1', list.id, 'r2');
  assert.equal(addedSecond.length, 2);
  assert.deepEqual(
    addedSecond.map((item) => ({ name: item.name, quantity: item.quantity, unit: item.unit })),
    [
      { name: 'rice', quantity: 100, unit: 'grams' },
      { name: 'Salt', quantity: 1, unit: 'tsp' },
    ],
  );

  // Re-reading gives the aggregated view: the two rice lines merge (400 g + 100 g).
  const view = repo.getListView('user-1', list.id);
  assert.ok(view !== null);
  assert.equal(view.totals.lines, 5);
  assert.equal(view.totals.items, 4);
  assert.equal(view.totals.purchased, 0);
  assert.equal(view.totals.remaining, 4);

  const rice = view.items.find((item) => item.normalizedName === 'rice');
  assert.ok(rice !== undefined);
  assert.equal(rice.name, 'Rice');
  assert.equal(rice.quantity, 500);
  assert.equal(rice.unit, 'g');
  assert.equal(rice.category, 'pantry');
  assert.equal(rice.lineCount, 2);
  assert.deepEqual(rice.lineIds, ['id-2', 'id-5']);
  assert.deepEqual(rice.recipeIds, ['r1', 'r2']);
  assert.equal(rice.isPurchased, false);

  // The view groups by category in deterministic grocery order.
  assert.deepEqual(
    view.groups.map((group) => group.category),
    ['produce', 'pantry', 'spices'],
  );
  assert.deepEqual(
    view.groups.find((group) => group.category === 'pantry').items.map((item) => item.name),
    ['Rice', 'Olive Oil'],
  );

  // The list records both source recipes and the matching source type.
  const updated = repo.getList('user-1', list.id);
  assert.equal(updated.sourceType, 'recipes');
  assert.deepEqual(updated.sourceRecipeIds, ['r1', 'r2']);

  // Re-adding a recipe replaces its own lines instead of duplicating them.
  const readded = repo.addRecipe('user-1', list.id, 'r2');
  assert.equal(readded.length, 2);
  const afterReadd = repo.listItems('user-1', list.id);
  assert.equal(afterReadd.length, 5);
  const viewAfter = repo.getListView('user-1', list.id);
  assert.equal(viewAfter.totals.lines, 5);
  assert.equal(viewAfter.items.find((item) => item.normalizedName === 'rice').quantity, 500);
});

test('fractional serving scaling rounds per unit and defaults to recipe servings', (t) => {
  const { db, repo } = makeRepo();
  t.after(() => db.close());

  const list = repo.createList('user-1', { title: 'Scaled' });
  // r2 base servings = 2; asking for 1 halves the quantities.
  const half = repo.addRecipe('user-1', list.id, 'r2', { servings: 1 });
  assert.deepEqual(
    half.map((item) => ({ name: item.name, quantity: item.quantity, unit: item.unit })),
    [
      { name: 'rice', quantity: 50, unit: 'grams' },
      { name: 'Salt', quantity: 0.5, unit: 'tsp' },
    ],
  );

  // No servings option -> base servings stored unchanged.
  const base = repo.addRecipe('user-1', list.id, 'r1');
  const tomatoes = base.find((item) => item.name === 'Tomatoes');
  assert.equal(tomatoes.quantity, 2);

  expectShoppingError(
    () => repo.addRecipe('user-1', list.id, 'r1', { servings: 0 }),
    'INVALID_INPUT',
  );
  expectShoppingError(
    () => repo.addRecipe('user-1', list.id, 'missing-recipe'),
    'RECIPE_NOT_FOUND',
  );
});

test('aggregateShoppingItems merges duplicates only on matching name, unit, category and purchased state', () => {
  const base = {
    listId: 'l1',
    recipeId: null,
    ingredientKey: null,
    densityGPerMl: null,
    purchasedAt: null,
    position: 0,
    createdAt: '2026-12-29T10:00:00.000Z',
  };
  const lines = [
    { ...base, id: 'a', name: '  Olive   Oil ', quantity: 1, unit: 'tbsp', category: 'pantry', isPurchased: false },
    { ...base, id: 'b', name: 'olive oil', quantity: 2, unit: 'tablespoons', category: 'pantry', isPurchased: false, recipeId: 'r1' },
    // Same name but different category stays separate.
    { ...base, id: 'c', name: 'Olive Oil', quantity: 3, unit: 'tbsp', category: 'spices', isPurchased: false },
    // Same name/unit/category but purchased stays separate.
    { ...base, id: 'd', name: 'olive oil', quantity: 4, unit: 'tbsp', category: 'pantry', isPurchased: true },
    // Different unit dimension stays separate.
    { ...base, id: 'e', name: 'Olive Oil', quantity: 5, unit: 'g', category: 'pantry', isPurchased: false },
  ];
  const aggregated = aggregateShoppingItems(lines);
  assert.equal(aggregated.length, 4);
  assert.equal(aggregated[0].quantity, 3);
  assert.deepEqual(aggregated[0].lineIds, ['a', 'b']);
  assert.deepEqual(aggregated[0].recipeIds, ['r1']);
  assert.equal(aggregated[0].isPurchased, false);
  assert.equal(aggregated[1].quantity, 3);
  assert.equal(aggregated[2].isPurchased, true);
  assert.equal(aggregated[2].quantity, 4);
  assert.equal(aggregated[3].quantity, 5);
  // Input is not mutated.
  assert.equal(lines[0].quantity, 1);

  assert.equal(normalizeShoppingName('  Basmati   Rice '), 'basmati rice');
  assert.equal(canonicalShoppingUnit('tablespoons'), 'tbsp');
  assert.equal(canonicalShoppingUnit('grams'), 'g');
  assert.equal(canonicalShoppingUnit('handful'), 'handful');
});

/* -------------------------------------------------------------------------- */
/* Manual items                                                               */
/* -------------------------------------------------------------------------- */

test('manual items persist with free text, quantity and unit', (t) => {
  const { db, repo } = makeRepo();
  t.after(() => db.close());

  const list = repo.createList('user-1', { title: 'Manual list' });
  const basil = repo.addManualItem('user-1', list.id, {
    name: '  Fresh   Basil  ',
    quantity: 1.5,
    unit: 'bunch',
    category: 'Produce',
  });
  assert.deepEqual(
    {
      name: basil.name,
      quantity: basil.quantity,
      unit: basil.unit,
      category: basil.category,
      recipeId: basil.recipeId,
      isPurchased: basil.isPurchased,
    },
    {
      name: 'Fresh Basil',
      quantity: 1.5,
      unit: 'bunch',
      category: 'produce',
      recipeId: null,
      isPurchased: false,
    },
  );

  // Free text with no numeric quantity/unit falls back to 0 / g / other.
  const note = repo.addManualItem('user-1', list.id, { name: 'Ask butcher about lamb' });
  assert.equal(note.quantity, 0);
  assert.equal(note.unit, 'g');
  assert.equal(note.category, 'other');

  // Re-reading through the repository returns the same stored values.
  const raw = repo.listItems('user-1', list.id);
  assert.equal(raw.length, 2);
  assert.equal(raw[0].name, 'Fresh Basil');
  assert.equal(raw[0].quantity, 1.5);
  assert.equal(raw[0].unit, 'bunch');
  assert.equal(raw[0].category, 'produce');

  const view = repo.getListView('user-1', list.id);
  assert.equal(view.items.length, 2);
  const viewBasil = view.items.find((item) => item.name === 'Fresh Basil');
  assert.equal(viewBasil.quantity, 1.5);
  assert.equal(viewBasil.unit, 'bunch');
  assert.deepEqual(viewBasil.lineIds, [basil.id]);

  // Manual entries merge with recipe lines sharing name/unit/category.
  repo.addRecipe('user-1', list.id, 'r2');
  repo.addManualItem('user-1', list.id, { name: 'Salt', quantity: 2, unit: 'tsp', category: 'spices' });
  const merged = repo.getListView('user-1', list.id);
  const salt = merged.items.find((item) => item.normalizedName === 'salt');
  assert.equal(salt.quantity, 3);
  assert.equal(salt.lineCount, 2);

  expectShoppingError(() => repo.addManualItem('user-1', list.id, { name: '   ' }), 'INVALID_INPUT');
  expectShoppingError(
    () => repo.addManualItem('user-1', list.id, { name: 'Flour', quantity: -1 }),
    'INVALID_INPUT',
  );
  expectShoppingError(
    () => repo.addManualItem('user-1', list.id, { name: 'Flour', quantity: Number.NaN }),
    'INVALID_INPUT',
  );
});

/* -------------------------------------------------------------------------- */
/* Remove, mark purchased, clear purchased                                    */
/* -------------------------------------------------------------------------- */

test('removing an item and marking purchased update state; clearing purchased removes only purchased lines', (t) => {
  const { db, repo, setNow } = makeRepo();
  t.after(() => db.close());

  const list = repo.createList('user-1', { title: 'State changes' });
  const stash = repo.addManualItem('user-1', list.id, { name: 'Stash', quantity: 1, unit: 'bag', category: 'pantry' });
  const milkA = repo.addManualItem('user-1', list.id, { name: 'Milk', quantity: 1, unit: 'l', category: 'dairy' });
  const milkB = repo.addManualItem('user-1', list.id, { name: 'milk', quantity: 2, unit: 'litre', category: 'dairy' });
  const eggs = repo.addManualItem('user-1', list.id, { name: 'Eggs', quantity: 6, unit: 'piece', category: 'protein' });

  // Initially the two milk lines aggregate to 3 l.
  let view = repo.getListView('user-1', list.id);
  let milk = view.items.find((item) => item.normalizedName === 'milk');
  assert.equal(milk.quantity, 3);
  assert.equal(milk.lineCount, 2);

  // Remove one raw line: it disappears from storage and from the aggregate.
  assert.equal(repo.removeItem('user-1', list.id, stash.id), true);
  assert.equal(repo.removeItem('user-1', list.id, stash.id), false);
  assert.equal(repo.getItem('user-1', list.id, stash.id), null);
  assert.equal(repo.listItems('user-1', list.id).length, 3);
  view = repo.getListView('user-1', list.id);
  assert.equal(view.items.some((item) => item.name === 'Stash'), false);
  assert.equal(view.totals.lines, 3);

  // Mark one milk line purchased: state and timestamp update.
  setNow('2026-12-29T11:30:00.000Z');
  const purchased = repo.setPurchased('user-1', list.id, milkA.id, true);
  assert.equal(purchased.isPurchased, true);
  assert.equal(purchased.purchasedAt, '2026-12-29T11:30:00.000Z');
  assert.equal(repo.getItem('user-1', list.id, milkA.id).isPurchased, true);

  // Setting the same state again is idempotent and keeps the timestamp.
  setNow('2026-12-29T12:00:00.000Z');
  const repeated = repo.setPurchased('user-1', list.id, milkA.id, true);
  assert.equal(repeated.purchasedAt, '2026-12-29T11:30:00.000Z');

  // Purchased and unpurchased milk stay separate in the aggregated view.
  view = repo.getListView('user-1', list.id);
  const milkEntries = view.items.filter((item) => item.normalizedName === 'milk');
  assert.equal(milkEntries.length, 2);
  assert.equal(milkEntries.find((entry) => entry.isPurchased).quantity, 1);
  assert.equal(milkEntries.find((entry) => !entry.isPurchased).quantity, 2);
  assert.equal(view.totals.purchased, 1);
  assert.equal(view.totals.remaining, 2);

  // Unpurchase restores state and clears the timestamp.
  const unpurchased = repo.setPurchased('user-1', list.id, milkA.id, false);
  assert.equal(unpurchased.isPurchased, false);
  assert.equal(unpurchased.purchasedAt, null);
  assert.equal(repo.getListView('user-1', list.id).items.find((i) => i.normalizedName === 'milk').quantity, 3);

  // Purchase two lines then clear purchased: only those two lines are removed.
  repo.setPurchased('user-1', list.id, milkB.id, true);
  repo.setPurchased('user-1', list.id, eggs.id, true);
  const removed = repo.clearPurchased('user-1', list.id);
  assert.equal(removed, 2);
  const remaining = repo.listItems('user-1', list.id);
  assert.deepEqual(remaining.map((item) => item.id), [milkA.id]);

  view = repo.getListView('user-1', list.id);
  assert.equal(view.totals.lines, 1);
  assert.equal(view.items.length, 1);
  assert.equal(view.items[0].quantity, 1);
  assert.equal(view.items[0].isPurchased, false);

  // Clearing again when nothing is purchased removes nothing.
  assert.equal(repo.clearPurchased('user-1', list.id), 0);

  // Marking a missing item throws ITEM_NOT_FOUND.
  expectShoppingError(
    () => repo.setPurchased('user-1', list.id, stash.id, true),
    'ITEM_NOT_FOUND',
  );
});

/* -------------------------------------------------------------------------- */
/* User scoping                                                               */
/* -------------------------------------------------------------------------- */

test("one user cannot read or mutate another user's list", (t) => {
  const { db, repo } = makeRepo();
  t.after(() => db.close());

  const aliceList = repo.createList('alice', { title: 'Alice groceries' });
  const [aliceItem] = repo.addRecipe('alice', aliceList.id, 'r1');
  const aliceManual = repo.addManualItem('alice', aliceList.id, {
    name: 'Alice secret sauce',
    quantity: 1,
    unit: 'jar',
    category: 'pantry',
  });

  const bobList = repo.createList('bob', { title: 'Bob groceries' });

  // Lists are scoped: Bob sees only his own list.
  assert.deepEqual(repo.listLists('bob').map((list) => list.id), [bobList.id]);
  assert.equal(repo.getList('bob', aliceList.id), null);
  assert.equal(repo.getListView('bob', aliceList.id), null);
  assert.deepEqual(repo.listItems('bob', aliceList.id), []);
  assert.equal(repo.getItem('bob', aliceList.id, aliceItem.id), null);

  // Every mutation fails without touching Alice's data.
  expectShoppingError(() => repo.renameList('bob', aliceList.id, 'Hijacked'), 'LIST_NOT_FOUND');
  expectShoppingError(() => repo.setListStatus('bob', aliceList.id, 'archived'), 'LIST_NOT_FOUND');
  expectShoppingError(
    () => repo.addRecipe('bob', aliceList.id, 'r2'),
    'LIST_NOT_FOUND',
  );
  expectShoppingError(
    () => repo.addManualItem('bob', aliceList.id, { name: 'Injected' }),
    'LIST_NOT_FOUND',
  );
  expectShoppingError(
    () => repo.setPurchased('bob', aliceList.id, aliceItem.id, true),
    'ITEM_NOT_FOUND',
  );
  expectShoppingError(
    () => repo.clearPurchased('bob', aliceList.id),
    'LIST_NOT_FOUND',
  );
  assert.equal(repo.removeItem('bob', aliceList.id, aliceItem.id), false);
  assert.equal(repo.deleteList('bob', aliceList.id), false);

  // Cross-list attempts inside Bob's own list cannot reach Alice's item.
  expectShoppingError(
    () => repo.setPurchased('bob', bobList.id, aliceManual.id, true),
    'ITEM_NOT_FOUND',
  );
  assert.equal(repo.removeItem('bob', bobList.id, aliceManual.id), false);

  // Alice's list is untouched and still readable by Alice.
  const aliceView = repo.getListView('alice', aliceList.id);
  assert.ok(aliceView !== null);
  assert.equal(aliceView.list.title, 'Alice groceries');
  assert.equal(aliceView.list.status, 'active');
  assert.equal(aliceView.totals.lines, 4);
  assert.equal(aliceView.totals.purchased, 0);
  assert.equal(repo.listItems('alice', aliceList.id).length, 4);
  assert.equal(repo.deleteList('bob', bobList.id), true);
  assert.equal(repo.getList('alice', aliceList.id) !== null, true);

  // Anonymous / blank identities are rejected before any query.
  expectShoppingError(() => repo.createList('', { title: 'x' }), 'INVALID_INPUT');
  expectShoppingError(() => repo.listLists('   '), 'INVALID_INPUT');
});

/* -------------------------------------------------------------------------- */
/* List lifecycle and persistence                                             */
/* -------------------------------------------------------------------------- */

test('lists can be listed, renamed, re-statused and deleted with their items', (t) => {
  const { db, repo, advance } = makeRepo();
  t.after(() => db.close());

  const first = repo.createList('user-1', { title: 'First' });
  advance(1000);
  const second = repo.createList('user-1', { title: 'Second' });
  assert.deepEqual(repo.listLists('user-1').map((list) => list.id), [second.id, first.id]);

  advance(1000);
  const renamed = repo.renameList('user-1', first.id, '  Renamed list  ');
  assert.equal(renamed.title, 'Renamed list');
  assert.equal(renamed.updatedAt, '2026-12-29T10:00:02.000Z');
  // Renaming bumps the list to the top of the recent-first listing.
  assert.equal(repo.listLists('user-1')[0].id, first.id);

  const completed = repo.setListStatus('user-1', first.id, 'completed');
  assert.equal(completed.status, 'completed');
  expectShoppingError(() => repo.setListStatus('user-1', first.id, 'bogus'), 'INVALID_INPUT');

  repo.addManualItem('user-1', first.id, { name: 'Milk', quantity: 1, unit: 'l' });
  assert.equal(repo.deleteList('user-1', first.id), true);
  assert.equal(repo.getList('user-1', first.id), null);
  assert.equal(repo.getListView('user-1', first.id), null);
  const orphanLines = db
    .prepare(`SELECT COUNT(*) AS count FROM ${SHOPPING_ITEMS_TABLE} WHERE list_id = ?`)
    .get(first.id);
  assert.equal(Number(orphanLines.count), 0);
  assert.equal(repo.deleteList('user-1', first.id), false);

  expectShoppingError(() => repo.createList('user-1', { title: '  ' }), 'INVALID_INPUT');
  expectShoppingError(
    () => repo.createList('user-1', { title: 'Bad', sourceType: 'magic' }),
    'INVALID_INPUT',
  );
  expectShoppingError(
    () => repo.createList('user-1', { title: 'Bad', servingsMultiplier: 0 }),
    'INVALID_INPUT',
  );
});

test('lists and manual items persist across repository instances on the same database file', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cookella-shopping-'));
  const file = path.join(dir, 'shopping.db');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let firstDb = new DatabaseSync(file);
  let repo = new ShoppingRepository(firstDb, {
    now: () => new Date('2026-12-29T10:00:00.000Z'),
    idFactory: (() => {
      let n = 0;
      return () => `id-${++n}`;
    })(),
    catalog: CATALOG,
  });
  const list = repo.createList('user-1', { title: 'Persistent list' });
  repo.addRecipe('user-1', list.id, 'r2', { servings: 4 });
  const manual = repo.addManualItem('user-1', list.id, {
    name: 'Saffron threads',
    quantity: 0.5,
    unit: 'tsp',
    category: 'spices',
  });
  firstDb.close();

  const secondDb = new DatabaseSync(file);
  t.after(() => secondDb.close());
  repo = new ShoppingRepository(secondDb, { catalog: CATALOG });
  const reread = repo.getListView('user-1', list.id);
  assert.ok(reread !== null);
  assert.equal(reread.list.title, 'Persistent list');
  assert.equal(reread.list.sourceType, 'recipe');
  assert.equal(reread.list.sourceRecipeIds[0], 'r2');
  // r2 base 2 servings scaled to 4: 200 g rice, 2 tsp salt; manual saffron 0.5 tsp.
  const rice = reread.items.find((item) => item.normalizedName === 'rice');
  assert.equal(rice.quantity, 200);
  const saffron = reread.items.find((item) => item.name === 'Saffron threads');
  assert.equal(saffron.quantity, 0.5);
  assert.equal(saffron.unit, 'tsp');
  assert.equal(repo.getItem('user-1', list.id, manual.id).quantity, 0.5);

  // Re-opening the repository is idempotent and keeps rows intact.
  const countRow = secondDb
    .prepare(`SELECT COUNT(*) AS count FROM ${SHOPPING_LISTS_TABLE}`)
    .get();
  assert.equal(Number(countRow.count), 1);
});
