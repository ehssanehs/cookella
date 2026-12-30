/**
 * Integration tests for the shareable search page loader and repository on
 * the seeded bilingual catalogue (PRD 3.4, 4, 11, 12):
 *
 *   - URL query state drives the results and round-trips through the page
 *     payload (`query`, `queryString`, `canonicalHref`, `localeLinks`);
 *   - results are localized in en/fa, and free text matches both languages;
 *   - every filter type narrows results correctly (name, ingredient, country,
 *     category, difficulty, diet, allergen exclusion, times, servings,
 *     rating, popularity, free/premium, sort);
 *   - pagination, total-count and empty-state payloads are produced;
 *   - unknown/malformed URL parameters are ignored with defaults applied;
 *   - draft/deleted recipes never appear in results;
 *   - the App Router page stays thin (no SQL, no repository imports).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { runSeed } from '../scripts/seed.ts';
import {
  DIET_LABEL_KEYS,
  ALLERGEN_LABEL_KEYS,
  loadSearchPageData,
} from '../src/server/domain/search/search-page.ts';
import {
  DEFAULT_SEARCH_FILTERS,
  buildSearchHref,
  parseQueryToFilters,
  serializeFiltersToQuery,
} from '../src/server/domain/search/query-state.ts';
import {
  DISCOVERY_DICTIONARY,
  getDiscoveryStrings,
} from '../src/server/domain/discovery/dictionary.ts';
import {
  RecipeSearchRepository,
  buildSearchWhere,
  escapeLikeTerm,
} from '../src/server/repositories/recipe-search.repository.ts';
import { normalizeSearchFilters } from '../src/server/domain/search/query-state.ts';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function seededDatabase(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cookella-search-'));
  const dbPath = path.join(root, 'cookella.db');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  runSeed({ dbPath });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  t.after(() => db.close());
  return { db, dbPath };
}

const slugs = (data) => data.results.rows.map((recipe) => recipe.slug);

function insertRecipe(db, { slug, nameEn, nameFa = 'غذای آزمایشی', status = 'published', deletedAt = null }) {
  db.prepare(
    `INSERT INTO recipes (slug, name_en, name_fa, status, deleted_at, total_minutes, servings)
     VALUES (?, ?, ?, ?, ?, 30, 2)`,
  ).run(slug, nameEn, nameFa, status, deletedAt);
}

const PAGE_FILE = new URL('../src/app/[locale]/search/page.tsx', import.meta.url);
const SERVICE_FILE = new URL(
  '../src/server/domain/search/search-page.ts',
  import.meta.url,
);
const REPOSITORY_FILE = new URL(
  '../src/server/repositories/recipe-search.repository.ts',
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
/* Defaults, localization and URL state                                       */
/* -------------------------------------------------------------------------- */

test('an empty query returns the first page of published recipes with defaults applied', (t) => {
  const { db } = seededDatabase(t);
  const data = loadSearchPageData(db, { locale: 'en' });

  assert.equal(data.status, 'ok');
  assert.equal(data.kind, 'search');
  assert.equal(data.locale, 'en');
  assert.equal(data.direction, 'ltr');
  assert.deepEqual(data.filters, DEFAULT_SEARCH_FILTERS);
  assert.equal(data.query, '');
  assert.equal(data.queryString, '');
  assert.equal(data.path, '/en/search');
  assert.equal(data.canonicalHref, '/en/search');
  assert.equal(data.hasActiveFilters, false);
  assert.equal(data.activeFilterCount, 0);
  assert.equal(data.emptyState, null);

  assert.equal(data.results.total, 26);
  assert.equal(data.results.rows.length, 12);
  assert.equal(data.results.page, 1);
  assert.equal(data.results.pageSize, 12);
  assert.equal(data.results.totalPages, 3);
  assert.equal(data.results.hasNextPage, true);

  assert.equal(data.pagination.page, 1);
  assert.equal(data.pagination.totalPages, 3);
  assert.deepEqual(data.pagination.pages, [1, 2, 3]);
  assert.equal(data.pagination.previousHref, null);
  assert.equal(data.pagination.nextHref, '/en/search?page=2');
  assert.deepEqual(data.pagination.range, { from: 1, to: 12 });

  assert.equal(data.totalCount.total, 26);
  assert.equal(data.totalCount.text, '26 recipes found');
  assert.equal(data.totalCount.rangeText, 'Showing 1 to 12 of 26');
  assert.equal(data.totalCount.page, 1);
});

test('results and labels are localized in en and fa with the same underlying query', (t) => {
  const { db } = seededDatabase(t);
  const query = 'q=ghormeh&country=iran';
  const en = loadSearchPageData(db, { locale: 'en', query });
  const fa = loadSearchPageData(db, { locale: 'fa', query });

  assert.equal(en.results.total, 1);
  assert.equal(fa.results.total, 1);
  assert.deepEqual(slugs(en), ['ghormeh-sabzi']);
  assert.deepEqual(slugs(fa), ['ghormeh-sabzi']);
  assert.equal(en.results.rows[0].name, 'Ghormeh Sabzi (Persian Herb Stew)');
  assert.equal(fa.results.rows[0].name, 'قورمه‌سبزی');
  assert.equal(fa.direction, 'rtl');
  assert.equal(fa.locale, 'fa');

  // Same canonical query string regardless of locale; only the path differs.
  assert.equal(en.query, fa.query);
  assert.equal(en.query, 'q=ghormeh&country=iran');
  assert.equal(en.canonicalHref, '/en/search?q=ghormeh&country=iran');
  assert.equal(fa.canonicalHref, '/fa/search?q=ghormeh&country=iran');
  assert.equal(fa.path, '/fa/search');

  // Locale-switch links carry the identical query into the other locale.
  assert.equal(en.localeLinks.en, '/en/search?q=ghormeh&country=iran');
  assert.equal(en.localeLinks.fa, '/fa/search?q=ghormeh&country=iran');
  assert.equal(fa.localeLinks.en, en.localeLinks.en);
  assert.equal(fa.localeLinks.fa, en.localeLinks.fa);

  // Pagination hrefs are locale-prefixed with the same query (on a query
  // that actually spans several pages).
  const pagedEn = loadSearchPageData(db, { locale: 'en', query: 'pageSize=5' });
  const pagedFa = loadSearchPageData(db, { locale: 'fa', query: 'pageSize=5' });
  assert.equal(pagedEn.pagination.nextHref.split('?')[0], '/en/search');
  assert.equal(pagedFa.pagination.nextHref.split('?')[0], '/fa/search');
  assert.equal(
    pagedEn.pagination.nextHref.split('?')[1],
    pagedFa.pagination.nextHref.split('?')[1],
  );

  // Filter option labels are localized too.
  const iranEn = en.filterOptions.countries.find((o) => o.value === 'iran');
  const iranFa = fa.filterOptions.countries.find((o) => o.value === 'iran');
  assert.equal(iranEn.label, 'Iran');
  assert.equal(iranFa.label, 'ایران');
  assert.equal(iranEn.selected, true);
  assert.equal(iranFa.selected, true);
  assert.equal(en.sortOptions.find((o) => o.value === 'relevance').label, 'Most relevant');
  assert.equal(fa.sortOptions.find((o) => o.value === 'relevance').label, 'مرتبط‌ترین');
  assert.equal(en.filterOptions.diets.length, fa.filterOptions.diets.length);
  assert.match(
    fa.filterOptions.allergens.find((o) => o.value === 'milk').label,
    /[\u0600-\u06FF]/,
  );
});

test('free-text search matches names and descriptions in both languages', (t) => {
  const { db } = seededDatabase(t);

  // English name fragment.
  assert.deepEqual(slugs(loadSearchPageData(db, { locale: 'en', query: 'q=ghormeh' })), [
    'ghormeh-sabzi',
  ]);
  // Persian name fragment finds the same recipe even with locale=en.
  assert.deepEqual(
    slugs(loadSearchPageData(db, { locale: 'en', query: 'q=' + encodeURIComponent('قورمه') })),
    ['ghormeh-sabzi'],
  );
  // Case-insensitive Latin matching.
  assert.deepEqual(slugs(loadSearchPageData(db, { locale: 'en', query: 'q=GHORMEH' })), [
    'ghormeh-sabzi',
  ]);
  // Description text is searchable (Tuscan bread and bean soup -> ribollita).
  assert.ok(slugs(loadSearchPageData(db, { locale: 'en', query: 'q=Tuscan' })).includes('ribollita'));

  // Search is multilingual regardless of the active locale: Persian query in fa.
  const fa = loadSearchPageData(db, { locale: 'fa', query: 'q=' + encodeURIComponent('فسنجان') });
  assert.deepEqual(slugs(fa), ['fesenjan']);
  assert.equal(fa.results.rows[0].name, 'فسنجان');
});

test('URL query state round-trips through the page loader', (t) => {
  const { db } = seededDatabase(t);
  const raw =
    '?q=rice&country=iran&category=main-courses&diet=gluten-free&exclude=milk' +
    '&maxTime=120&minServings=2&minRating=4&sort=rating&page=1&pageSize=24';
  const data = loadSearchPageData(db, { locale: 'en', query: raw });

  const expected = parseQueryToFilters(raw);
  assert.deepEqual(data.filters, expected);
  assert.equal(data.filters.q, 'rice');
  assert.equal(data.filters.country, 'iran');
  assert.equal(data.filters.category, 'main-courses');
  assert.deepEqual(data.filters.diet, ['gluten-free']);
  assert.deepEqual(data.filters.exclude, ['milk']);
  assert.equal(data.filters.maxTime, 120);
  assert.equal(data.filters.minServings, 2);
  assert.equal(data.filters.minRating, 4);
  assert.equal(data.filters.sort, 'rating');
  assert.equal(data.filters.pageSize, 24);

  // Canonical serialization matches the loader's query fields and re-parses.
  assert.equal(data.query, serializeFiltersToQuery(expected));
  assert.equal(data.queryString, `?${data.query}`);
  assert.equal(data.canonicalHref, `/en/search?${data.query}`);
  assert.deepEqual(parseQueryToFilters(data.queryString), expected);
  assert.deepEqual(parseQueryToFilters(data.canonicalHref), expected);
  assert.equal(data.activeFilterCount, 8);
  assert.equal(data.hasActiveFilters, true);
  assert.equal(data.totalCount.total, data.results.total);
  assert.ok(data.results.rows.every((row) => row.category.slug === 'main-courses'));
  assert.ok(data.results.rows.every((row) => row.country.slug === 'iran'));

  // Equivalent Next.js searchParams record form gives the same state.
  const record = loadSearchPageData(db, {
    locale: 'en',
    query: {
      q: 'rice',
      country: 'iran',
      category: 'main-courses',
      diet: ['gluten-free'],
      exclude: ['milk'],
      maxTime: '120',
      minServings: '2',
      minRating: '4',
      sort: 'rating',
      page: '1',
      pageSize: '24',
    },
  });
  assert.deepEqual(record.filters, expected);
  assert.equal(record.query, data.query);
});

test('unknown or malformed URL parameters are ignored with defaults applied', (t) => {
  const { db } = seededDatabase(t);
  const baseline = loadSearchPageData(db, { locale: 'en' });
  const data = loadSearchPageData(db, {
    locale: 'en',
    query:
      '?utm_source=share&ref=abc&page=abc&pageSize=-1&minTime=-5&maxTime=oops' +
      '&minRating=9&minPopularity=101&difficulty=spicy&premium=maybe&sort=random' +
      '&country=Not%20A%20Slug&category=..%2F..&diet=,,,&q=%20%20',
  });

  assert.deepEqual(data.filters, DEFAULT_SEARCH_FILTERS);
  assert.equal(data.query, '');
  assert.equal(data.queryString, '');
  assert.equal(data.canonicalHref, '/en/search');
  assert.equal(data.hasActiveFilters, false);
  assert.equal(data.results.total, baseline.results.total);
  assert.deepEqual(slugs(data), slugs(baseline));
  assert.deepEqual(data.pagination, baseline.pagination);
});

/* -------------------------------------------------------------------------- */
/* Filter behaviour                                                           */
/* -------------------------------------------------------------------------- */

test('ingredient filter matches English and Persian ingredient names', (t) => {
  const { db } = seededDatabase(t);
  const byEnglish = loadSearchPageData(db, { locale: 'en', query: 'ingredient=butter&pageSize=48' });
  assert.equal(byEnglish.results.total, 9);
  assert.ok(slugs(byEnglish).includes('persian-saffron-rice'));
  assert.ok(slugs(byEnglish).includes('tres-leches-cake'));

  const byPersian = loadSearchPageData(db, {
    locale: 'en',
    query: 'ingredient=' + encodeURIComponent('کره') + '&pageSize=48',
  });
  assert.deepEqual(slugs(byPersian), slugs(byEnglish));

  // Ingredient + free text combine with AND.
  const combined = loadSearchPageData(db, {
    locale: 'en',
    query: 'q=rice&ingredient=butter&pageSize=48',
  });
  assert.ok(combined.results.total > 0);
  assert.ok(combined.results.total < byEnglish.results.total);
  assert.ok(slugs(combined).includes('persian-saffron-rice'));
});

test('country, category, difficulty and servings filters combine', (t) => {
  const { db } = seededDatabase(t);

  const iranMains = loadSearchPageData(db, {
    locale: 'en',
    query: 'country=iran&category=main-courses',
  });
  assert.deepEqual(slugs(iranMains).sort(), ['fesenjan', 'ghormeh-sabzi']);
  assert.equal(iranMains.results.total, 2);
  assert.equal(iranMains.activeFilterCount, 2);

  const italy = loadSearchPageData(db, { locale: 'en', query: 'country=italy&pageSize=48' });
  assert.equal(italy.results.total, 6);
  assert.ok(italy.results.rows.every((row) => row.country.slug === 'italy'));

  const desserts = loadSearchPageData(db, { locale: 'en', query: 'category=desserts&pageSize=48' });
  assert.equal(desserts.results.total, 4);
  assert.ok(desserts.results.rows.every((row) => row.category.slug === 'desserts'));

  const hard = loadSearchPageData(db, { locale: 'en', query: 'difficulty=hard&pageSize=48' });
  assert.deepEqual(slugs(hard), ['pistachio-baklava']);

  const easyForSix = loadSearchPageData(db, {
    locale: 'en',
    query: 'difficulty=easy&minServings=6&pageSize=48',
  });
  assert.ok(easyForSix.results.total > 0);
  assert.ok(
    easyForSix.results.rows.every(
      (row) => row.difficulty === 'easy' && row.servings >= 6,
    ),
  );

  // Unknown-but-valid slug finds nothing (no SQL error, no 404).
  const unknown = loadSearchPageData(db, { locale: 'en', query: 'country=atlantis' });
  assert.equal(unknown.results.total, 0);
  assert.equal(unknown.results.rows.length, 0);
});

test('dietary preferences, allergen exclusion, premium and numeric filters narrow results', (t) => {
  const { db } = seededDatabase(t);

  const vegan = loadSearchPageData(db, { locale: 'en', query: 'diet=vegan&pageSize=48' });
  assert.equal(vegan.results.total, 4);
  assert.ok(vegan.filterOptions.diets.find((o) => o.value === 'vegan').selected);
  assert.equal(vegan.filterOptions.diets.find((o) => o.value === 'vegetarian').selected, false);

  // Multiple dietary flags are ANDed: only the vegan dishes that also carry
  // the vegetarian flag match both (some seed rows list vegan without it).
  const veganVegetarian = loadSearchPageData(db, {
    locale: 'en',
    query: 'diet=vegan,vegetarian&pageSize=48',
  });
  assert.equal(veganVegetarian.results.total, 2);
  assert.deepEqual(slugs(veganVegetarian).sort(), ['classic-guacamole', 'miso-soup']);

  const glutenFree = loadSearchPageData(db, {
    locale: 'en',
    query: 'diet=gluten-free&exclude=milk,nuts&pageSize=48',
  });
  assert.ok(glutenFree.results.total > 0);
  const allergensBySlug = new Map(
    db
      .prepare('SELECT slug, allergens FROM recipes')
      .all()
      .map((row) => [row.slug, JSON.parse(row.allergens)]),
  );
  for (const slug of slugs(glutenFree)) {
    const allergens = allergensBySlug.get(slug);
    assert.ok(!allergens.includes('milk'), `${slug} must not contain milk`);
    assert.ok(!allergens.includes('nuts'), `${slug} must not contain nuts`);
  }
  assert.equal(glutenFree.filterOptions.allergens.find((o) => o.value === 'milk').selected, true);
  assert.equal(glutenFree.filterOptions.allergens.find((o) => o.value === 'nuts').selected, true);

  const premium = loadSearchPageData(db, { locale: 'en', query: 'premium=premium&pageSize=48' });
  assert.equal(premium.results.total, 5);
  assert.ok(premium.results.rows.every((row) => row.isPremium === true));

  const free = loadSearchPageData(db, { locale: 'en', query: 'premium=free&pageSize=48' });
  assert.equal(free.results.total, 21);
  assert.ok(free.results.rows.every((row) => row.isPremium === false));
  assert.equal(premium.results.total + free.results.total, 26);

  // Prep / cook / total time bounds.
  const quick = loadSearchPageData(db, {
    locale: 'en',
    query: 'maxPrep=10&maxCook=15&maxTime=25&sort=time&pageSize=48',
  });
  assert.ok(quick.results.total > 0);
  assert.ok(
    quick.results.rows.every(
      (row) => row.prepMinutes <= 10 && row.cookMinutes <= 15 && row.totalMinutes <= 25,
    ),
  );
  const longPrep = loadSearchPageData(db, { locale: 'en', query: 'minPrep=30&pageSize=48' });
  assert.ok(longPrep.results.rows.every((row) => row.prepMinutes >= 30));
  assert.ok(longPrep.results.total > 0 && longPrep.results.total < 26);

  // Rating and popularity thresholds.
  const topRated = loadSearchPageData(db, { locale: 'en', query: 'minRating=4.9&pageSize=48' });
  assert.deepEqual(slugs(topRated).sort(), ['spaghetti-carbonara', 'tiramisu']);
  assert.ok(topRated.results.rows.every((row) => row.foodRating >= 4.9));

  const popular = loadSearchPageData(db, { locale: 'en', query: 'minPopularity=90&pageSize=48' });
  assert.equal(popular.results.total, 4);
  assert.ok(popular.results.rows.every((row) => row.popularityScore >= 90));
});

test('sort options order results deterministically and expose shareable hrefs', (t) => {
  const { db } = seededDatabase(t);
  const { rows: expectedNewest } = { rows: db
    .prepare(
      `SELECT slug FROM recipes
        WHERE status = 'published' AND deleted_at IS NULL
        ORDER BY published_at DESC, id ASC LIMIT 26`,
    )
    .all()
    .map((row) => row.slug) };

  for (const locale of ['en', 'fa']) {
    const newest = loadSearchPageData(db, { locale, query: 'sort=newest&pageSize=48' });
    assert.equal(newest.filters.sort, 'newest');
    assert.deepEqual(slugs(newest), expectedNewest);
    assert.equal(newest.sortOptions.length, 5);
    assert.equal(newest.sortOptions.find((o) => o.value === 'newest').active, true);
    assert.equal(newest.sortOptions.find((o) => o.value === 'relevance').active, false);

    const rating = loadSearchPageData(db, { locale, query: 'sort=rating&pageSize=48' });
    const ratings = rating.results.rows.map((row) => row.foodRating);
    assert.deepEqual(ratings, [...ratings].sort((a, b) => b - a));

    const time = loadSearchPageData(db, { locale, query: 'sort=time&pageSize=48' });
    const times = time.results.rows.map((row) => row.totalMinutes);
    assert.deepEqual(times, [...times].sort((a, b) => a - b));

    const popularity = loadSearchPageData(db, { locale, query: 'sort=popularity&pageSize=48' });
    const scores = popularity.results.rows.map((row) => row.popularityScore);
    assert.deepEqual(scores, [...scores].sort((a, b) => b - a));
  }

  // Sort links keep the active filters and reset to page 1.
  const filtered = loadSearchPageData(db, {
    locale: 'en',
    query: 'country=italy&sort=time&page=2&pageSize=4',
  });
  const ratingLink = filtered.sortOptions.find((o) => o.value === 'rating');
  assert.equal(ratingLink.href, '/en/search?country=italy&sort=rating&pageSize=4');
  assert.deepEqual(parseQueryToFilters(ratingLink.href), {
    ...filtered.filters,
    sort: 'rating',
    page: 1,
  });
});

/* -------------------------------------------------------------------------- */
/* Pagination, total count and empty state                                    */
/* -------------------------------------------------------------------------- */

test('pagination slices results, preserves filters and clamps out-of-range pages', (t) => {
  const { db } = seededDatabase(t);
  const first = loadSearchPageData(db, {
    locale: 'en',
    query: 'country=italy&sort=time&pageSize=5',
  });
  assert.equal(first.results.total, 6);
  assert.equal(first.results.totalPages, 2);
  assert.deepEqual(slugs(first), [
    'caprese-salad',
    'spaghetti-carbonara',
    'tiramisu',
    'risotto-alla-milanese',
    'margherita-pizza',
  ]);
  assert.equal(first.pagination.previousHref, null);
  assert.equal(first.pagination.nextHref, '/en/search?country=italy&sort=time&page=2&pageSize=5');
  assert.equal(first.totalCount.rangeText, 'Showing 1 to 5 of 6');

  const second = loadSearchPageData(db, {
    locale: 'en',
    query: 'country=italy&sort=time&page=2&pageSize=5',
  });
  assert.deepEqual(slugs(second), ['ribollita']);
  assert.equal(second.pagination.previousHref, '/en/search?country=italy&sort=time&pageSize=5');
  assert.equal(second.pagination.nextHref, null);
  assert.equal(second.totalCount.rangeText, 'Showing 6 to 6 of 6');
  assert.equal(second.totalCount.text, '6 recipes found');

  // Page past the end: no rows, still a valid payload, controls clamped to last page.
  const beyond = loadSearchPageData(db, {
    locale: 'en',
    query: 'country=italy&sort=time&page=99&pageSize=5',
  });
  assert.equal(beyond.results.total, 6);
  assert.equal(beyond.results.rows.length, 0);
  assert.equal(beyond.pagination.page, 2);
  assert.equal(beyond.pagination.requestedPage, 99);
  assert.equal(beyond.pagination.nextHref, null);
  assert.equal(beyond.pagination.previousHref, '/en/search?country=italy&sort=time&pageSize=5');
  assert.equal(beyond.totalCount.rangeText, 'Showing 6 to 6 of 6');

  // Every page together covers the whole result set exactly once.
  const allItaly = loadSearchPageData(db, {
    locale: 'en',
    query: 'country=italy&sort=time&pageSize=48',
  });
  const seen = [];
  for (let page = 1; page <= first.pagination.totalPages; page += 1) {
    seen.push(
      ...slugs(
        loadSearchPageData(db, {
          locale: 'fa',
          query: `country=italy&sort=time&page=${page}&pageSize=5`,
        }),
      ),
    );
  }
  assert.deepEqual(seen, slugs(allItaly));
  assert.equal(seen.length, 6);
});

test('empty result sets produce a localized empty-state payload, never an error', (t) => {
  const { db } = seededDatabase(t);

  for (const locale of ['en', 'fa']) {
    const data = loadSearchPageData(db, {
      locale,
      query: 'q=zzz-nothing-matches&country=iran',
    });
    assert.equal(data.status, 'ok');
    assert.equal(data.locale, locale);
    assert.equal(data.direction, locale === 'fa' ? 'rtl' : 'ltr');
    assert.equal(data.results.total, 0);
    assert.deepEqual(data.results.rows, []);
    assert.equal(data.results.totalPages, 0);
    assert.equal(data.hasActiveFilters, true);

    assert.ok(data.emptyState !== null);
    assert.equal(data.emptyState.kind, 'empty-state');
    assert.equal(data.emptyState.filtered, true);
    assert.equal(data.emptyState.messageKey, 'search.emptyFiltered');
    assert.equal(data.emptyState.informative, true);
    assert.equal(data.emptyState.heading, DISCOVERY_DICTIONARY[locale]['empty.heading']);
    assert.equal(data.emptyState.message, DISCOVERY_DICTIONARY[locale][data.emptyState.messageKey]);
    assert.ok(data.emptyState.message.length > 0);
    if (locale === 'fa') {
      assert.match(data.emptyState.message, /[\u0600-\u06FF]/);
    }

    // Pagination has no page links and the range sentence is omitted.
    assert.equal(data.pagination.totalPages, 0);
    assert.deepEqual(data.pagination.pages, []);
    assert.deepEqual(data.pagination.items, []);
    assert.equal(data.pagination.previousHref, null);
    assert.equal(data.pagination.nextHref, null);
    assert.equal(data.pagination.range.from, 0);
    assert.equal(data.pagination.range.to, 0);

    assert.equal(data.totalCount.hasResults, false);
    assert.equal(data.totalCount.total, 0);
    assert.equal(data.totalCount.text, locale === 'fa' ? '0 دستور پخت یافت شد' : '0 recipes found');
    assert.equal(data.totalCount.rangeText, '');
  }

  // Unknown-but-well-formed filter slug: empty payload too.
  const unknownCountry = loadSearchPageData(db, { locale: 'en', query: 'country=atlantis' });
  assert.equal(unknownCountry.results.total, 0);
  assert.ok(unknownCountry.emptyState !== null);
  assert.equal(unknownCountry.emptyState.messageKey, 'search.emptyFiltered');
});

test('an unfiltered catalogue with no results uses the generic empty-state message', (t) => {
  const { db } = seededDatabase(t);
  db.exec("UPDATE recipes SET status = 'archived'");
  for (const locale of ['en', 'fa']) {
    const data = loadSearchPageData(db, { locale });
    assert.equal(data.results.total, 0);
    assert.equal(data.hasActiveFilters, false);
    assert.ok(data.emptyState !== null);
    assert.equal(data.emptyState.filtered, false);
    assert.equal(data.emptyState.messageKey, 'search.empty');
    assert.equal(data.emptyState.message, DISCOVERY_DICTIONARY[locale]['search.empty']);
    assert.equal(data.emptyState.informative, true);
  }
});

/* -------------------------------------------------------------------------- */
/* Content integrity and safety                                               */
/* -------------------------------------------------------------------------- */

test('draft, archived and soft-deleted recipes never appear in search results', (t) => {
  const { db } = seededDatabase(t);
  insertRecipe(db, { slug: 'ghost-draft', nameEn: 'Ghost Stew Draft', status: 'draft' });
  insertRecipe(db, { slug: 'ghost-archived', nameEn: 'Ghost Stew Archived', status: 'archived' });
  insertRecipe(db, {
    slug: 'ghost-deleted',
    nameEn: 'Ghost Stew Deleted',
    status: 'published',
    deletedAt: '2026-06-01T00:00:00.000Z',
  });
  insertRecipe(db, { slug: 'ghost-published', nameEn: 'Ghost Stew Published' });

  const data = loadSearchPageData(db, { locale: 'en', query: 'q=ghost' });
  assert.deepEqual(slugs(data), ['ghost-published']);
  assert.equal(data.results.total, 1);
  assert.equal(loadSearchPageData(db, { locale: 'en' }).results.total, 27);
});

test('free-text terms are matched literally: LIKE wildcards are escaped', (t) => {
  const { db } = seededDatabase(t);
  assert.equal(escapeLikeTerm('100%_x\\y'), '100\\%\\_x\\\\y');

  for (const term of ['%', '_', '%%', 'ghormeh%']) {
    const data = loadSearchPageData(db, {
      locale: 'en',
      query: 'q=' + encodeURIComponent(term),
    });
    assert.equal(data.results.total, 0, `term ${term} must be matched literally`);
    assert.ok(data.emptyState !== null);
  }
  // A literal percent/underscore inside a real name would still match, but no
  // seeded name contains one, so a normal term still works.
  assert.equal(loadSearchPageData(db, { locale: 'en', query: 'q=ghormeh' }).results.total, 1);
});

test('repository exposes parameterized condition building and facet lists', (t) => {
  const { db } = seededDatabase(t);
  const repo = new RecipeSearchRepository(db);

  const filters = normalizeSearchFilters({
    q: "50% off_'x'",
    ingredient: 'butter',
    country: 'iran',
    exclude: ['milk'],
    diet: ['vegan'],
    premium: 'free',
    page: 1,
    pageSize: 5,
  });
  const { conditions, params } = buildSearchWhere(filters);
  // User input only ever appears in bound parameters, never in SQL text.
  assert.ok(params.includes('%50\\% off\\_\'x\'%'));
  for (const condition of conditions) {
    assert.equal(condition.includes('butter'), false);
    assert.equal(condition.includes('iran'), false);
    assert.equal(condition.includes('milk'), false);
  }
  assert.ok(conditions.some((c) => c.includes('ingredients')));
  assert.ok(conditions.some((c) => c.includes('json_each(rc.dietary_flags)')));
  assert.ok(conditions.some((c) => c.includes('json_each(rc.allergens)')));
  assert.ok(conditions.some((c) => c.includes('rc.is_premium = 0')));

  const diets = repo.listDietaryFlags();
  assert.deepEqual(diets, [
    'dairy-free',
    'gluten-free',
    'high-protein',
    'vegan',
    'vegetarian',
  ]);
  assert.deepEqual(repo.listAllergens(), [
    'egg',
    'gluten',
    'milk',
    'nuts',
    'sesame',
    'soy',
  ]);

  // Search with null/undefined filters behaves like the default search.
  assert.equal(repo.search(null, { locale: 'en' }).total, 26);
  assert.equal(repo.search(undefined, { locale: 'en' }).total, 26);
  assert.equal(repo.search({}, { locale: 'en' }).total, 26);
});

/* -------------------------------------------------------------------------- */
/* Source scans                                                               */
/* -------------------------------------------------------------------------- */

test('search page lives under [locale], uses the service layer and renders EmptyState', () => {
  assert.match(PAGE_FILE.pathname, /\/\[locale\]\/search\/page\.tsx$/);
  const source = read(PAGE_FILE);

  assert.match(source, /from ['"][^'"]*server\/domain\/search\/search-page\.ts['"]/);
  assert.ok(source.includes('loadSearchPageData'));
  assert.ok(source.includes('parseQueryToFilters'));
  assert.ok(source.includes('withDiscoveryDatabase'));
  assert.ok(source.includes('EmptyState'));
  assert.ok(source.includes('<FilterPanel'));
  assert.ok(source.includes('<SearchPagination'));
  assert.ok(source.includes('resolveLocaleCode'));
  assert.ok(source.includes("export const dynamic = 'force-dynamic'"));

  for (const pattern of SQL_PATTERNS) {
    assert.doesNotMatch(source, pattern, `search page must not match ${pattern}`);
  }
  assert.doesNotMatch(source, /from ['"][^'"]*server\/repositories\//);

  // RTL-safe spacing only.
  for (const pattern of [
    /\b(margin|padding)(Left|Right)\b/,
    /\b(textAlign)\s*:\s*['"](left|right)['"]/,
    /\b(left|right)\s*:\s*['"]/,
    /\bborder(Left|Right)\b/,
  ]) {
    assert.doesNotMatch(source, pattern, `search page must use logical CSS properties only (${pattern})`);
  }
});

test('search filter panel and pagination components use logical properties and dictionary strings', () => {
  const panel = read(new URL('../src/components/search/FilterPanel.tsx', import.meta.url));
  const pager = read(new URL('../src/components/search/SearchPagination.tsx', import.meta.url));
  for (const [name, source] of [['FilterPanel', panel], ['SearchPagination', pager]]) {
    assert.ok(source.includes("from '../../server/domain/discovery/dictionary.ts'"), name);
    for (const pattern of [
      /\b(margin|padding)(Left|Right)\b/,
      /\b(textAlign)\s*:\s*['"](left|right)['"]/,
      /\b(left|right)\s*:\s*['"]/,
      /\bborder(Left|Right)\b/,
    ]) {
      assert.doesNotMatch(source, pattern, `${name} must use logical CSS properties only (${pattern})`);
    }
  }
  // Every filter control name is a canonical query parameter.
  for (const key of [
    'q', 'ingredient', 'country', 'category', 'difficulty', 'diet', 'exclude',
    'minPrep', 'maxPrep', 'minCook', 'maxCook', 'minTime', 'maxTime',
    'minServings', 'maxServings', 'minRating', 'minPopularity', 'premium', 'sort',
  ]) {
    assert.ok(panel.includes(`name="${key}"`), `filter panel must expose input ${key}`);
  }
  assert.ok(panel.includes('method="get"'));
  assert.ok(panel.includes('action={data.path}'));
  // No hard-coded English strings in the panel: all visible text comes from strings[...].
  assert.ok(panel.includes("strings['search.filtersHeading']"));
  assert.ok(pager.includes("strings['pagination.previous']"));
  assert.ok(pager.includes("strings['pagination.next']"));
});

test('search service composes repositories and issues no SQL itself', () => {
  const source = read(SERVICE_FILE);
  assert.ok(source.includes("from '../../repositories/recipe-search.repository.ts'"));
  assert.ok(source.includes("from '../../repositories/taxonomy.repository.ts'"));
  assert.ok(source.includes('new RecipeSearchRepository(db)'));
  assert.ok(source.includes('new TaxonomyRepository(db)'));
  for (const pattern of [
    /\.prepare\s*\(/,
    /\.exec\s*\(/,
    /new\s+DatabaseSync/,
  ]) {
    assert.doesNotMatch(source, pattern, `search service must not match ${pattern}`);
  }
  // The only node:sqlite reference allowed is the erased type-only import.
  assert.equal((source.match(/node:sqlite/g) ?? []).length, 1);
  assert.match(source, /import type \{ DatabaseSync \} from 'node:sqlite'/);
  // Repository is the only search module with SQL.
  const repoSource = read(REPOSITORY_FILE);
  assert.ok(repoSource.includes('.prepare('));
  assert.ok(repoSource.includes('ORDER BY ${orderBy}'));
});

test('dictionary labels used by filter options exist and are translated', () => {
  const en = getDiscoveryStrings('en');
  const fa = getDiscoveryStrings('fa');
  for (const key of [...Object.values(DIET_LABEL_KEYS), ...Object.values(ALLERGEN_LABEL_KEYS)]) {
    assert.ok(en[key].trim() !== '', `en ${key}`);
    assert.ok(/[\u0600-\u06FF]/.test(fa[key]), `fa ${key} must be Persian`);
    assert.notEqual(en[key], fa[key]);
  }
  // buildSearchHref helper stays locale-independent (used for locale switch).
  const filters = parseQueryToFilters('q=rice&page=2');
  assert.equal(
    buildSearchHref('en', filters).split('?')[1],
    buildSearchHref('fa', filters).split('?')[1],
  );
});
