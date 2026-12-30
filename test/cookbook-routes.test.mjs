import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { CookbookRepository } from '../src/server/repositories/cookbook.repository.ts';
import {
  DatabaseRecipeCatalog,
  MapRecipeCatalog,
} from '../src/server/domain/cookbook/catalog.ts';
import {
  CookbookAuthError,
  SESSION_COOKIE_NAME,
  isCookbookAuthError,
  readSessionCookie,
  requireCookbookUser,
  resolveSessionUserId,
} from '../src/server/domain/cookbook/auth.ts';
import {
  handleCookbookRequest,
  parseCookbookPath,
  parseRequestUrl,
} from '../src/server/domain/cookbook/routes.ts';
import { COOKBOOK_STRINGS } from '../src/server/domain/cookbook/strings.ts';
import {
  createSession,
  invalidateSessionsForUser,
} from '../src/server/domain/auth/tokens.ts';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

const CATALOG = new MapRecipeCatalog([
  { id: 'r1', title: 'Ghormeh Sabzi', rating: 4.6, ingredients: ['lamb'], steps: ['Cook.'] },
  { id: 'r2', title: 'Crispy Tahdig', rating: 4.2 },
  { id: 'r3', title: 'Ash Reshteh', rating: null },
]);

function makeDeps() {
  const db = new DatabaseSync(':memory:');
  let tick = 0;
  let nextId = 0;
  const repo = new CookbookRepository(db, {
    now: () => new Date(Date.UTC(2026, 0, 1, 12, 0, tick++)),
    idFactory: () => `id-${++nextId}`,
  });
  return { db, repo, deps: { repo, catalog: CATALOG } };
}

function call(deps, options) {
  const response = handleCookbookRequest(
    { method: 'GET', ...options },
    deps,
  );
  return {
    ...response,
    json() {
      return JSON.parse(response.body);
    },
  };
}

const ALL_COOKBOOK_ROUTES = [
  ['GET', '/cookbook'],
  ['GET', '/en/cookbook'],
  ['GET', '/fa/cookbook'],
  ['GET', '/en/cookbook/favorites'],
  ['GET', '/fa/cookbook/favorites?sort=alphabetical'],
  ['POST', '/en/cookbook/favorites', { recipeId: 'r1' }],
  ['DELETE', '/en/cookbook/favorites/r1'],
  ['GET', '/en/cookbook/collections'],
  ['POST', '/en/cookbook/collections', { name: 'Mine' }],
  ['GET', '/en/cookbook/collections/any-id'],
  ['PATCH', '/en/cookbook/collections/any-id', { name: 'Renamed' }],
  ['DELETE', '/en/cookbook/collections/any-id'],
  ['POST', '/en/cookbook/collections/any-id/items', { recipeId: 'r1' }],
  ['DELETE', '/en/cookbook/collections/any-id/items/r1'],
  ['PUT', '/en/cookbook/collections/any-id/order', { recipeIds: [] }],
  ['GET', '/en/cookbook/notes'],
  ['PUT', '/en/cookbook/notes/r1', { body: 'private' }],
  ['DELETE', '/en/cookbook/notes/r1'],
  ['GET', '/en/cookbook/history'],
  ['POST', '/en/cookbook/history', { recipeId: 'r1' }],
  ['DELETE', '/en/cookbook/history/entry-1'],
  ['GET', '/en/cookbook/saved-ai'],
  ['POST', '/en/cookbook/saved-ai', { generationJobId: 'j1', title: 'AI Dish' }],
  ['DELETE', '/en/cookbook/saved-ai/saved-1'],
  ['GET', '/en/cookbook/export?format=json'],
  ['GET', '/fa/cookbook/export?format=markdown'],
  ['GET', '/en/cookbook/print'],
  ['GET', '/fa/cookbook/print'],
  ['GET', '/en/cookbook/does-not-exist'],
];

/* -------------------------------------------------------------------------- */
/* Authorization                                                              */
/* -------------------------------------------------------------------------- */

test('every cookbook route rejects unauthenticated callers with an authorization error', (t) => {
  const { db, repo, deps } = makeDeps();
  t.after(() => db.close());

  for (const [method, path, body] of ALL_COOKBOOK_ROUTES) {
    for (const userId of [undefined, null, '', '   ']) {
      const response = call(deps, { method, path, userId, body });
      assert.equal(
        response.status,
        401,
        `${method} ${path} with userId=${JSON.stringify(userId)} should be 401`,
      );
      assert.match(response.headers['content-type'], /^application\/json/);
      const payload = JSON.parse(response.body);
      assert.equal(payload.error.code, 'UNAUTHORIZED');
      assert.equal(typeof payload.error.message, 'string');
      assert.ok(payload.error.message.length > 0);
    }
  }

  // Nothing was written by any of the rejected requests.
  assert.equal(repo.countFavorites('user-1'), 0);
  assert.equal(repo.listCollections('user-1').length, 0);
  assert.equal(repo.listNotes('user-1').length, 0);
  assert.equal(repo.listCookingHistory('user-1').length, 0);
  assert.equal(repo.listSavedAiRecipes('user-1').length, 0);
});

test('unauthenticated errors are localized for the requested locale', (t) => {
  const { db, deps } = makeDeps();
  t.after(() => db.close());

  const en = call(deps, { path: '/en/cookbook' });
  assert.equal(en.status, 401);
  assert.equal(en.json().error.message, COOKBOOK_STRINGS.en.unauthorised);

  const fa = call(deps, { path: '/fa/cookbook/print' });
  assert.equal(fa.status, 401);
  assert.equal(fa.json().error.message, COOKBOOK_STRINGS.fa.unauthorised);
  // The Persian message is genuinely Persian text.
  assert.match(fa.json().error.message, /[\u0600-\u06FF]/);
});

test('requireCookbookUser throws a typed 401 authorization error', () => {
  for (const value of [undefined, null, '', '  ', 42, {}]) {
    assert.throws(
      () => requireCookbookUser(value),
      (error) => {
        assert.ok(error instanceof CookbookAuthError);
        assert.equal(isCookbookAuthError(error), true);
        assert.equal(error.code, 'UNAUTHORIZED');
        assert.equal(error.status, 401);
        return true;
      },
    );
  }
  assert.equal(requireCookbookUser('user-1'), 'user-1');
});

test('session tokens resolve to the cookbook user and revoked tokens do not', (t) => {
  const { db } = makeDeps();
  t.after(() => db.close());

  const created = createSession(db, { userId: 'user-7' });
  assert.equal(resolveSessionUserId(db, created.token), 'user-7');

  const header = `theme=dark; ${SESSION_COOKIE_NAME}=${encodeURIComponent(created.token)}; other=1`;
  assert.equal(readSessionCookie(header), created.token);
  assert.equal(readSessionCookie(`theme=dark`), null);
  assert.equal(readSessionCookie(null), null);
  assert.equal(readSessionCookie(undefined), null);

  assert.equal(resolveSessionUserId(db, 'not-a-real-token'), null);
  assert.equal(resolveSessionUserId(db, ''), null);
  assert.equal(resolveSessionUserId(db, null), null);

  invalidateSessionsForUser(db, 'user-7', { reason: 'test' });
  assert.equal(resolveSessionUserId(db, created.token), null);
});

test('a valid session cookie authenticates the route; a bogus cookie does not', (t) => {
  const { db, repo, deps } = makeDeps();
  t.after(() => db.close());

  const created = createSession(db, { userId: 'user-1' });

  const anonymous = call(deps, {
    path: '/en/cookbook',
    userId: resolveSessionUserId(db, 'bogus-token'),
  });
  assert.equal(anonymous.status, 401);

  const userId = resolveSessionUserId(
    db,
    readSessionCookie(`${SESSION_COOKIE_NAME}=${created.token}`),
  );
  assert.equal(userId, 'user-1');
  repo.addFavorite('user-1', 'r1');

  const response = call(deps, { path: '/en/cookbook', userId });
  assert.equal(response.status, 200);
  assert.equal(response.json().userId, 'user-1');
  assert.equal(response.json().favorites.length, 1);
});

/* -------------------------------------------------------------------------- */
/* Authenticated end-to-end flow                                              */
/* -------------------------------------------------------------------------- */

test('authenticated cookbook flow: favourites, collections, notes, history, AI, export and print', (t) => {
  const { db, deps } = makeDeps();
  t.after(() => db.close());
  const userId = 'user-1';

  // Empty overview.
  const initial = call(deps, { path: '/en/cookbook', userId });
  assert.equal(initial.status, 200);
  assert.equal(initial.json().userId, 'user-1');
  assert.equal(initial.json().favorites.length, 0);
  assert.equal(initial.json().sort, 'recently_added');

  // Favourites (JSON-string body is accepted like a raw request body).
  for (const recipeId of ['r2', 'r3', 'r1']) {
    const added = call(deps, {
      method: 'POST',
      path: '/en/cookbook/favorites',
      userId,
      body: JSON.stringify({ recipeId }),
    });
    assert.equal(added.status, 201);
    assert.equal(added.json().favorite.recipeId, recipeId);
  }
  const addedAgain = call(deps, {
    method: 'POST',
    path: '/en/cookbook/favorites',
    userId,
    body: { recipeId: 'r1' },
  });
  assert.equal(addedAgain.status, 201);

  // Sort options through the route.
  const recent = call(deps, { path: '/en/cookbook/favorites?sort=recently_added', userId });
  assert.equal(recent.status, 200);
  assert.equal(recent.json().sort, 'recently_added');
  assert.deepEqual(recent.json().favorites.map((entry) => entry.recipeId), ['r1', 'r3', 'r2']);

  const alpha = call(deps, { path: '/en/cookbook/favorites?sort=alphabetical', userId });
  assert.deepEqual(alpha.json().favorites.map((entry) => entry.recipeId), ['r3', 'r2', 'r1']);
  assert.deepEqual(alpha.json().favorites.map((entry) => entry.title), [
    'Ash Reshteh',
    'Crispy Tahdig',
    'Ghormeh Sabzi',
  ]);

  const rated = call(deps, { path: '/en/cookbook/favorites?sort=rating', userId });
  assert.deepEqual(rated.json().favorites.map((entry) => entry.recipeId), ['r1', 'r2', 'r3']);

  const badSort = call(deps, { path: '/en/cookbook/favorites?sort=weird', userId });
  assert.equal(badSort.status, 400);
  assert.equal(badSort.json().error.code, 'INVALID_SORT');

  // Collections.
  const createdCollection = call(deps, {
    method: 'POST',
    path: '/en/cookbook/collections',
    userId,
    body: { name: 'Weeknight dinners', description: 'Quick meals' },
  });
  assert.equal(createdCollection.status, 201);
  const collectionId = createdCollection.json().collection.id;
  assert.equal(createdCollection.json().collection.name, 'Weeknight dinners');

  const addedItem = call(deps, {
    method: 'POST',
    path: `/en/cookbook/collections/${collectionId}/items`,
    userId,
    body: { recipeId: 'r2' },
  });
  assert.equal(addedItem.status, 201);
  assert.equal(addedItem.json().item.position, 0);

  const addedSecond = call(deps, {
    method: 'POST',
    path: `/en/cookbook/collections/${collectionId}/items`,
    userId,
    body: { recipeId: 'r3' },
  });
  assert.equal(addedSecond.json().item.position, 1);

  const reordered = call(deps, {
    method: 'PUT',
    path: `/en/cookbook/collections/${collectionId}/order`,
    userId,
    body: { recipeIds: ['r3', 'r2'] },
  });
  assert.equal(reordered.status, 200);
  assert.deepEqual(reordered.json().items.map((item) => item.recipeId), ['r3', 'r2']);

  const badReorder = call(deps, {
    method: 'PUT',
    path: `/en/cookbook/collections/${collectionId}/order`,
    userId,
    body: { recipeIds: ['r3'] },
  });
  assert.equal(badReorder.status, 409);
  assert.equal(badReorder.json().error.code, 'INVALID_REORDER');

  const renamed = call(deps, {
    method: 'PATCH',
    path: `/en/cookbook/collections/${collectionId}`,
    userId,
    body: { name: 'Fast dinners', visibility: 'shared' },
  });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.json().collection.name, 'Fast dinners');
  assert.equal(renamed.json().collection.visibility, 'shared');

  const collectionDetail = call(deps, {
    path: `/en/cookbook/collections/${collectionId}`,
    userId,
  });
  assert.equal(collectionDetail.status, 200);
  assert.deepEqual(
    collectionDetail.json().collection.items.map((item) => item.recipe.title),
    ['Ash Reshteh', 'Crispy Tahdig'],
  );

  const collections = call(deps, { path: '/en/cookbook/collections', userId });
  assert.equal(collections.json().collections.length, 1);
  assert.equal(collections.json().collections[0].itemCount, 2);

  // Private note.
  const note = call(deps, {
    method: 'PUT',
    path: '/en/cookbook/notes/r1',
    userId,
    body: { body: 'Simmer for 20 minutes longer.' },
  });
  assert.equal(note.status, 200);
  assert.equal(note.json().note.body, 'Simmer for 20 minutes longer.');

  const notes = call(deps, { path: '/en/cookbook/notes', userId });
  assert.equal(notes.json().notes.length, 1);

  // Cooking history.
  const cooked = call(deps, {
    method: 'POST',
    path: '/en/cookbook/history',
    userId,
    body: { recipeId: 'r1', personalRating: 5, servings: 4, notes: 'Great result.' },
  });
  assert.equal(cooked.status, 201);
  assert.equal(cooked.json().entry.personalRating, 5);
  const historyEntryId = cooked.json().entry.id;

  const history = call(deps, { path: '/en/cookbook/history', userId });
  assert.equal(history.json().history.length, 1);

  // Saved AI recipe.
  const savedAi = call(deps, {
    method: 'POST',
    path: '/en/cookbook/saved-ai',
    userId,
    body: {
      generationJobId: 'job-42',
      title: 'AI Saffron Chicken',
      locale: 'en',
      snapshot: { ingredients: ['chicken', 'saffron'] },
    },
  });
  assert.equal(savedAi.status, 201);
  assert.equal(savedAi.json().savedAiRecipe.aiGenerated, true);
  assert.equal(savedAi.json().savedAiRecipe.title, 'AI Saffron Chicken');

  const savedAiList = call(deps, { path: '/en/cookbook/saved-ai', userId });
  assert.equal(savedAiList.json().savedAiRecipes.length, 1);

  // Export JSON.
  const exportJson = call(deps, { path: '/en/cookbook/export?format=json', userId });
  assert.equal(exportJson.status, 200);
  assert.match(exportJson.headers['content-type'], /^application\/json/);
  assert.equal(
    exportJson.headers['content-disposition'],
    'attachment; filename="cookella-cookbook.json"',
  );
  const exported = JSON.parse(exportJson.body);
  assert.equal(exported.userId, 'user-1');
  assert.deepEqual(exported.favorites.map((entry) => entry.recipe.title).sort(), [
    'Ash Reshteh',
    'Crispy Tahdig',
    'Ghormeh Sabzi',
  ]);
  assert.deepEqual(
    exported.collections[0].items.map((item) => item.recipe.title),
    ['Ash Reshteh', 'Crispy Tahdig'],
  );
  assert.ok(exportJson.body.includes('Simmer for 20 minutes longer.'));

  // Default export format is JSON.
  const exportDefault = call(deps, { path: '/en/cookbook/export', userId });
  assert.equal(exportDefault.status, 200);
  assert.equal(JSON.parse(exportDefault.body).schemaVersion, 1);

  // Export Markdown, Persian.
  const exportMd = call(deps, { path: '/fa/cookbook/export?format=markdown', userId });
  assert.equal(exportMd.status, 200);
  assert.match(exportMd.headers['content-type'], /^text\/markdown; charset=utf-8/);
  assert.equal(
    exportMd.headers['content-disposition'],
    'attachment; filename="cookella-cookbook.md"',
  );
  assert.ok(exportMd.body.includes('# خروجی کتاب آشپزی'));
  for (const title of ['Ghormeh Sabzi', 'Crispy Tahdig', 'Ash Reshteh']) {
    assert.ok(exportMd.body.includes(title), `Markdown export missing ${title}`);
  }
  assert.ok(exportMd.body.includes('Simmer for 20 minutes longer.'));

  const badFormat = call(deps, { path: '/en/cookbook/export?format=pdf', userId });
  assert.equal(badFormat.status, 400);
  assert.equal(badFormat.json().error.code, 'INVALID_FORMAT');

  // Print view.
  const print = call(deps, { path: '/en/cookbook/print', userId });
  assert.equal(print.status, 200);
  assert.match(print.headers['content-type'], /^text\/html; charset=utf-8/);
  assert.match(print.headers['content-security-policy'], /default-src 'none'/);
  assert.match(print.body, /<html lang="en" dir="ltr">/);
  for (const pattern of [/<button/i, /<input/i, /<a\s/i, /<script/i, /https?:\/\//i, /href=/i, /src=/i]) {
    assert.doesNotMatch(print.body, pattern);
  }
  assert.ok(print.body.includes('Ghormeh Sabzi'));
  assert.ok(print.body.includes('Simmer for 20 minutes longer.'));

  const printFa = call(deps, { path: '/fa/cookbook/print', userId });
  assert.equal(printFa.status, 200);
  assert.match(printFa.body, /<html lang="fa" dir="rtl">/);

  // Deleting the history entry works.
  const deletedHistory = call(deps, {
    method: 'DELETE',
    path: `/en/cookbook/history/${historyEntryId}`,
    userId,
  });
  assert.equal(deletedHistory.status, 200);
  assert.equal(deletedHistory.json().removed, true);
});

test('cookbook data is isolated between authenticated users through the routes', (t) => {
  const { db, deps } = makeDeps();
  t.after(() => db.close());

  // user-1 creates a collection, a note, a favourite and a history entry.
  const collection = call(deps, {
    method: 'POST',
    path: '/en/cookbook/collections',
    userId: 'user-1',
    body: { name: 'User One Private Collection' },
  }).json().collection;
  call(deps, {
    method: 'POST',
    path: `/en/cookbook/collections/${collection.id}/items`,
    userId: 'user-1',
    body: { recipeId: 'r1' },
  });
  call(deps, {
    method: 'PUT',
    path: '/en/cookbook/notes/r1',
    userId: 'user-1',
    body: { body: 'USER-ONE-SECRET-NOTE' },
  });
  call(deps, {
    method: 'POST',
    path: '/en/cookbook/favorites',
    userId: 'user-1',
    body: { recipeId: 'r1' },
  });
  call(deps, {
    method: 'POST',
    path: '/en/cookbook/history',
    userId: 'user-1',
    body: { recipeId: 'r1', notes: 'USER-ONE-HISTORY-NOTE' },
  });

  // user-2 sees none of it.
  const overview = call(deps, { path: '/en/cookbook', userId: 'user-2' });
  assert.equal(overview.status, 200);
  assert.equal(overview.json().favorites.length, 0);
  assert.equal(overview.json().collections.length, 0);
  assert.equal(overview.json().notes.length, 0);
  assert.equal(overview.json().cookingHistory.length, 0);

  const otherCollection = call(deps, {
    path: `/en/cookbook/collections/${collection.id}`,
    userId: 'user-2',
  });
  assert.equal(otherCollection.status, 404);

  const otherRename = call(deps, {
    method: 'PATCH',
    path: `/en/cookbook/collections/${collection.id}`,
    userId: 'user-2',
    body: { name: 'Hijacked' },
  });
  assert.equal(otherRename.status, 404);

  const otherAddItem = call(deps, {
    method: 'POST',
    path: `/en/cookbook/collections/${collection.id}/items`,
    userId: 'user-2',
    body: { recipeId: 'r2' },
  });
  assert.equal(otherAddItem.status, 404);

  const otherDelete = call(deps, {
    method: 'DELETE',
    path: `/en/cookbook/collections/${collection.id}`,
    userId: 'user-2',
  });
  assert.equal(otherDelete.status, 404);

  const otherNoteRead = call(deps, { path: '/en/cookbook/notes/r1', userId: 'user-2' });
  assert.equal(otherNoteRead.status, 200);
  assert.equal(otherNoteRead.json().note, null);

  const otherFavoriteDelete = call(deps, {
    method: 'DELETE',
    path: '/en/cookbook/favorites/r1',
    userId: 'user-2',
  });
  assert.equal(otherFavoriteDelete.status, 200);
  assert.equal(otherFavoriteDelete.json().removed, false);

  for (const path of [
    '/en/cookbook/export?format=json',
    '/en/cookbook/export?format=markdown',
    '/en/cookbook/print',
  ]) {
    const response = call(deps, { path, userId: 'user-2' });
    assert.equal(response.status, 200);
    assert.ok(!response.body.includes('USER-ONE-SECRET-NOTE'), `${path} leaked a note`);
    assert.ok(!response.body.includes('User One Private Collection'), `${path} leaked a collection`);
    assert.ok(!response.body.includes('USER-ONE-HISTORY-NOTE'), `${path} leaked history`);
    assert.ok(!response.body.includes('USER-ONE'), `${path} leaked any user-1 content`);
  }

  // user-1 still has everything.
  const ownExport = call(deps, { path: '/en/cookbook/export?format=json', userId: 'user-1' });
  assert.ok(ownExport.body.includes('USER-ONE-SECRET-NOTE'));
  assert.ok(ownExport.body.includes('User One Private Collection'));
});

/* -------------------------------------------------------------------------- */
/* Router details                                                             */
/* -------------------------------------------------------------------------- */

test('method misuse, malformed input and unknown routes return typed errors', (t) => {
  const { db, deps } = makeDeps();
  t.after(() => db.close());
  const userId = 'user-1';

  const wrongMethod = call(deps, { method: 'POST', path: '/en/cookbook/print', userId });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.json().error.code, 'METHOD_NOT_ALLOWED');
  assert.equal(wrongMethod.headers.allow, 'GET');

  const missingRecipe = call(deps, {
    method: 'POST',
    path: '/en/cookbook/favorites',
    userId,
    body: {},
  });
  assert.equal(missingRecipe.status, 400);
  assert.equal(missingRecipe.json().error.code, 'INVALID_INPUT');

  const invalidJsonBody = call(deps, {
    method: 'POST',
    path: '/en/cookbook/favorites',
    userId,
    body: '{not json',
  });
  assert.equal(invalidJsonBody.status, 400);

  const arrayBody = call(deps, {
    method: 'POST',
    path: '/en/cookbook/collections',
    userId,
    body: [],
  });
  assert.equal(arrayBody.status, 400);

  const emptyCollectionName = call(deps, {
    method: 'POST',
    path: '/en/cookbook/collections',
    userId,
    body: { name: '   ' },
  });
  assert.equal(emptyCollectionName.status, 400);

  const badVisibility = call(deps, {
    method: 'POST',
    path: '/en/cookbook/collections',
    userId,
    body: { name: 'Trip', visibility: 'public' },
  });
  assert.equal(badVisibility.status, 400);

  const badRating = call(deps, {
    method: 'POST',
    path: '/en/cookbook/history',
    userId,
    body: { recipeId: 'r1', personalRating: 9 },
  });
  assert.equal(badRating.status, 409);
  assert.equal(badRating.json().error.code, 'INVALID_RATING');

  const unknown = call(deps, { path: '/en/cookbook/unknown', userId });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.json().error.code, 'NOT_FOUND');

  const nonCookbookPath = call(deps, { path: '/en/recipes/r1', userId });
  assert.equal(nonCookbookPath.status, 404);
});

test('path parsing accepts locale prefixes and rejects non-cookbook paths', () => {
  assert.deepEqual(parseCookbookPath('/cookbook'), { locale: 'en', segments: [] });
  assert.deepEqual(parseCookbookPath('/en/cookbook'), { locale: 'en', segments: [] });
  assert.deepEqual(parseCookbookPath('/fa/cookbook/favorites?sort=rating'), {
    locale: 'fa',
    segments: ['favorites'],
  });
  assert.deepEqual(parseCookbookPath('/cookbook/collections/a%20b/items/r1'), {
    locale: 'en',
    segments: ['collections', 'a b', 'items', 'r1'],
  });
  assert.equal(parseCookbookPath('/en/recipes'), null);
  assert.equal(parseCookbookPath('/api/cookbook'), null);
  assert.equal(parseCookbookPath('cookbook'), null);
  assert.equal(parseCookbookPath(''), null);
  assert.equal(parseCookbookPath('/en/cookbook/%E0%A4%A'), null);

  const parsed = parseRequestUrl({ url: 'https://cookella.example/en/cookbook/favorites?sort=rating' });
  assert.equal(parsed.path, '/en/cookbook/favorites');
  assert.equal(parsed.query.get('sort'), 'rating');
});

test('both locales define every cookbook UI string', () => {
  const enKeys = Object.keys(COOKBOOK_STRINGS.en).sort();
  const faKeys = Object.keys(COOKBOOK_STRINGS.fa).sort();
  assert.deepEqual(faKeys, enKeys);
  for (const key of enKeys) {
    assert.equal(typeof COOKBOOK_STRINGS.en[key], 'string');
    assert.equal(typeof COOKBOOK_STRINGS.fa[key], 'string');
    assert.ok(COOKBOOK_STRINGS.en[key].trim().length > 0, `empty en.${key}`);
    assert.ok(COOKBOOK_STRINGS.fa[key].trim().length > 0, `empty fa.${key}`);
  }
  // Localized labels are not just copies of English.
  assert.notEqual(COOKBOOK_STRINGS.fa.cookbookTitle, COOKBOOK_STRINGS.en.cookbookTitle);
  assert.notEqual(COOKBOOK_STRINGS.fa.favorites, COOKBOOK_STRINGS.en.favorites);
});

/* -------------------------------------------------------------------------- */
/* Database recipe catalogue                                                  */
/* -------------------------------------------------------------------------- */

test('DatabaseRecipeCatalog reads localized recipes, ingredients and steps', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());

  // Without any recipe tables the catalogue resolves nothing.
  const emptyCatalog = new DatabaseRecipeCatalog(db);
  assert.equal(emptyCatalog.getRecipe('1', 'en'), null);

  db.exec(`
    CREATE TABLE categories (id INTEGER PRIMARY KEY, name_en TEXT, name_fa TEXT);
    CREATE TABLE recipes (
      id INTEGER PRIMARY KEY, slug TEXT, name_en TEXT, name_fa TEXT,
      description_en TEXT, description_fa TEXT, difficulty TEXT,
      total_minutes INTEGER, servings INTEGER, food_rating_avg REAL,
      food_rating_count INTEGER, category_id INTEGER, deleted_at TEXT
    );
    CREATE TABLE ingredients (
      id INTEGER PRIMARY KEY, recipe_id INTEGER, position INTEGER,
      name_en TEXT, name_fa TEXT
    );
    CREATE TABLE steps (
      id INTEGER PRIMARY KEY, recipe_id INTEGER, position INTEGER,
      instruction_en TEXT, instruction_fa TEXT
    );
    INSERT INTO categories VALUES (1, 'Main dishes', 'غذاهای اصلی');
    INSERT INTO recipes VALUES
      (1, 'ghormeh', 'Ghormeh Sabzi', 'قورمه‌سبزی', 'Herb stew', 'خورش سبزی',
       'medium', 90, 4, 4.5, 12, 1, NULL),
      (2, 'deleted', 'Deleted Dish', 'حذف‌شده', '', '', 'easy', 10, 2, 0, 0, NULL, '2026-01-01T00:00:00.000Z');
    INSERT INTO ingredients VALUES
      (1, 1, 2, 'Kidney beans', 'لوبیا قرمز'),
      (2, 1, 1, 'Lamb', 'گوشت بره'),
      (3, 2, 1, 'Nothing', 'هیچ');
    INSERT INTO steps VALUES
      (1, 1, 2, 'Simmer.', 'بجوشانید.'),
      (2, 1, 1, 'Brown the lamb.', 'گوشت را تفت دهید.');
  `);

  const catalog = new DatabaseRecipeCatalog(db);
  const en = catalog.getRecipe('1', 'en');
  assert.equal(en.title, 'Ghormeh Sabzi');
  assert.equal(en.description, 'Herb stew');
  assert.equal(en.category, 'Main dishes');
  assert.equal(en.rating, 4.5);
  assert.equal(en.ratingCount, 12);
  assert.equal(en.totalTimeMinutes, 90);
  assert.deepEqual(en.ingredients, ['Lamb', 'Kidney beans']);
  assert.deepEqual(en.steps, ['Brown the lamb.', 'Simmer.']);

  const fa = catalog.getRecipe('1', 'fa');
  assert.equal(fa.title, 'قورمه‌سبزی');
  assert.equal(fa.description, 'خورش سبزی');
  assert.equal(fa.category, 'غذاهای اصلی');
  assert.deepEqual(fa.ingredients, ['گوشت بره', 'لوبیا قرمز']);
  assert.deepEqual(fa.steps, ['گوشت را تفت دهید.', 'بجوشانید.']);

  assert.equal(catalog.getRecipe('2', 'en'), null, 'deleted recipes are hidden');
  assert.equal(catalog.getRecipe('999', 'en'), null);
  assert.equal(catalog.getRecipe('1; DROP TABLE recipes', 'en'), null);
  assert.equal(catalog.getRecipe('', 'en'), null);
});
