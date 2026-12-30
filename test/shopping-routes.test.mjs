import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import {
  MapShoppingRecipeCatalog,
  ShoppingRepository,
} from '../src/server/repositories/shopping.repository.ts';
import { handleShoppingRequest } from '../src/server/domain/shopping/routes.ts';

const CATALOG = new MapShoppingRecipeCatalog([
  {
    id: 'r1',
    title: 'Herb Stew',
    servings: 4,
    ingredients: [
      { name: 'Tomatoes', quantity: 2, unit: 'piece', category: 'produce' },
      { name: 'Rice', quantity: 200, unit: 'g', category: 'pantry' },
    ],
  },
  {
    id: 'r2',
    title: 'Rice Bowl',
    servings: 2,
    ingredients: [{ name: 'rice', quantity: 100, unit: 'grams', category: 'pantry' }],
  },
]);

function makeDeps() {
  const db = new DatabaseSync(':memory:');
  let nextId = 0;
  const repo = new ShoppingRepository(db, {
    now: () => new Date('2026-12-29T10:00:00.000Z'),
    idFactory: () => `id-${++nextId}`,
    catalog: CATALOG,
  });
  return { db, repo, deps: { repo } };
}

function call(deps, overrides) {
  const response = handleShoppingRequest(
    { method: 'GET', path: '/shopping-lists', userId: 'user-1', ...overrides },
    deps,
  );
  return { ...response, json: (() => { try { return JSON.parse(response.body); } catch { return null; } })() };
}

test('shopping routes reject anonymous callers with 401', (t) => {
  const { db, deps } = makeDeps();
  t.after(() => db.close());

  for (const userId of [undefined, null, '', '   ']) {
    const response = call(deps, { userId, method: 'GET', path: '/shopping-lists' });
    assert.equal(response.status, 401);
    assert.equal(response.json.error.code, 'UNAUTHORIZED');
  }
  const post = call(deps, { userId: null, method: 'POST', path: '/shopping-lists', body: { title: 'x' } });
  assert.equal(post.status, 401);
});

test('shopping routes create lists, add recipe and manual items, and return the aggregated view', (t) => {
  const { db, deps } = makeDeps();
  t.after(() => db.close());

  const created = call(deps, {
    method: 'POST',
    path: '/shopping-lists',
    body: { title: 'Weekend' },
  });
  assert.equal(created.status, 201);
  const listId = created.json.list.id;

  const added = call(deps, {
    method: 'POST',
    path: `/shopping-lists/${listId}/recipes`,
    body: { recipeId: 'r1', servings: 8 },
  });
  assert.equal(added.status, 201);
  assert.equal(added.json.added.length, 2);
  assert.equal(added.json.view.totals.lines, 2);

  const manual = call(deps, {
    method: 'POST',
    path: `/shopping-lists/${listId}/items`,
    body: { name: 'Fresh mint', quantity: 1, unit: 'bunch', category: 'produce' },
  });
  assert.equal(manual.status, 201);
  assert.equal(manual.json.item.name, 'Fresh mint');

  const view = call(deps, { method: 'GET', path: `/en/shopping-lists/${listId}` });
  assert.equal(view.status, 200);
  assert.equal(view.json.list.title, 'Weekend');
  assert.equal(view.json.totals.items, 3);
  assert.deepEqual(
    view.json.groups.map((group) => group.category),
    ['produce', 'pantry'],
  );
  const rice = view.json.items.find((item) => item.normalizedName === 'rice');
  assert.equal(rice.quantity, 400);

  const html = call(deps, {
    method: 'GET',
    path: `/fa/shopping-lists/${listId}`,
    query: new URLSearchParams('format=html'),
  });
  assert.equal(html.status, 200);
  assert.equal(html.headers['content-type'], 'text/html; charset=utf-8');
  assert.match(html.body, /<html lang="fa" dir="rtl">/);
  assert.match(html.body, /<section class="shopping-group"/);
  assert.match(html.body, /type="checkbox"/);

  const lists = call(deps, { method: 'GET', path: '/shopping-lists' });
  assert.equal(lists.json.lists.length, 1);
  assert.equal(lists.json.lists[0].id, listId);
});

test('shopping routes mark purchased, remove items and clear purchased with ownership checks', (t) => {
  const { db, deps } = makeDeps();
  t.after(() => db.close());

  const { json: created } = call(deps, {
    method: 'POST',
    path: '/shopping-lists',
    body: { title: 'Mine' },
  });
  const listId = created.list.id;
  const a = call(deps, {
    method: 'POST',
    path: `/shopping-lists/${listId}/items`,
    body: { name: 'Milk', quantity: 2, unit: 'l', category: 'dairy' },
  }).json.item;
  const b = call(deps, {
    method: 'POST',
    path: `/shopping-lists/${listId}/items`,
    body: { name: 'Bread', quantity: 1, unit: 'piece', category: 'bakery' },
  }).json.item;

  const patched = call(deps, {
    method: 'PATCH',
    path: `/shopping-lists/${listId}/items/${a.id}`,
    body: { purchased: true },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.json.item.isPurchased, true);
  assert.equal(patched.json.view.totals.purchased, 1);

  const invalidPatch = call(deps, {
    method: 'PATCH',
    path: `/shopping-lists/${listId}/items/${b.id}`,
    body: { purchased: 'yes' },
  });
  assert.equal(invalidPatch.status, 400);

  const cleared = call(deps, {
    method: 'POST',
    path: `/shopping-lists/${listId}/clear-purchased`,
  });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.json.removed, 1);
  assert.equal(cleared.json.view.totals.lines, 1);
  assert.equal(cleared.json.view.items[0].name, 'Bread');

  const removed = call(deps, {
    method: 'DELETE',
    path: `/shopping-lists/${listId}/items/${b.id}`,
  });
  assert.equal(removed.status, 200);
  assert.equal(removed.json.removed, true);
  assert.equal(removed.json.view.totals.lines, 0);

  const removedAgain = call(deps, {
    method: 'DELETE',
    path: `/shopping-lists/${listId}/items/${b.id}`,
  });
  assert.equal(removedAgain.status, 404);

  // Another user sees nothing and cannot mutate the list.
  const otherView = call(deps, {
    userId: 'user-2',
    method: 'GET',
    path: `/shopping-lists/${listId}`,
  });
  assert.equal(otherView.status, 404);
  assert.equal(otherView.json.error.code, 'LIST_NOT_FOUND');

  const otherPatch = call(deps, {
    userId: 'user-2',
    method: 'PATCH',
    path: `/shopping-lists/${listId}/items/${a.id}`,
    body: { purchased: false },
  });
  assert.equal(otherPatch.status, 404);
  assert.equal(otherPatch.json.error.code, 'ITEM_NOT_FOUND');

  const otherDelete = call(deps, {
    userId: 'user-2',
    method: 'DELETE',
    path: `/shopping-lists/${listId}`,
  });
  assert.equal(otherDelete.status, 404);

  const otherManual = call(deps, {
    userId: 'user-2',
    method: 'POST',
    path: `/shopping-lists/${listId}/items`,
    body: { name: 'Injected' },
  });
  assert.equal(otherManual.status, 404);

  const otherClear = call(deps, {
    userId: 'user-2',
    method: 'POST',
    path: `/shopping-lists/${listId}/clear-purchased`,
  });
  assert.equal(otherClear.status, 404);

  // The owner's list is still intact.
  const ownerView = call(deps, { method: 'GET', path: `/shopping-lists/${listId}` });
  assert.equal(ownerView.status, 200);
  assert.equal(ownerView.json.list.id, listId);
  assert.equal(ownerView.json.totals.lines, 0);
});

test('shopping routes return 404/405/400 for unknown resources, methods and payloads', (t) => {
  const { db, deps } = makeDeps();
  t.after(() => db.close());

  const unknown = call(deps, { method: 'GET', path: '/shopping-lists/does-not-exist' });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.json.error.code, 'LIST_NOT_FOUND');

  const notRoute = call(deps, { method: 'GET', path: '/something-else' });
  assert.equal(notRoute.status, 404);

  const method = call(deps, { method: 'PUT', path: '/shopping-lists' });
  assert.equal(method.status, 405);
  assert.equal(method.json.error.code, 'METHOD_NOT_ALLOWED');
  assert.equal(method.headers.allow, 'GET, POST');

  const badBody = call(deps, {
    method: 'POST',
    path: '/shopping-lists',
    body: '{not json',
  });
  assert.equal(badBody.status, 400);
  assert.equal(badBody.json.error.code, 'INVALID_INPUT');

  const badRecipe = call(deps, {
    method: 'POST',
    path: '/shopping-lists/nope/recipes',
    body: { recipeId: 'r1' },
  });
  assert.equal(badRecipe.status, 404);

  const created = call(deps, {
    method: 'POST',
    path: '/shopping-lists',
    body: { title: 'Titles' },
  });
  const listId = created.json.list.id;
  const missingRecipe = call(deps, {
    method: 'POST',
    path: `/shopping-lists/${listId}/recipes`,
    body: { recipeId: 'ghost' },
  });
  assert.equal(missingRecipe.status, 404);
  assert.equal(missingRecipe.json.error.code, 'RECIPE_NOT_FOUND');
  const missingItem = call(deps, {
    method: 'PATCH',
    path: `/shopping-lists/${listId}/items/ghost`,
    body: { purchased: true },
  });
  assert.equal(missingItem.status, 404);
  assert.equal(missingItem.json.error.code, 'ITEM_NOT_FOUND');

  const renamed = call(deps, {
    method: 'PATCH',
    path: `/shopping-lists/${listId}`,
    body: { title: 'Renamed', status: 'completed' },
  });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.json.list.title, 'Renamed');
  assert.equal(renamed.json.list.status, 'completed');

  const deleted = call(deps, { method: 'DELETE', path: `/shopping-lists/${listId}` });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.json.deleted, true);
});
