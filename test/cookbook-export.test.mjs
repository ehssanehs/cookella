import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { CookbookRepository } from '../src/server/repositories/cookbook.repository.ts';
import {
  EMPTY_RECIPE_CATALOG,
  MapRecipeCatalog,
} from '../src/server/domain/cookbook/catalog.ts';
import {
  buildCookbookExport,
  exportContentType,
  exportFileExtension,
  parseExportFormat,
  renderCookbookExport,
  renderCookbookExportJson,
  renderCookbookExportMarkdown,
} from '../src/server/domain/cookbook/export.ts';
import {
  escapeHtml,
  renderCookbookPrintView,
  sanitizePrintText,
} from '../src/server/domain/cookbook/print.ts';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

const CATALOG = new MapRecipeCatalog([
  {
    id: 'r1',
    slug: 'ghormeh-sabzi',
    title: 'Ghormeh Sabzi',
    description: 'Herb stew with lamb and kidney beans.',
    category: 'Main dishes',
    country: 'Iran',
    difficulty: 'medium',
    totalTimeMinutes: 90,
    servings: 4,
    rating: 4.6,
    ratingCount: 120,
    ingredients: ['400 g lamb', '2 cups herbs'],
    steps: ['Brown the lamb.', 'Simmer with herbs.'],
  },
  {
    id: 'r2',
    slug: 'tahdig',
    title: 'Crispy Tahdig',
    description: 'Golden rice crust.',
    category: 'Rice',
    country: 'Iran',
    difficulty: 'easy',
    totalTimeMinutes: 45,
    servings: 4,
    rating: 4.2,
    ratingCount: 64,
    ingredients: ['2 cups rice', '3 tbsp oil'],
    steps: ['Parboil the rice.', 'Crisp the crust.'],
  },
  {
    id: 'r3',
    slug: 'ash-reshteh',
    title: 'Ash Reshteh',
    description: 'Noodle and herb soup.',
    category: 'Soups',
    country: 'Iran',
    difficulty: 'medium',
    totalTimeMinutes: 75,
    servings: 6,
    rating: null,
    ratingCount: 0,
    ingredients: ['200 g noodles'],
    steps: ['Cook the herbs.'],
  },
  {
    id: 'r4',
    slug: 'other-user-recipe',
    title: "Other User's Private Dish",
    rating: 5,
  },
]);

function makeRepo() {
  const db = new DatabaseSync(':memory:');
  let tick = 0;
  let nextId = 0;
  const repo = new CookbookRepository(db, {
    now: () => new Date(Date.UTC(2026, 0, 1, 12, 0, tick++)),
    idFactory: () => `id-${++nextId}`,
  });
  return { db, repo };
}

/**
 * Seeds two users. user-1 owns r1..r3 (r1, r2 favourites; r2, r3 in one
 * collection), one private note on r1, one note on r3, history on r1 and a
 * saved AI recipe. user-2 owns r4 and a secret note on r1.
 */
function seedTwoUsers() {
  const { db, repo } = makeRepo();

  repo.addFavorite('user-1', 'r1');
  repo.addFavorite('user-1', 'r2');
  const collection = repo.createCollection('user-1', {
    name: 'Weeknight dinners',
    description: 'Fast meals after work.',
  });
  repo.addRecipeToCollection('user-1', collection.id, 'r2');
  repo.addRecipeToCollection('user-1', collection.id, 'r3');
  repo.setNote('user-1', 'r1', 'Use fresh limoo omani.');
  repo.setNote('user-1', 'r3', 'Top with kashk and fried mint.');
  repo.markCooked('user-1', 'r1', { personalRating: 5, servings: 4 });
  repo.saveAiGeneratedRecipe('user-1', {
    generationJobId: 'job-1',
    title: 'AI Herb Omelette',
    locale: 'en',
    snapshot: { title: 'AI Herb Omelette' },
  });

  repo.addFavorite('user-2', 'r4');
  const otherCollection = repo.createCollection('user-2', { name: 'User Two List' });
  repo.addRecipeToCollection('user-2', otherCollection.id, 'r4');
  repo.setNote('user-2', 'r1', 'SECRET-USER2-NOTE do not export');
  repo.setNote('user-2', 'r2', 'SECRET-USER2-NOTE-2');
  repo.markCooked('user-2', 'r4', { personalRating: 4 });
  repo.saveAiGeneratedRecipe('user-2', {
    generationJobId: 'job-2',
    title: 'USER2-SAVED-AI-SECRET',
    snapshot: {},
  });

  return { db, repo, collection };
}

function allRecipeIds(doc) {
  const ids = new Set();
  for (const favorite of doc.favorites) ids.add(favorite.recipeId);
  for (const collection of doc.collections) {
    for (const item of collection.items) ids.add(item.recipeId);
  }
  return ids;
}

/* -------------------------------------------------------------------------- */
/* Export builder: JSON and Markdown                                          */
/* -------------------------------------------------------------------------- */

test('export builder produces valid JSON containing every favourited and collected recipe', (t) => {
  const { db, repo } = seedTwoUsers();
  t.after(() => db.close());

  const payload = repo.assembleExportPayload('user-1');
  const doc = buildCookbookExport({ payload, catalog: CATALOG, locale: 'en' });
  const json = renderCookbookExportJson(doc);

  // Valid JSON that round-trips to the structured document.
  const parsed = JSON.parse(json);
  assert.equal(parsed.schemaVersion, 1);
  assert.equal(parsed.userId, 'user-1');
  assert.equal(parsed.locale, 'en');

  // Every favourited recipe (r1, r2) and every collected recipe (r2, r3).
  assert.deepEqual([...allRecipeIds(parsed)].sort(), ['r1', 'r2', 'r3']);
  assert.deepEqual(parsed.totals, {
    favorites: 2,
    collections: 1,
    collectionItems: 2,
    uniqueRecipes: 3,
    notes: 2,
    cookingHistory: 1,
    savedAiRecipes: 1,
  });

  // Titles are resolved from the catalogue for favourites, collection items,
  // notes and history. Favourites are newest first, so r2 precedes r1.
  assert.deepEqual(
    parsed.favorites.map((entry) => entry.recipe.title),
    ['Crispy Tahdig', 'Ghormeh Sabzi'],
  );
  assert.deepEqual(
    parsed.collections[0].items.map((entry) => entry.recipe.title),
    ['Crispy Tahdig', 'Ash Reshteh'],
  );
  const ghormeh = parsed.favorites.find((entry) => entry.recipeId === 'r1');
  assert.equal(ghormeh.recipe.category, 'Main dishes');
  assert.equal(ghormeh.recipe.totalTimeMinutes, 90);
  assert.equal(ghormeh.recipe.rating, 4.6);
  assert.deepEqual(ghormeh.recipe.ingredients, ['400 g lamb', '2 cups herbs']);
  assert.equal(parsed.cookingHistory[0].recipeTitle, 'Ghormeh Sabzi');
  assert.equal(parsed.savedAiRecipes[0].aiGenerated, true);

  for (const title of ['Ghormeh Sabzi', 'Crispy Tahdig', 'Ash Reshteh']) {
    assert.ok(json.includes(title), `JSON should include ${title}`);
  }
});

test('Markdown export contains every favourited and collected recipe with ids and titles', (t) => {
  const { db, repo } = seedTwoUsers();
  t.after(() => db.close());

  const payload = repo.assembleExportPayload('user-1');
  const doc = buildCookbookExport({ payload, catalog: CATALOG, locale: 'en' });
  const markdown = renderCookbookExportMarkdown(doc);

  assert.match(markdown, /^# Cookbook export/m);
  assert.match(markdown, /^## Favorites$/m);
  assert.match(markdown, /^## Collections$/m);
  assert.match(markdown, /^### Weeknight dinners$/m);
  assert.match(markdown, /^## Private notes$/m);

  for (const [id, title] of [
    ['r1', 'Ghormeh Sabzi'],
    ['r2', 'Crispy Tahdig'],
    ['r3', 'Ash Reshteh'],
  ]) {
    assert.ok(markdown.includes(title), `Markdown should include ${title}`);
    assert.ok(markdown.includes(id), `Markdown should include ${id}`);
  }
  assert.ok(markdown.includes('Use fresh limoo omani.'));
  assert.ok(markdown.includes('AI Herb Omelette'));
  assert.ok(markdown.includes('user-1'));
  assert.ok(markdown.endsWith('\n'));

  // renderCookbookExport dispatches on the format.
  assert.equal(renderCookbookExport(doc, 'markdown'), markdown);
  assert.equal(renderCookbookExport(doc, 'json'), renderCookbookExportJson(doc));
});

test('export falls back to the recipe id when the catalogue has no entry', (t) => {
  const { db, repo } = seedTwoUsers();
  t.after(() => db.close());

  const doc = buildCookbookExport({
    payload: repo.assembleExportPayload('user-1'),
    catalog: EMPTY_RECIPE_CATALOG,
    locale: 'en',
  });
  assert.equal(doc.favorites[0].recipe.resolved, false);
  assert.equal(doc.favorites[0].recipe.title, 'Recipe r2');
  assert.equal(doc.favorites[1].recipe.title, 'Recipe r1');
  const markdown = renderCookbookExportMarkdown(doc);
  assert.ok(markdown.includes('r1'));
  assert.ok(markdown.includes('r2'));
  assert.ok(markdown.includes('r3'));

  const json = JSON.parse(renderCookbookExportJson(doc));
  assert.deepEqual([...allRecipeIds(json)].sort(), ['r1', 'r2', 'r3']);
});

test('export timestamp defaults to the payload time and can be pinned explicitly', (t) => {
  const { db, repo } = seedTwoUsers();
  t.after(() => db.close());

  const payload = repo.assembleExportPayload('user-1');
  const first = buildCookbookExport({ payload, catalog: CATALOG });
  assert.equal(first.exportedAt, payload.exportedAt);

  const pinned = buildCookbookExport({
    payload,
    catalog: CATALOG,
    exportedAt: '2026-01-02T00:00:00.000Z',
  });
  assert.equal(pinned.exportedAt, '2026-01-02T00:00:00.000Z');
  assert.equal(pinned.exportedAt, buildCookbookExport({
    payload,
    catalog: CATALOG,
    exportedAt: '2026-01-02T00:00:00.000Z',
  }).exportedAt);
  // Rendering the same document twice is byte-identical.
  assert.equal(renderCookbookExportJson(pinned), renderCookbookExportJson(pinned));
});

/* -------------------------------------------------------------------------- */
/* Private note isolation                                                     */
/* -------------------------------------------------------------------------- */

test('export includes only the requesting user\'s private notes', (t) => {
  const { db, repo } = seedTwoUsers();
  t.after(() => db.close());

  const payload = repo.assembleExportPayload('user-1');
  const doc = buildCookbookExport({ payload, catalog: CATALOG, locale: 'en' });
  const json = renderCookbookExportJson(doc);
  const markdown = renderCookbookExportMarkdown(doc);

  // Own notes are present...
  assert.ok(doc.notes.some((note) => note.body === 'Use fresh limoo omani.'));
  assert.ok(doc.notes.some((note) => note.body === 'Top with kashk and fried mint.'));
  assert.ok(json.includes('Use fresh limoo omani.'));
  assert.ok(markdown.includes('Top with kashk and fried mint.'));
  assert.equal(doc.totals.notes, 2);

  // ...another user's notes never are.
  assert.ok(!json.includes('SECRET-USER2-NOTE'));
  assert.ok(!markdown.includes('SECRET-USER2-NOTE'));
  assert.ok(!json.includes('User Two List'));
  assert.ok(!json.includes('Other User'));
  assert.ok(!json.includes('USER2-SAVED-AI-SECRET'));

  // The other user's export contains their own note and none of user-1's.
  const otherDoc = buildCookbookExport({
    payload: repo.assembleExportPayload('user-2'),
    catalog: CATALOG,
    locale: 'en',
  });
  const otherJson = renderCookbookExportJson(otherDoc);
  const otherMarkdown = renderCookbookExportMarkdown(otherDoc);
  assert.ok(otherJson.includes('SECRET-USER2-NOTE'));
  assert.ok(otherMarkdown.includes('SECRET-USER2-NOTE-2'));
  assert.ok(!otherJson.includes('Use fresh limoo omani.'));
  assert.ok(!otherMarkdown.includes('Top with kashk and fried mint.'));
  assert.equal(otherDoc.totals.notes, 2);
});

test('export builder drops foreign rows even when handed an over-broad payload', (t) => {
  const { db, repo } = seedTwoUsers();
  t.after(() => db.close());

  const payload = repo.assembleExportPayload('user-1');
  const tampered = {
    ...payload,
    favorites: [
      ...payload.favorites,
      { userId: 'user-2', recipeId: 'r4', createdAt: '2026-01-01T00:00:00.000Z' },
    ],
    notes: [
      ...payload.notes,
      {
        userId: 'user-2',
        recipeId: 'r1',
        body: 'SECRET-LEAKED-NOTE',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ],
    collections: [
      ...payload.collections,
      {
        id: 'foreign-collection',
        userId: 'user-2',
        name: 'FOREIGN-COLLECTION',
        description: null,
        visibility: 'private',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        items: [
          {
            collectionId: 'foreign-collection',
            recipeId: 'r4',
            position: 0,
            addedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      },
    ],
    cookingHistory: [
      ...payload.cookingHistory,
      {
        id: 'foreign-history',
        userId: 'user-2',
        recipeId: 'r4',
        cookedAt: '2026-01-01T00:00:00.000Z',
        personalRating: 5,
        servings: 2,
        notes: 'FOREIGN-HISTORY-NOTE',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ],
    savedAiRecipes: [
      ...payload.savedAiRecipes,
      {
        id: 'foreign-ai',
        userId: 'user-2',
        generationJobId: 'foreign-job',
        recipeId: null,
        title: 'FOREIGN-AI-TITLE',
        locale: 'en',
        snapshot: {},
        aiGenerated: true,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ],
  };

  const doc = buildCookbookExport({ payload: tampered, catalog: CATALOG, locale: 'en' });
  const json = renderCookbookExportJson(doc);
  const markdown = renderCookbookExportMarkdown(doc);
  for (const secret of [
    'SECRET-LEAKED-NOTE',
    'FOREIGN-COLLECTION',
    'FOREIGN-HISTORY-NOTE',
    'FOREIGN-AI-TITLE',
    'r4',
  ]) {
    assert.ok(!json.includes(secret), `JSON leaked ${secret}`);
    assert.ok(!markdown.includes(secret), `Markdown leaked ${secret}`);
  }
  assert.equal(doc.favorites.length, 2);
  assert.equal(doc.notes.length, 2);
  assert.equal(doc.collections.length, 1);
  assert.equal(doc.cookingHistory.length, 1);
  assert.equal(doc.savedAiRecipes.length, 1);
  assert.equal(doc.totals.uniqueRecipes, 3);
});

test('export builder rejects a payload without an owning user', (t) => {
  const { db, repo } = seedTwoUsers();
  t.after(() => db.close());
  const payload = repo.assembleExportPayload('user-1');
  assert.throws(
    () => buildCookbookExport({ payload: { ...payload, userId: '' }, catalog: CATALOG }),
    (error) => error.name === 'CookbookAuthError' && error.code === 'UNAUTHORIZED',
  );
});

test('export format helpers parse aliases and report extensions and content types', () => {
  assert.equal(parseExportFormat('json'), 'json');
  assert.equal(parseExportFormat('markdown'), 'markdown');
  assert.equal(parseExportFormat('md'), 'markdown');
  assert.equal(parseExportFormat('pdf'), null);
  assert.equal(parseExportFormat(undefined), null);
  assert.equal(exportFileExtension('json'), 'json');
  assert.equal(exportFileExtension('markdown'), 'md');
  assert.match(exportContentType('json'), /^application\/json/);
  assert.match(exportContentType('markdown'), /^text\/markdown/);
});

/* -------------------------------------------------------------------------- */
/* Print view                                                                 */
/* -------------------------------------------------------------------------- */

const FORBIDDEN_PRINT_PATTERNS = [
  /<a[\s>]/i,
  /<button[\s>]/i,
  /<input[\s>]/i,
  /<select[\s>]/i,
  /<textarea[\s>]/i,
  /<form[\s>]/i,
  /<details[\s>]/i,
  /<summary[\s>]/i,
  /<option[\s>]/i,
  /<script[\s>]/i,
  /<iframe[\s>]/i,
  /<object[\s>]/i,
  /<embed[\s>]/i,
  /<audio[\s>]/i,
  /<video[\s>]/i,
  /<link[\s>]/i,
  /<img[\s>]/i,
  /\bonclick\s*=/i,
  /\bonerror\s*=\s*["']/i,
  /\bcontenteditable\b/i,
  /\btabindex\s*=/i,
  /\brole\s*=\s*["']button["']/i,
  /\bhref\s*=/i,
  /\bsrc\s*=/i,
  /\burl\s*\(/i,
  /https?:\/\//i,
  /\/\//,
];

test('print view is self-contained HTML with no interactive controls or external asset references', (t) => {
  const { db, repo } = seedTwoUsers();
  t.after(() => db.close());

  const doc = buildCookbookExport({
    payload: repo.assembleExportPayload('user-1'),
    catalog: CATALOG,
    locale: 'en',
  });
  const html = renderCookbookPrintView({ document: doc });

  assert.match(html, /^<!DOCTYPE html>\n<html lang="en" dir="ltr">/);
  assert.match(html, /<meta charset="utf-8">/);
  assert.match(html, /<style>/);
  assert.match(html, /<\/html>\s*$/);

  for (const pattern of FORBIDDEN_PRINT_PATTERNS) {
    assert.doesNotMatch(
      html,
      pattern,
      `print view must not match forbidden pattern ${pattern}`,
    );
  }

  // It is a real cookbook print view: every recipe and the owner's notes.
  for (const text of [
    'Ghormeh Sabzi',
    'Crispy Tahdig',
    'Ash Reshteh',
    'Weeknight dinners',
    'Use fresh limoo omani.',
    'Top with kashk and fried mint.',
    'AI Herb Omelette',
    'Favorites',
    'Collections',
    'Cooking history',
    'Saved AI recipes',
  ]) {
    assert.ok(html.includes(text), `print view should include ${text}`);
  }
  // Foreign user data never reaches the print view.
  assert.ok(!html.includes('SECRET-USER2-NOTE'));
  assert.ok(!html.includes('Other User'));
  assert.ok(!html.includes('USER2-SAVED-AI-SECRET'));
});

test('print view switches language and direction for Persian', (t) => {
  const { db, repo } = seedTwoUsers();
  t.after(() => db.close());

  const doc = buildCookbookExport({
    payload: repo.assembleExportPayload('user-1'),
    catalog: CATALOG,
    locale: 'fa',
  });
  const html = renderCookbookPrintView({ document: doc });
  assert.match(html, /<html lang="fa" dir="rtl">/);
  assert.ok(html.includes('کتاب آشپزی من'));
  // No Latin-script control markup sneaks in with the right-to-left layout.
  for (const pattern of FORBIDDEN_PRINT_PATTERNS) {
    assert.doesNotMatch(html, pattern);
  }
});

test('print view escapes untrusted recipe text and neutralises URL schemes', () => {
  const catalog = new MapRecipeCatalog([
    {
      id: 'evil',
      title: '<img src="https://evil.example/x.png" onerror="alert(1)">Evil Dish',
      description:
        'See https://evil.example/recipe and http://other.example for details.',
      ingredients: ['<script>alert(1)</script> 1 cup'],
      steps: ['Click javascript:alert(1) or visit //evil.example/path'],
      rating: 3,
    },
  ]);
  const document = {
    schemaVersion: 1,
    exportedAt: '2026-01-01T00:00:00.000Z',
    userId: 'user-"x"',
    locale: 'en',
    favorites: [
      {
        recipeId: 'evil',
        addedAt: '2026-01-01T00:00:00.000Z',
        recipe: {
          recipeId: 'evil',
          resolved: true,
          title: '<img src="https://evil.example/x.png" onerror="alert(1)">Evil Dish',
          slug: null,
          description:
            'See https://evil.example/recipe and http://other.example for details.',
          category: '<b>Main</b>',
          country: null,
          difficulty: null,
          totalTimeMinutes: 5,
          servings: 2,
          rating: 3,
          ingredients: ['<script>alert(1)</script> 1 cup'],
          steps: ['Click javascript:alert(1) or visit //evil.example/path'],
        },
      },
    ],
    collections: [],
    notes: [
      {
        recipeId: 'evil',
        recipeTitle: 'Evil Dish',
        body: '</p><script>alert("note")</script>',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ],
    cookingHistory: [],
    savedAiRecipes: [],
    totals: {
      favorites: 1,
      collections: 0,
      collectionItems: 0,
      uniqueRecipes: 1,
      notes: 1,
      cookingHistory: 0,
      savedAiRecipes: 0,
    },
  };

  const html = renderCookbookPrintView({ document });
  // In escaped text, "src=" / "onerror=" may appear as literal characters, so
  // the forbidden patterns here are markup and URL shaped.
  const unsafePatterns = [
    /<a[\s>]/i,
    /<button[\s>]/i,
    /<input[\s>]/i,
    /<select[\s>]/i,
    /<textarea[\s>]/i,
    /<form[\s>]/i,
    /<script[\s>]/i,
    /<iframe[\s>]/i,
    /<img[\s>]/i,
    /<link[\s>]/i,
    /<style[^>]*>[^]*?<\/style>[\s\S]*<script/i,
    /\bcontenteditable\b/i,
    /\btabindex\s*=/i,
    /\bonclick\s*=/i,
    /\bonerror\s*=\s*"/i,
    /\bsrc\s*=\s*"/i,
    /\bhref\s*=\s*"/i,
    /\burl\s*\(/i,
    /https?:\/\//i,
    /\/\//,
  ];
  for (const pattern of unsafePatterns) {
    assert.doesNotMatch(
      html,
      pattern,
      `sanitised print view must not match ${pattern}`,
    );
  }
  assert.ok(html.includes('&lt;img src=&quot;'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('&lt;/p&gt;&lt;script&gt;'));
  assert.ok(html.includes('evil.example/recipe'));
});

test('print view handles an empty cookbook with localized empty-state messages', () => {
  const document = {
    schemaVersion: 1,
    exportedAt: '2026-01-01T00:00:00.000Z',
    userId: 'new-user',
    locale: 'en',
    favorites: [],
    collections: [],
    notes: [],
    cookingHistory: [],
    savedAiRecipes: [],
    totals: {
      favorites: 0,
      collections: 0,
      collectionItems: 0,
      uniqueRecipes: 0,
      notes: 0,
      cookingHistory: 0,
      savedAiRecipes: 0,
    },
  };
  const html = renderCookbookPrintView({ document });
  assert.ok(html.includes('No favorite recipes yet.'));
  assert.ok(html.includes('No collections yet.'));
  assert.ok(html.includes('No private notes yet.'));
  assert.ok(html.includes('No cooking history yet.'));
  assert.ok(html.includes('No saved AI recipes yet.'));
});

test('HTML escaping helpers handle special characters', () => {
  assert.equal(escapeHtml('<a href="x">&\'</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;');
  assert.equal(escapeHtml(null), '');
  const sanitized = sanitizePrintText('visit https://a.example and javascript:alert(1)');
  assert.ok(!sanitized.includes('https://'));
  assert.ok(!sanitized.includes('javascript:'));
});
