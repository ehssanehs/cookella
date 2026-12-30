/**
 * Tests for the food category discovery pages:
 *  - page data-loading service (`src/server/domain/discovery/category-pages.ts`)
 *  - category listing/sorting in `recipe-discovery.repository.ts`
 *  - bilingual dictionary additions and empty states
 *  - source-level guarantees for the App Router pages
 *
 * Fixtures come from the project's own seed script (`runSeed`) on a fresh
 * temporary SQLite file, so the tests exercise the same bilingual catalogue a
 * real installation starts with. Additional rows are inserted for zero-recipe,
 * tie-break and cross-link cases.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { runSeed } from '../scripts/seed.ts';
import {
  RELATED_CATEGORIES_LIMIT,
  buildCategoriesIndexHref,
  buildCategoryHref,
  isCategoryNotFound,
  loadCategoriesPageData,
  loadCategoryPageData,
  parseCategorySort,
} from '../src/server/domain/discovery/category-pages.ts';
import {
  DISCOVERY_DICTIONARY,
  getDiscoveryStrings,
} from '../src/server/domain/discovery/dictionary.ts';
import { getDirection } from '../src/server/i18n/locale.ts';
import {
  CATEGORY_SORTS,
  DEFAULT_CATEGORY_SORT,
  RecipeDiscoveryRepository,
  normalizeCategorySort,
} from '../src/server/repositories/recipe-discovery.repository.ts';
import { TaxonomyRepository } from '../src/server/repositories/taxonomy.repository.ts';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function seededDatabase(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cookella-categories-'));
  const dbPath = path.join(root, 'cookella.db');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  runSeed({ dbPath });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  t.after(() => db.close());
  return { db, dbPath };
}

function categoryId(db, slug) {
  const row = db.prepare('SELECT id FROM categories WHERE slug = ?').get(slug);
  assert.ok(row, `category ${slug} must exist`);
  return Number(row.id);
}

function insertCategory(db, { slug, nameEn, nameFa, parentSlug = null, sortOrder = 50, isActive = 1 }) {
  const parentId = parentSlug === null ? null : categoryId(db, parentSlug);
  db.prepare(
    `INSERT INTO categories
       (slug, name_en, name_fa, description_en, description_fa, icon,
        parent_id, is_active, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    slug,
    nameEn,
    nameFa,
    `${nameEn} description`,
    `توضیح ${nameFa}`,
    null,
    parentId,
    isActive,
    sortOrder,
  );
  return categoryId(db, slug);
}

function insertRecipe(db, overrides) {
  const row = {
    slug: overrides.slug,
    category_id: overrides.categoryId ?? null,
    country_id: overrides.countryId ?? null,
    name_en: overrides.nameEn ?? overrides.slug,
    name_fa: overrides.nameFa ?? `غذای ${overrides.slug}`,
    status: overrides.status ?? 'published',
    deleted_at: overrides.deletedAt ?? null,
    total_minutes: overrides.totalMinutes ?? 30,
    food_rating_avg: overrides.rating ?? 4,
    food_rating_count: overrides.ratingCount ?? 0,
    published_at: overrides.publishedAt ?? '2026-04-01T08:00:00.000Z',
  };
  const info = db
    .prepare(
      `INSERT INTO recipes
         (slug, category_id, country_id, name_en, name_fa, status, deleted_at,
          total_minutes, food_rating_avg, food_rating_count, published_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.slug,
      row.category_id,
      row.country_id,
      row.name_en,
      row.name_fa,
      row.status,
      row.deleted_at,
      row.total_minutes,
      row.food_rating_avg,
      row.food_rating_count,
      row.published_at,
    );
  return Number(info.lastInsertRowid);
}

const slugs = (page) => page.rows.map((recipe) => recipe.slug);

const PAGE_FILES = {
  categories: new URL('../src/app/[locale]/categories/page.tsx', import.meta.url),
  category: new URL(
    '../src/app/[locale]/categories/[slug]/page.tsx',
    import.meta.url,
  ),
};

const SERVICE_FILE = new URL(
  '../src/server/domain/discovery/category-pages.ts',
  import.meta.url,
);

const SQL_PATTERNS = [
  /\bSELECT\b/i,
  /\bINSERT\s+INTO\b/i,
  /\bUPDATE\s+\w+\s+SET\b/i,
  /\bDELETE\s+FROM\b/i,
  /\.prepare\s*\(/,
  /\.exec\s*\(/,
  /new\s+DatabaseSync/,
  /node:sqlite/,
];

function read(url) {
  return readFileSync(url, 'utf8');
}

/* -------------------------------------------------------------------------- */
/* Dictionary                                                                 */
/* -------------------------------------------------------------------------- */

test('category dictionary keys exist in both locales with translated text', () => {
  const keys = [
    'discovery.categoriesLink',
    'categories.title',
    'categories.subtitle',
    'categories.empty',
    'categories.total',
    'categories.view',
    'categories.recipeCount',
    'categories.subcategoryCount',
    'category.back',
    'category.recipesHeading',
    'category.recipesEmpty',
    'category.relatedCategories',
    'category.relatedCategoriesEmpty',
    'category.relatedCountries',
    'category.relatedCountriesEmpty',
    'category.sortLabel',
    'category.sort.newest',
    'category.sort.rating',
    'category.sort.time',
    'category.subcategoriesHeading',
    'category.parentLabel',
    'category.relation.parent',
    'category.relation.child',
    'category.relation.sibling',
  ];
  for (const key of keys) {
    const en = DISCOVERY_DICTIONARY.en[key];
    const fa = DISCOVERY_DICTIONARY.fa[key];
    assert.equal(typeof en, 'string', `en ${key}`);
    assert.equal(typeof fa, 'string', `fa ${key}`);
    assert.ok(en.trim() !== '', `en ${key} must not be empty`);
    assert.ok(/[\u0600-\u06FF]/.test(fa), `fa ${key} must be Persian`);
    assert.notEqual(en, fa, `fa ${key} must be translated`);
  }
  assert.equal(getDiscoveryStrings('fa')['categories.title'], DISCOVERY_DICTIONARY.fa['categories.title']);
  assert.equal(getDirection('fa'), 'rtl');
});

/* -------------------------------------------------------------------------- */
/* Index payload                                                              */
/* -------------------------------------------------------------------------- */

test('categories index payload is localized in en and fa with descriptions and recipe counts', (t) => {
  const { db } = seededDatabase(t);

  const en = loadCategoriesPageData(db, { locale: 'en', pageSize: 50 });
  const fa = loadCategoriesPageData(db, { locale: 'fa', pageSize: 50 });

  assert.equal(en.status, 'ok');
  assert.equal(en.kind, 'categories');
  assert.equal(en.locale, 'en');
  assert.equal(en.direction, 'ltr');
  assert.equal(fa.status, 'ok');
  assert.equal(fa.locale, 'fa');
  assert.equal(fa.direction, 'rtl');

  assert.equal(en.totalCategories, 9);
  assert.equal(fa.totalCategories, 9);
  assert.equal(en.categories.total, 9);
  assert.equal(fa.categories.total, 9);
  assert.equal(en.categories.rows.length, 9);
  assert.equal(fa.categories.rows.length, 9);
  assert.equal(en.totalRecipes, 26);
  assert.equal(fa.totalRecipes, 26);

  const breakfastEn = en.categories.rows.find((row) => row.slug === 'breakfast');
  const breakfastFa = fa.categories.rows.find((row) => row.slug === 'breakfast');
  assert.equal(breakfastEn.name, 'Breakfast');
  assert.equal(breakfastFa.name, 'صبحانه');
  assert.match(breakfastEn.description, /morning dishes/);
  assert.match(breakfastFa.description, /[\u0600-\u06FF]/);
  assert.equal(breakfastEn.recipeCount, 3);
  assert.equal(breakfastFa.recipeCount, 3);

  const mainsEn = en.categories.rows.find((row) => row.slug === 'main-courses');
  const mainsFa = fa.categories.rows.find((row) => row.slug === 'main-courses');
  assert.equal(mainsEn.name, 'Main Courses');
  assert.equal(mainsFa.name, 'غذای اصلی');
  assert.match(mainsEn.description, /Hearty centrepieces/);
  assert.match(mainsFa.description, /غذاهای اصلی/);
  assert.equal(mainsEn.recipeCount, 8);
  assert.equal(mainsFa.recipeCount, 8);

  // Every category row carries localized name, description and count in both locales.
  for (const row of en.categories.rows) {
    assert.ok(row.name.trim() !== '');
    assert.ok(typeof row.description === 'string' && row.description.trim() !== '');
    assert.equal(typeof row.recipeCount, 'number');
  }
  for (const row of fa.categories.rows) {
    assert.match(row.name, /[\u0600-\u06FF]/);
    assert.match(row.description, /[\u0600-\u06FF]/);
    assert.equal(typeof row.recipeCount, 'number');
  }
  // Listing order follows sort_order then id.
  assert.deepEqual(
    en.categories.rows.map((row) => row.slug),
    ['breakfast', 'appetizers', 'main-courses', 'soups', 'salads', 'sides', 'breads', 'desserts', 'drinks'],
  );
  assert.equal(en.pagination.previousHref, null);
  assert.equal(en.pagination.nextHref, null);
});

test('categories index pagination metadata and previous/next links are computed', (t) => {
  const { db } = seededDatabase(t);

  const first = loadCategoriesPageData(db, { locale: 'en', page: 1, pageSize: 4 });
  assert.equal(first.totalCategories, 9);
  assert.equal(first.categories.page, 1);
  assert.equal(first.categories.pageSize, 4);
  assert.equal(first.categories.totalPages, 3);
  assert.equal(first.categories.rows.length, 4);
  assert.equal(first.pagination.page, 1);
  assert.equal(first.pagination.total, 9);
  assert.equal(first.pagination.totalPages, 3);
  assert.equal(first.pagination.hasPreviousPage, false);
  assert.equal(first.pagination.hasNextPage, true);
  assert.equal(first.pagination.previousHref, null);
  assert.equal(first.pagination.nextHref, '/en/categories?page=2');

  const second = loadCategoriesPageData(db, { locale: 'fa', page: 2, pageSize: 4 });
  assert.equal(second.categories.rows.length, 4);
  assert.equal(second.pagination.hasPreviousPage, true);
  assert.equal(second.pagination.hasNextPage, true);
  assert.equal(second.pagination.previousHref, '/fa/categories');
  assert.equal(second.pagination.nextHref, '/fa/categories?page=3');

  const third = loadCategoriesPageData(db, { locale: 'en', page: 3, pageSize: 4 });
  assert.equal(third.categories.rows.length, 1);
  assert.equal(third.pagination.hasPreviousPage, true);
  assert.equal(third.pagination.hasNextPage, false);
  assert.equal(third.pagination.previousHref, '/en/categories?page=2');
  assert.equal(third.pagination.nextHref, null);

  const beyond = loadCategoriesPageData(db, { locale: 'en', page: 9, pageSize: 4 });
  assert.equal(beyond.categories.total, 9);
  assert.equal(beyond.categories.rows.length, 0);
  assert.equal(beyond.pagination.hasNextPage, false);
  assert.equal(beyond.pagination.nextHref, null);
  assert.equal(beyond.pagination.previousHref, '/en/categories?page=8');

  // All pages together cover every category exactly once.
  const seen = new Set();
  for (const page of [1, 2, 3]) {
    for (const row of loadCategoriesPageData(db, { locale: 'en', page, pageSize: 4 }).categories.rows) {
      seen.add(row.id);
    }
  }
  assert.equal(seen.size, 9);

  assert.equal(buildCategoriesIndexHref('en', 1), '/en/categories');
  assert.equal(buildCategoriesIndexHref('fa', 3), '/fa/categories?page=3');
});

/* -------------------------------------------------------------------------- */
/* Detail payload and sorting                                                 */
/* -------------------------------------------------------------------------- */

test('category page payload is localized in en and fa', (t) => {
  const { db } = seededDatabase(t);

  const en = loadCategoryPageData(db, 'main-courses', { locale: 'en', pageSize: 50 });
  const fa = loadCategoryPageData(db, 'main-courses', { locale: 'fa', pageSize: 50 });

  assert.equal(en.status, 'ok');
  assert.equal(en.kind, 'category');
  assert.equal(en.locale, 'en');
  assert.equal(en.direction, 'ltr');
  assert.equal(fa.status, 'ok');
  assert.equal(fa.locale, 'fa');
  assert.equal(fa.direction, 'rtl');

  assert.equal(en.category.slug, 'main-courses');
  assert.equal(en.category.name, 'Main Courses');
  assert.equal(fa.category.name, 'غذای اصلی');
  assert.match(en.description, /Hearty centrepieces/);
  assert.match(fa.description, /غذاهای اصلی/);
  assert.equal(en.category.recipeCount, 8);
  assert.equal(en.recipes.total, 8);
  assert.equal(fa.recipes.total, 8);
  assert.equal(en.recipes.rows.length, 8);
  assert.equal(en.emptyState, null);

  const enBySlug = new Map(en.recipes.rows.map((recipe) => [recipe.slug, recipe]));
  const faBySlug = new Map(fa.recipes.rows.map((recipe) => [recipe.slug, recipe]));
  assert.equal(enBySlug.get('ghormeh-sabzi').name, 'Ghormeh Sabzi (Persian Herb Stew)');
  assert.equal(faBySlug.get('ghormeh-sabzi').name, 'قورمه‌سبزی');
  assert.match(faBySlug.get('ghormeh-sabzi').description, /خورش سنتی ایرانی/);
  assert.ok(fa.recipes.rows.every((recipe) => /[\u0600-\u06FF]/.test(recipe.name)));
  assert.ok(en.recipes.rows.every((recipe) => recipe.category.slug === 'main-courses'));
  assert.ok(fa.recipes.rows.every((recipe) => recipe.category.name === 'غذای اصلی'));
});

test('sort options newest, rating and time produce deterministic ordered results', (t) => {
  const { db } = seededDatabase(t);

  const newest = loadCategoryPageData(db, 'main-courses', { locale: 'en', sort: 'newest', pageSize: 50 });
  const rating = loadCategoryPageData(db, 'main-courses', { locale: 'en', sort: 'rating', pageSize: 50 });
  const time = loadCategoryPageData(db, 'main-courses', { locale: 'en', sort: 'time', pageSize: 50 });

  assert.equal(newest.sort, 'newest');
  assert.equal(rating.sort, 'rating');
  assert.equal(time.sort, 'time');

  const expectedNewest = [
    'chicken-katsu-curry',
    'palak-paneer',
    'risotto-alla-milanese',
    'fesenjan',
    'chicken-tikka-masala',
    'margherita-pizza',
    'spaghetti-carbonara',
    'ghormeh-sabzi',
  ];
  const expectedRating = [
    'spaghetti-carbonara',
    'ghormeh-sabzi',
    'chicken-katsu-curry',
    'margherita-pizza',
    'palak-paneer',
    'fesenjan',
    'chicken-tikka-masala',
    'risotto-alla-milanese',
  ];
  const expectedTime = [
    'spaghetti-carbonara',
    'risotto-alla-milanese',
    'palak-paneer',
    'margherita-pizza',
    'chicken-katsu-curry',
    'chicken-tikka-masala',
    'fesenjan',
    'ghormeh-sabzi',
  ];
  assert.deepEqual(slugs(newest.recipes), expectedNewest);
  assert.deepEqual(slugs(rating.recipes), expectedRating);
  assert.deepEqual(slugs(time.recipes), expectedTime);

  // Monotonic properties backing each order.
  const published = newest.recipes.rows.map((recipe) => Date.parse(
    db.prepare('SELECT published_at FROM recipes WHERE slug = ?').get(recipe.slug).published_at,
  ));
  for (let i = 1; i < published.length; i += 1) {
    assert.ok(published[i - 1] >= published[i], 'newest must be non-increasing by publication date');
  }
  const ratings = rating.recipes.rows.map((recipe) => recipe.foodRating);
  for (let i = 1; i < ratings.length; i += 1) {
    assert.ok(ratings[i - 1] >= ratings[i], 'rating must be non-increasing');
  }
  const minutes = time.recipes.rows.map((recipe) => recipe.totalMinutes);
  for (let i = 1; i < minutes.length; i += 1) {
    assert.ok(minutes[i - 1] <= minutes[i], 'time must be non-decreasing');
  }

  // Repeating each request yields the exact same order.
  assert.deepEqual(
    slugs(loadCategoryPageData(db, 'main-courses', { locale: 'en', sort: 'newest', pageSize: 50 }).recipes),
    expectedNewest,
  );
  assert.deepEqual(
    slugs(loadCategoryPageData(db, 'main-courses', { locale: 'fa', sort: 'rating', pageSize: 50 }).recipes),
    expectedRating,
  );

  // Default and unknown sort values fall back to newest.
  assert.deepEqual(slugs(loadCategoryPageData(db, 'main-courses', { locale: 'en', pageSize: 50 }).recipes), expectedNewest);
  assert.deepEqual(slugs(loadCategoryPageData(db, 'main-courses', { locale: 'en', sort: 'bogus', pageSize: 50 }).recipes), expectedNewest);
  assert.equal(loadCategoryPageData(db, 'main-courses', { locale: 'en', sort: 'bogus' }).sort, 'newest');

  // Sort options payload: localized labels, hrefs and active flag.
  assert.deepEqual(
    newest.sortOptions.map((option) => option.value),
    ['newest', 'rating', 'time'],
  );
  assert.deepEqual(
    rating.sortOptions.map((option) => option.active),
    [false, true, false],
  );
  assert.equal(newest.sortOptions[0].href, '/en/categories/main-courses');
  assert.equal(newest.sortOptions[1].href, '/en/categories/main-courses?sort=rating');
  assert.equal(newest.sortOptions[2].href, '/en/categories/main-courses?sort=time');
  assert.equal(newest.sortOptions[0].label, DISCOVERY_DICTIONARY.en['category.sort.newest']);
  const faRating = loadCategoryPageData(db, 'main-courses', { locale: 'fa', sort: 'rating' });
  assert.equal(faRating.sortOptions[1].label, DISCOVERY_DICTIONARY.fa['category.sort.rating']);
  assert.match(faRating.sortOptions[1].label, /[\u0600-\u06FF]/);
});

test('sort tie-breakers are deterministic and unpublished recipes are excluded', (t) => {
  const { db } = seededDatabase(t);
  const catId = insertCategory(db, {
    slug: 'test-ties',
    nameEn: 'Test Ties',
    nameFa: 'آزمون تساوی',
    sortOrder: 60,
  });
  const common = {
    categoryId: catId,
    publishedAt: '2026-04-01T08:00:00.000Z',
    rating: 4.2,
    ratingCount: 7,
    totalMinutes: 30,
  };
  const ids = [
    insertRecipe(db, { ...common, slug: 'tie-c' }),
    insertRecipe(db, { ...common, slug: 'tie-a' }),
    insertRecipe(db, { ...common, slug: 'tie-d' }),
    insertRecipe(db, { ...common, slug: 'tie-b' }),
  ];
  // Draft and soft-deleted recipes must never appear in the listing.
  insertRecipe(db, { ...common, slug: 'tie-draft', status: 'draft' });
  insertRecipe(db, { ...common, slug: 'tie-deleted', deletedAt: '2026-04-02T00:00:00.000Z' });

  const expected = ['tie-c', 'tie-a', 'tie-d', 'tie-b'];
  for (const sort of ['newest', 'rating', 'time']) {
    const page = loadCategoryPageData(db, 'test-ties', { locale: 'en', sort, pageSize: 50 });
    assert.equal(page.status, 'ok');
    assert.equal(page.recipes.total, 4);
    assert.deepEqual(slugs(page.recipes), expected, `tie order for ${sort}`);
    assert.deepEqual(
      page.recipes.rows.map((recipe) => recipe.id),
      ids,
      `ids ascending for ${sort}`,
    );
  }

  // Pagination slices the deterministic order without overlap.
  const p1 = loadCategoryPageData(db, 'test-ties', { locale: 'en', sort: 'time', page: 1, pageSize: 2 });
  const p2 = loadCategoryPageData(db, 'test-ties', { locale: 'en', sort: 'time', page: 2, pageSize: 2 });
  assert.deepEqual(slugs(p1.recipes), ['tie-c', 'tie-a']);
  assert.deepEqual(slugs(p2.recipes), ['tie-d', 'tie-b']);

  assert.deepEqual([...CATEGORY_SORTS], ['newest', 'rating', 'time']);
  assert.equal(DEFAULT_CATEGORY_SORT, 'newest');
  assert.equal(normalizeCategorySort('rating'), 'rating');
  assert.equal(normalizeCategorySort('TIME'), 'newest');
  assert.equal(normalizeCategorySort(undefined), 'newest');
  assert.equal(parseCategorySort('time'), 'time');
  assert.equal(parseCategorySort(['rating', 'time']), 'rating');
  assert.equal(parseCategorySort('nonsense'), 'newest');
  assert.equal(parseCategorySort(undefined), 'newest');
});

/* -------------------------------------------------------------------------- */
/* Detail pagination                                                          */
/* -------------------------------------------------------------------------- */

test('category recipe pagination metadata and prev/next links preserve the sort', (t) => {
  const { db } = seededDatabase(t);

  const first = loadCategoryPageData(db, 'main-courses', {
    locale: 'en',
    sort: 'newest',
    page: 1,
    pageSize: 2,
  });
  assert.equal(first.recipes.total, 8);
  assert.equal(first.recipes.page, 1);
  assert.equal(first.recipes.pageSize, 2);
  assert.equal(first.recipes.totalPages, 4);
  assert.equal(first.recipes.rows.length, 2);
  assert.equal(first.pagination.page, 1);
  assert.equal(first.pagination.total, 8);
  assert.equal(first.pagination.totalPages, 4);
  assert.equal(first.pagination.hasPreviousPage, false);
  assert.equal(first.pagination.hasNextPage, true);
  assert.equal(first.pagination.previousHref, null);
  assert.equal(first.pagination.nextHref, '/en/categories/main-courses?page=2');
  assert.deepEqual(slugs(first.recipes), ['chicken-katsu-curry', 'palak-paneer']);

  const second = loadCategoryPageData(db, 'main-courses', {
    locale: 'fa',
    sort: 'rating',
    page: 2,
    pageSize: 2,
  });
  assert.equal(second.recipes.rows.length, 2);
  assert.equal(second.pagination.hasPreviousPage, true);
  assert.equal(second.pagination.hasNextPage, true);
  assert.equal(second.pagination.previousHref, '/fa/categories/main-courses?sort=rating');
  assert.equal(second.pagination.nextHref, '/fa/categories/main-courses?sort=rating&page=3');
  assert.deepEqual(slugs(second.recipes), ['chicken-katsu-curry', 'margherita-pizza']);

  const last = loadCategoryPageData(db, 'main-courses', {
    locale: 'en',
    sort: 'newest',
    page: 4,
    pageSize: 2,
  });
  assert.equal(last.recipes.rows.length, 2);
  assert.equal(last.pagination.hasPreviousPage, true);
  assert.equal(last.pagination.hasNextPage, false);
  assert.equal(last.pagination.previousHref, '/en/categories/main-courses?page=3');
  assert.equal(last.pagination.nextHref, null);

  const beyond = loadCategoryPageData(db, 'main-courses', {
    locale: 'en',
    sort: 'time',
    page: 9,
    pageSize: 2,
  });
  assert.equal(beyond.status, 'ok');
  assert.equal(beyond.recipes.total, 8);
  assert.equal(beyond.recipes.rows.length, 0);
  assert.equal(beyond.recipes.totalPages, 4);
  assert.equal(beyond.pagination.hasNextPage, false);
  assert.equal(beyond.pagination.nextHref, null);
  assert.equal(beyond.pagination.previousHref, '/en/categories/main-courses?sort=time&page=8');

  // Pages partition the full ordered list.
  const collected = [];
  for (let page = 1; page <= 4; page += 1) {
    collected.push(
      ...slugs(
        loadCategoryPageData(db, 'main-courses', { locale: 'en', sort: 'time', page, pageSize: 2 }).recipes,
      ),
    );
  }
  assert.deepEqual(collected, [
    'spaghetti-carbonara',
    'risotto-alla-milanese',
    'palak-paneer',
    'margherita-pizza',
    'chicken-katsu-curry',
    'chicken-tikka-masala',
    'fesenjan',
    'ghormeh-sabzi',
  ]);

  assert.equal(buildCategoryHref('en', 'main-courses'), '/en/categories/main-courses');
  assert.equal(buildCategoryHref('en', 'main-courses', { sort: 'newest', page: 1 }), '/en/categories/main-courses');
  assert.equal(buildCategoryHref('en', 'main-courses', { sort: 'rating' }), '/en/categories/main-courses?sort=rating');
  assert.equal(buildCategoryHref('fa', 'main-courses', { sort: 'time', page: 3 }), '/fa/categories/main-courses?sort=time&page=3');
  assert.equal(buildCategoryHref('en', 'main-courses', { page: 2 }), '/en/categories/main-courses?page=2');
});

/* -------------------------------------------------------------------------- */
/* Empty state                                                                */
/* -------------------------------------------------------------------------- */

test('a category with zero recipes returns an informative empty-state payload instead of an error', (t) => {
  const { db } = seededDatabase(t);
  insertCategory(db, {
    slug: 'empty-kitchen',
    nameEn: 'Empty Kitchen',
    nameFa: 'آشپزخانه خالی',
    sortOrder: 70,
  });

  for (const locale of ['en', 'fa']) {
    const result = loadCategoryPageData(db, 'empty-kitchen', { locale, pageSize: 10 });
    assert.equal(result.status, 'ok');
    assert.equal(isCategoryNotFound(result), false);
    assert.equal(result.kind, 'category');
    assert.equal(result.locale, locale);
    assert.equal(result.direction, locale === 'fa' ? 'rtl' : 'ltr');
    assert.equal(result.category.slug, 'empty-kitchen');
    assert.equal(result.category.recipeCount, 0);
    assert.equal(result.recipes.total, 0);
    assert.deepEqual(result.recipes.rows, []);
    assert.equal(result.recipes.totalPages, 0);
    assert.equal(result.pagination.total, 0);
    assert.equal(result.pagination.previousHref, null);
    assert.equal(result.pagination.nextHref, null);
    assert.equal(result.sort, 'newest');
    assert.deepEqual(result.relatedCountries, []);

    // The empty state is a real localized payload, not an error or blank box.
    assert.ok(result.emptyState !== null);
    assert.equal(result.emptyState.kind, 'empty-state');
    assert.equal(result.emptyState.locale, locale);
    assert.equal(result.emptyState.direction, locale === 'fa' ? 'rtl' : 'ltr');
    assert.equal(result.emptyState.messageKey, 'category.recipesEmpty');
    assert.equal(result.emptyState.informative, true);
    assert.equal(result.emptyState.heading, DISCOVERY_DICTIONARY[locale]['empty.heading']);
    assert.equal(result.emptyState.message, DISCOVERY_DICTIONARY[locale]['category.recipesEmpty']);
    assert.ok(result.emptyState.message.length > 0);
    if (locale === 'fa') {
      assert.match(result.emptyState.message, /[\u0600-\u06FF]/);
    }
    // The category name itself is localized too.
    assert.equal(result.category.name, locale === 'fa' ? 'آشپزخانه خالی' : 'Empty Kitchen');
  }

  // Listing payloads also reflect the zero count without error.
  const index = loadCategoriesPageData(db, { locale: 'en', pageSize: 50 });
  const emptyRow = index.categories.rows.find((row) => row.slug === 'empty-kitchen');
  assert.ok(emptyRow);
  assert.equal(emptyRow.recipeCount, 0);
  assert.equal(emptyRow.name, 'Empty Kitchen');
  assert.match(emptyRow.description, /Empty Kitchen description/);
  assert.equal(index.totalCategories, 10);
  assert.equal(index.totalRecipes, 26);
});

/* -------------------------------------------------------------------------- */
/* Cross-links                                                                */
/* -------------------------------------------------------------------------- */

test('category cross-link payloads list related categories and countries in both locales', (t) => {
  const { db } = seededDatabase(t);
  insertCategory(db, {
    slug: 'pasta',
    nameEn: 'Pasta',
    nameFa: 'پاستا',
    parentSlug: 'main-courses',
    sortOrder: 10,
  });
  insertCategory(db, {
    slug: 'noodles',
    nameEn: 'Noodles',
    nameFa: 'نودل',
    parentSlug: 'main-courses',
    sortOrder: 11,
  });
  insertCategory(db, {
    slug: 'hidden-child',
    nameEn: 'Hidden Child',
    nameFa: 'فرزند پنهان',
    parentSlug: 'main-courses',
    sortOrder: 12,
    isActive: 0,
  });

  const mainsEn = loadCategoryPageData(db, 'main-courses', { locale: 'en', pageSize: 50 });
  const mainsFa = loadCategoryPageData(db, 'main-courses', { locale: 'fa', pageSize: 50 });

  // Related categories: children first, then siblings, never the category itself,
  // never inactive categories, and capped at RELATED_CATEGORIES_LIMIT.
  assert.ok(mainsEn.relatedCategories.length > 0);
  assert.ok(mainsEn.relatedCategories.length <= RELATED_CATEGORIES_LIMIT);
  assert.ok(mainsEn.relatedCategories.every((link) => link.slug !== 'main-courses'));
  assert.ok(mainsEn.relatedCategories.every((link) => link.slug !== 'hidden-child'));
  const childLinks = mainsEn.relatedCategories.filter((link) => link.relation === 'child');
  assert.deepEqual(childLinks.map((link) => link.slug), ['pasta', 'noodles']);
  assert.deepEqual(childLinks.map((link) => link.name), ['Pasta', 'Noodles']);
  assert.ok(childLinks.every((link) => link.href === `/en/categories/${link.slug}`));
  assert.ok(childLinks.every((link) => link.relationLabel === DISCOVERY_DICTIONARY.en['category.relation.child']));
  const siblingLinks = mainsEn.relatedCategories.filter((link) => link.relation === 'sibling');
  assert.ok(siblingLinks.length > 0);
  assert.ok(siblingLinks.every((link) => link.relationLabel === DISCOVERY_DICTIONARY.en['category.relation.sibling']));
  assert.ok(mainsEn.relatedCategories.every((link) => link.href === `/en/categories/${link.slug}`));

  // Persian names and relation labels for the same cross-links.
  const pastaFa = mainsFa.relatedCategories.find((link) => link.slug === 'pasta');
  assert.ok(pastaFa);
  assert.equal(pastaFa.name, 'پاستا');
  assert.equal(pastaFa.relationLabel, DISCOVERY_DICTIONARY.fa['category.relation.child']);
  assert.match(pastaFa.relationLabel, /[\u0600-\u06FF]/);

  // A child category links back to its parent and to its sibling.
  const pastaEn = loadCategoryPageData(db, 'pasta', { locale: 'en', pageSize: 50 });
  assert.equal(pastaEn.status, 'ok');
  assert.equal(pastaEn.relatedCategories[0].slug, 'main-courses');
  assert.equal(pastaEn.relatedCategories[0].relation, 'parent');
  assert.equal(pastaEn.relatedCategories[0].name, 'Main Courses');
  assert.equal(pastaEn.relatedCategories[0].href, '/en/categories/main-courses');
  assert.equal(pastaEn.relatedCategories[0].relationLabel, DISCOVERY_DICTIONARY.en['category.relation.parent']);
  const siblings = pastaEn.relatedCategories.filter((link) => link.relation === 'sibling');
  assert.deepEqual(siblings.map((link) => link.slug), ['noodles']);
  assert.ok(pastaEn.relatedCategories.every((link) => link.slug !== 'pasta'));

  // Country cross-links: countries with published recipes in the category,
  // ordered by matching recipe count, localized and pointing at country pages.
  assert.deepEqual(
    mainsEn.relatedCountries.map((country) => country.slug),
    ['italy', 'iran', 'india', 'japan'],
  );
  assert.deepEqual(
    mainsEn.relatedCountries.map((country) => country.recipeCount),
    [3, 2, 2, 1],
  );
  assert.equal(mainsEn.relatedCountries[0].name, 'Italy');
  assert.equal(mainsEn.relatedCountries[0].flagEmoji, '🇮🇹');
  assert.ok(mainsEn.relatedCountries.every((country) => country.href === `/en/countries/${country.slug}`));
  assert.deepEqual(
    mainsFa.relatedCountries.map((country) => country.name),
    ['ایتالیا', 'ایران', 'هند', 'ژاپن'],
  );
  assert.ok(mainsFa.relatedCountries.every((country) => country.href === `/fa/countries/${country.slug}`));
  assert.ok(mainsEn.relatedCountries.every((country) => country.recipeCount > 0));

  // Draft or soft-deleted recipes do not add country cross-links.
  const mexicoId = Number(db.prepare('SELECT id FROM countries WHERE slug = ?').get('mexico').id);
  const mainsId = categoryId(db, 'main-courses');
  insertRecipe(db, { slug: 'mexico-draft-main', categoryId: mainsId, countryId: mexicoId, status: 'draft' });
  insertRecipe(db, {
    slug: 'mexico-deleted-main',
    categoryId: mainsId,
    countryId: mexicoId,
    deletedAt: '2026-04-02T00:00:00.000Z',
  });
  const after = loadCategoryPageData(db, 'main-courses', { locale: 'en', pageSize: 50 });
  assert.equal(after.recipes.total, 8);
  assert.ok(after.relatedCountries.every((country) => country.slug !== 'mexico'));
});

/* -------------------------------------------------------------------------- */
/* Not found and locale fallback                                              */
/* -------------------------------------------------------------------------- */

test('unknown or inactive category slugs yield a not-found signal', (t) => {
  const { db } = seededDatabase(t);

  for (const slug of ['atlantis', 'Main-Courses', '', '   ', 'main-courses/', 'not-a-category']) {
    const result = loadCategoryPageData(db, slug, { locale: 'en' });
    assert.equal(result.status, 'not-found', `slug ${JSON.stringify(slug)}`);
    assert.equal(isCategoryNotFound(result), true);
    assert.equal(result.resource, 'category');
    assert.equal('category' in result, false);
    assert.equal('recipes' in result, false);
  }
  const fa = loadCategoryPageData(db, 'atlantis', { locale: 'fa' });
  assert.equal(fa.status, 'not-found');
  assert.equal(isCategoryNotFound(fa), true);

  db.prepare('UPDATE categories SET is_active = 0 WHERE slug = ?').run('drinks');
  const inactive = loadCategoryPageData(db, 'drinks', { locale: 'en' });
  assert.equal(inactive.status, 'not-found');
  const index = loadCategoriesPageData(db, { locale: 'en', pageSize: 50 });
  assert.equal(index.totalCategories, 8);
  assert.ok(index.categories.rows.every((row) => row.slug !== 'drinks'));
});

test('category page falls back to English for unknown locale input', (t) => {
  const { db } = seededDatabase(t);
  const result = loadCategoryPageData(db, 'main-courses', { locale: 'de-DE' });
  assert.equal(result.status, 'ok');
  assert.equal(result.locale, 'en');
  assert.equal(result.direction, 'ltr');
  assert.equal(result.category.name, 'Main Courses');
  assert.equal(result.sortOptions[0].label, 'Newest');
});

/* -------------------------------------------------------------------------- */
/* Repository behaviour                                                       */
/* -------------------------------------------------------------------------- */

test('recipe discovery repository lists categories and country links defensively', (t) => {
  const { db } = seededDatabase(t);
  const repo = new RecipeDiscoveryRepository(db);
  const mainsId = categoryId(db, 'main-courses');

  const byNewest = repo.listByCategory(mainsId, { locale: 'en', sort: 'newest', pageSize: 50 });
  assert.equal(byNewest.total, 8);
  assert.equal(byNewest.rows[0].slug, 'chicken-katsu-curry');
  assert.equal(byNewest.rows[0].category.slug, 'main-courses');

  const invalid = repo.listByCategory(999999, { locale: 'en' });
  assert.equal(invalid.total, 0);
  assert.deepEqual(invalid.rows, []);

  const none = repo.listByCategory(Number.NaN, { locale: 'en' });
  assert.equal(none.total, 0);

  const countries = repo.listCountriesByCategory(mainsId, { locale: 'en' });
  assert.equal(countries.length, 4);
  assert.deepEqual(
    repo.listCountriesByCategory(mainsId, { locale: 'en', limit: 2 }).map((c) => c.slug),
    ['italy', 'iran'],
  );
  assert.deepEqual(repo.listCountriesByCategory(mainsId, { locale: 'en', limit: 0 }), []);
  assert.deepEqual(repo.listCountriesByCategory(999999, { locale: 'en' }), []);
  assert.deepEqual(repo.listCountriesByCategory(Number.NaN, { locale: 'en' }), []);

  // Taxonomy lookup for an inactive category respects includeInactive.
  const taxonomy = new TaxonomyRepository(db);
  const drinksId = categoryId(db, 'drinks');
  db.prepare('UPDATE categories SET is_active = 0 WHERE id = ?').run(drinksId);
  assert.equal(taxonomy.lookupCategoryBySlug('drinks', { locale: 'en' }), undefined);
  assert.equal(taxonomy.lookupCategoryBySlug('drinks', { locale: 'fa', includeInactive: true }).name, 'نوشیدنی‌ها');
});

/* -------------------------------------------------------------------------- */
/* Source scans: pages use the service layer and never issue SQL directly     */
/* -------------------------------------------------------------------------- */

test('category pages live under [locale], use the service layer and render EmptyState', () => {
  const serviceImport = /from ['"][^'"]*server\/domain\/discovery\/category-pages\.ts['"]/;
  const expected = [
    ['categories', 'loadCategoriesPageData', 'categories.empty'],
    ['category', 'loadCategoryPageData', 'category.recipesEmpty'],
  ];
  for (const [name, loader, emptyKey] of expected) {
    const url = PAGE_FILES[name];
    assert.match(url.pathname, /\/\[locale\]\/categories/, `${name} must live under [locale]/categories`);
    const source = read(url);
    assert.match(source, serviceImport, `${name} must import the category discovery service`);
    assert.ok(source.includes(loader), `${name} must call ${loader}`);
    assert.ok(source.includes(`messageKey="${emptyKey}"`), `${name} must render EmptyState with ${emptyKey}`);
    assert.ok(source.includes('EmptyState'), `${name} must render EmptyState`);
    assert.ok(source.includes('resolveLocaleCode'), `${name} must resolve the locale`);
    for (const pattern of SQL_PATTERNS) {
      assert.doesNotMatch(source, pattern, `${name} must not match ${pattern}`);
    }
    assert.doesNotMatch(source, /from ['"][^'"]*server\/repositories\//, `${name} must not import repositories directly`);
    // RTL-safe spacing only.
    for (const pattern of [
      /\b(margin|padding)(Left|Right)\b/,
      /\b(textAlign)\s*:\s*['"](left|right)['"]/,
      /\b(left|right)\s*:\s*['"]/,
      /\bborder(Left|Right)\b/,
    ]) {
      assert.doesNotMatch(source, pattern, `${name} must use logical CSS properties only`);
    }
  }
});

test('category detail page converts the not-found signal via notFound()', () => {
  const source = read(PAGE_FILES.category);
  assert.match(source, /import\s*\{\s*notFound\s*\}\s*from\s*['"]next\/navigation['"]/);
  assert.ok(source.includes("if (data.status === 'not-found') notFound();"));
  assert.match(source, /export const dynamic = 'force-dynamic'/);
});

test('category service composes repositories and issues no SQL itself', () => {
  const source = read(SERVICE_FILE);
  assert.ok(source.includes("from '../../repositories/taxonomy.repository.ts'"));
  assert.ok(source.includes("from '../../repositories/recipe-discovery.repository.ts'"));
  assert.ok(source.includes('new TaxonomyRepository(db)'));
  assert.ok(source.includes('new RecipeDiscoveryRepository(db)'));
  for (const pattern of [
    /\.prepare\s*\(/,
    /\.exec\s*\(/,
    /new\s+DatabaseSync/,
    /\bSELECT\b/i,
    /\bINSERT\s+INTO\b/i,
    /\bDELETE\s+FROM\b/i,
  ]) {
    assert.doesNotMatch(source, pattern, `service must not match ${pattern}`);
  }
});
