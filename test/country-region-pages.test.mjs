/**
 * Tests for the country and region discovery pages:
 *  - page data-loading service (`src/server/domain/discovery/country-region-pages.ts`)
 *  - recipe discovery repository (`src/server/repositories/recipe-discovery.repository.ts`)
 *  - bilingual dictionary and empty-state view model
 *  - source-level guarantees for the App Router pages and components
 *
 * Fixtures come from the project's own seed script (`runSeed`) on a fresh
 * temporary SQLite file, so the tests exercise the same bilingual catalogue a
 * real installation starts with.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { runSeed } from '../scripts/seed.ts';
import {
  RELATED_COUNTRIES_LIMIT,
  isDiscoveryNotFound,
  loadCountriesPageData,
  loadCountryPageData,
  loadRegionPageData,
  loadRegionsPageData,
  pageHref,
  parsePageQuery,
  parsePageSizeQuery,
} from '../src/server/domain/discovery/country-region-pages.ts';
import {
  DISCOVERY_DICTIONARY,
  DISCOVERY_MESSAGE_KEYS,
  formatDiscoveryMessage,
  getDiscoveryMessage,
  getDiscoveryStrings,
  isDiscoveryMessageKey,
  tDiscovery,
} from '../src/server/domain/discovery/dictionary.ts';
import {
  EMPTY_STATE_FALLBACK_KEY,
  EMPTY_STATE_HEADING_KEY,
  EmptyState,
  buildEmptyState,
} from '../src/server/domain/discovery/empty-state.ts';
import { RecipeDiscoveryRepository } from '../src/server/repositories/recipe-discovery.repository.ts';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function seededDatabase(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cookella-discovery-'));
  const dbPath = path.join(root, 'cookella.db');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  runSeed({ dbPath });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON');
  t.after(() => db.close());
  return { db, dbPath };
}

const PAGE_FILES = {
  countries: new URL('../src/app/[locale]/countries/page.tsx', import.meta.url),
  country: new URL(
    '../src/app/[locale]/countries/[slug]/page.tsx',
    import.meta.url,
  ),
  regions: new URL('../src/app/[locale]/regions/page.tsx', import.meta.url),
  region: new URL('../src/app/[locale]/regions/[slug]/page.tsx', import.meta.url),
};

const SERVICE_FILE = new URL(
  '../src/server/domain/discovery/country-region-pages.ts',
  import.meta.url,
);
const EMPTY_STATE_COMPONENT_FILE = new URL(
  '../src/components/discovery/EmptyState.tsx',
  import.meta.url,
);
const COMPONENT_FILES = [
  EMPTY_STATE_COMPONENT_FILE,
  new URL('../src/components/discovery/DiscoveryShell.tsx', import.meta.url),
  new URL('../src/components/discovery/Pagination.tsx', import.meta.url),
  new URL('../src/components/discovery/RecipeCard.tsx', import.meta.url),
  ...Object.values(PAGE_FILES),
];

function read(url) {
  return readFileSync(url, 'utf8');
}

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

/* -------------------------------------------------------------------------- */
/* Dictionary                                                                 */
/* -------------------------------------------------------------------------- */

test('discovery dictionary defines every key in both en and fa with matching placeholders', () => {
  const en = DISCOVERY_DICTIONARY.en;
  const fa = DISCOVERY_DICTIONARY.fa;
  assert.deepEqual(Object.keys(en).sort(), [...DISCOVERY_MESSAGE_KEYS].sort());
  assert.deepEqual(Object.keys(fa).sort(), [...DISCOVERY_MESSAGE_KEYS].sort());

  const placeholders = (value) =>
    [...value.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort();

  for (const key of DISCOVERY_MESSAGE_KEYS) {
    assert.equal(typeof en[key], 'string', `en ${key}`);
    assert.equal(typeof fa[key], 'string', `fa ${key}`);
    assert.ok(en[key].trim() !== '', `en ${key} must not be empty`);
    assert.ok(fa[key].trim() !== '', `fa ${key} must not be empty`);
    assert.notEqual(en[key], fa[key], `fa ${key} must be translated`);
    assert.match(
      fa[key],
      /[\u0600-\u06FF]/,
      `fa ${key} must contain Persian script`,
    );
    assert.deepEqual(
      placeholders(en[key]),
      placeholders(fa[key]),
      `placeholders for ${key} must match across locales`,
    );
  }
});

test('dictionary lookups resolve locales, fall back to English and format placeholders', () => {
  assert.equal(getDiscoveryStrings('fa'), DISCOVERY_DICTIONARY.fa);
  assert.equal(getDiscoveryStrings('fa-IR'), DISCOVERY_DICTIONARY.fa);
  assert.equal(getDiscoveryStrings('en'), DISCOVERY_DICTIONARY.en);
  assert.equal(getDiscoveryStrings('de'), DISCOVERY_DICTIONARY.en);
  assert.equal(getDiscoveryStrings(undefined), DISCOVERY_DICTIONARY.en);

  assert.equal(isDiscoveryMessageKey('countries.empty'), true);
  assert.equal(isDiscoveryMessageKey('not.a.key'), false);
  assert.equal(getDiscoveryMessage('fa', 'countries.empty'), DISCOVERY_DICTIONARY.fa['countries.empty']);
  assert.equal(getDiscoveryMessage('en', 'not.a.key'), '');

  assert.equal(
    formatDiscoveryMessage('{count} recipes on page {page} of {pages}', {
      count: 4,
      page: 2,
      pages: 3,
    }),
    '4 recipes on page 2 of 3',
  );
  assert.equal(formatDiscoveryMessage('Hello {missing}', {}), 'Hello {missing}');
  assert.equal(
    tDiscovery('fa', 'pagination.pageOf', { page: 2, pages: 5 }),
    'صفحه 2 از 5',
  );
  assert.equal(
    tDiscovery('fa', 'recipes.total', { count: 0 }),
    '0 دستور پخت',
  );
});

test('empty-state model renders an informative dictionary key in both locales', () => {
  const keys = [
    'countries.empty',
    'regions.empty',
    'country.regionsEmpty',
    'country.recipesEmpty',
    'region.relatedEmpty',
    'region.recipesEmpty',
  ];
  for (const key of keys) {
    assert.equal(isDiscoveryMessageKey(key), true);
    for (const locale of ['en', 'fa']) {
      const model = EmptyState(locale, key);
      const modelViaBuilder = buildEmptyState(locale, key);
      assert.deepEqual(model, modelViaBuilder);
      assert.equal(model.kind, 'empty-state');
      assert.equal(model.locale, locale);
      assert.equal(model.direction, locale === 'fa' ? 'rtl' : 'ltr');
      assert.equal(model.messageKey, key);
      assert.equal(model.messageKey, model.messageKey);
      assert.equal(model.headingKey, EMPTY_STATE_HEADING_KEY);
      assert.equal(model.heading, DISCOVERY_DICTIONARY[locale][EMPTY_STATE_HEADING_KEY]);
      assert.equal(model.message, DISCOVERY_DICTIONARY[locale][key]);
      assert.ok(model.message.length > 0, `${locale} ${key} must not be empty`);
      assert.equal(model.informative, true);
    }
  }

  // Unknown or unsupported input falls back safely instead of rendering an empty box.
  const fallback = buildEmptyState('de', 'not.a.key');
  assert.equal(fallback.locale, 'en');
  assert.equal(fallback.direction, 'ltr');
  assert.equal(fallback.messageKey, EMPTY_STATE_FALLBACK_KEY);
  assert.equal(fallback.message, DISCOVERY_DICTIONARY.en[EMPTY_STATE_FALLBACK_KEY]);
  assert.equal(fallback.informative, true);
});

/* -------------------------------------------------------------------------- */
/* Query parsing and pagination links                                         */
/* -------------------------------------------------------------------------- */

test('page query helpers accept only positive integers and build locale-neutral hrefs', () => {
  assert.equal(parsePageQuery('2'), 2);
  assert.equal(parsePageQuery(['3', '4']), 3);
  assert.equal(parsePageQuery(undefined), undefined);
  assert.equal(parsePageQuery(''), undefined);
  assert.equal(parsePageQuery('0'), undefined);
  assert.equal(parsePageQuery('-1'), undefined);
  assert.equal(parsePageQuery('2.5'), undefined);
  assert.equal(parsePageQuery('abc'), undefined);
  assert.equal(parsePageSizeQuery('5'), 5);
  assert.equal(parsePageSizeQuery('-5'), undefined);

  assert.equal(pageHref('/en/countries', 1), '/en/countries');
  assert.equal(pageHref('/fa/regions/punjab', 3), '/fa/regions/punjab?page=3');
  assert.equal(pageHref('/en/countries', 0), '/en/countries');
});

/* -------------------------------------------------------------------------- */
/* Countries index                                                            */
/* -------------------------------------------------------------------------- */

test('countries index payload is localized in en and fa with regions and counts', (t) => {
  const { db } = seededDatabase(t);

  const en = loadCountriesPageData(db, { locale: 'en' });
  const fa = loadCountriesPageData(db, { locale: 'fa' });

  assert.equal(en.status, 'ok');
  assert.equal(en.kind, 'countries');
  assert.equal(en.locale, 'en');
  assert.equal(en.direction, 'ltr');
  assert.equal(fa.locale, 'fa');
  assert.equal(fa.direction, 'rtl');

  assert.equal(en.totalCountries, 6);
  assert.equal(fa.totalCountries, 6);
  assert.equal(en.countries.total, 6);
  assert.equal(fa.countries.total, 6);
  assert.equal(en.countries.rows.length, 6);
  assert.equal(fa.countries.rows.length, 6);
  assert.equal(en.totalRecipes, 26);
  assert.equal(fa.totalRecipes, 26);

  const iranEn = en.countries.rows.find((country) => country.slug === 'iran');
  const iranFa = fa.countries.rows.find((country) => country.slug === 'iran');
  assert.equal(iranEn.name, 'Iran');
  assert.equal(iranFa.name, 'ایران');
  assert.match(iranEn.description, /oldest cuisines/);
  assert.match(iranFa.description, /آشپزی/);
  assert.equal(iranEn.recipeCount, 4);
  assert.equal(iranFa.recipeCount, 4);
  assert.deepEqual(
    iranEn.regions.map((region) => region.slug),
    ['gilan', 'tehran', 'isfahan', 'fars'],
  );
  assert.deepEqual(
    iranFa.regions.map((region) => region.name),
    ['گیلان', 'تهران', 'اصفهان', 'فارس'],
  );
  assert.ok(
    fa.countries.rows.every((country) => /[\u0600-\u06FF]/.test(country.name)),
  );
});

test('countries index is paginated with total counts', (t) => {
  const { db } = seededDatabase(t);
  const first = loadCountriesPageData(db, { locale: 'en', page: 1, pageSize: 2 });
  const second = loadCountriesPageData(db, { locale: 'fa', page: 2, pageSize: 2 });
  const third = loadCountriesPageData(db, { locale: 'en', page: 3, pageSize: 2 });
  const beyond = loadCountriesPageData(db, { locale: 'en', page: 9, pageSize: 2 });

  assert.equal(first.countries.total, 6);
  assert.equal(first.countries.totalPages, 3);
  assert.equal(first.countries.page, 1);
  assert.equal(first.countries.pageSize, 2);
  assert.equal(first.countries.rows.length, 2);
  assert.equal(first.countries.hasNextPage, true);
  assert.equal(first.countries.hasPreviousPage, false);

  assert.equal(second.countries.page, 2);
  assert.equal(second.countries.rows.length, 2);
  assert.equal(second.countries.hasPreviousPage, true);
  assert.equal(second.countries.hasNextPage, true);

  assert.equal(third.countries.rows.length, 2);
  assert.equal(third.countries.hasNextPage, false);

  const ids = new Set(
    [...first.countries.rows, ...second.countries.rows, ...third.countries.rows].map(
      (country) => country.id,
    ),
  );
  assert.equal(ids.size, 6, 'pages must not overlap or omit countries');

  assert.equal(beyond.countries.total, 6);
  assert.equal(beyond.countries.rows.length, 0);
  assert.equal(beyond.countries.hasNextPage, false);
});

/* -------------------------------------------------------------------------- */
/* Country detail                                                             */
/* -------------------------------------------------------------------------- */

test('country page payload is localized in en and fa with cultural background and regions', (t) => {
  const { db } = seededDatabase(t);

  const en = loadCountryPageData(db, 'iran', { locale: 'en', pageSize: 20 });
  const fa = loadCountryPageData(db, 'iran', { locale: 'fa', pageSize: 20 });

  assert.equal(en.status, 'ok');
  assert.equal(en.kind, 'country');
  assert.equal(en.locale, 'en');
  assert.equal(en.direction, 'ltr');
  assert.equal(fa.status, 'ok');
  assert.equal(fa.locale, 'fa');
  assert.equal(fa.direction, 'rtl');

  assert.equal(en.country.slug, 'iran');
  assert.equal(en.country.name, 'Iran');
  assert.equal(fa.country.name, 'ایران');
  assert.equal(en.country.flagEmoji, '🇮🇷');
  assert.match(en.culturalBackground, /oldest cuisines/);
  assert.match(fa.culturalBackground, /آشپزی/);
  assert.equal(en.culturalBackground, en.country.description);
  assert.equal(fa.culturalBackground, fa.country.description);

  assert.deepEqual(
    en.regions.map((region) => region.slug),
    ['gilan', 'tehran', 'isfahan', 'fars'],
  );
  assert.deepEqual(
    fa.regions.map((region) => region.name),
    ['گیلان', 'تهران', 'اصفهان', 'فارس'],
  );
  assert.equal(en.regions[0].country.name, 'Iran');
  assert.equal(fa.regions[0].country.name, 'ایران');

  // Related geographies: other countries, localized, never the country itself.
  assert.ok(en.relatedCountries.length > 0);
  assert.ok(en.relatedCountries.length <= RELATED_COUNTRIES_LIMIT);
  assert.ok(en.relatedCountries.every((country) => country.slug !== 'iran'));
  assert.ok(fa.relatedCountries.some((country) => country.name === 'ایتالیا'));
  assert.ok(
    fa.relatedCountries.every((country) => /[\u0600-\u06FF]/.test(country.name)),
  );

  // Recipe cards are localized and scoped to the country.
  assert.equal(en.recipes.total, 4);
  assert.equal(fa.recipes.total, 4);
  assert.equal(en.recipes.rows.length, 4);
  const enBySlug = new Map(en.recipes.rows.map((recipe) => [recipe.slug, recipe]));
  const faBySlug = new Map(fa.recipes.rows.map((recipe) => [recipe.slug, recipe]));
  assert.ok(enBySlug.has('ghormeh-sabzi'));
  assert.equal(enBySlug.get('ghormeh-sabzi').name, 'Ghormeh Sabzi (Persian Herb Stew)');
  assert.equal(faBySlug.get('ghormeh-sabzi').name, 'قورمه‌سبزی');
  assert.equal(faBySlug.get('ghormeh-sabzi').country.name, 'ایران');
  assert.match(faBySlug.get('ghormeh-sabzi').description, /خورش سنتی ایرانی/);
  assert.ok(
    fa.recipes.rows.every((recipe) => /[\u0600-\u06FF]/.test(recipe.name)),
  );
  assert.ok(
    en.recipes.rows.every((recipe) => recipe.country.slug === 'iran'),
  );
});

test('country page recipe list is paginated with total counts', (t) => {
  const { db } = seededDatabase(t);

  const first = loadCountryPageData(db, 'italy', {
    locale: 'en',
    page: 1,
    pageSize: 2,
  });
  const second = loadCountryPageData(db, 'italy', {
    locale: 'fa',
    page: 2,
    pageSize: 2,
  });
  const third = loadCountryPageData(db, 'italy', {
    locale: 'en',
    page: 3,
    pageSize: 2,
  });
  const beyond = loadCountryPageData(db, 'italy', {
    locale: 'en',
    page: 4,
    pageSize: 2,
  });

  assert.equal(first.recipes.total, 6);
  assert.equal(first.recipes.totalPages, 3);
  assert.equal(first.recipes.page, 1);
  assert.equal(first.recipes.pageSize, 2);
  assert.equal(first.recipes.rows.length, 2);
  assert.equal(first.recipes.hasNextPage, true);
  assert.equal(first.recipes.hasPreviousPage, false);

  assert.equal(second.recipes.total, 6);
  assert.equal(second.recipes.rows.length, 2);
  assert.equal(second.recipes.hasPreviousPage, true);
  assert.equal(second.recipes.hasNextPage, true);

  assert.equal(third.recipes.rows.length, 2);
  assert.equal(third.recipes.hasNextPage, false);

  const ids = new Set(
    [...first.recipes.rows, ...second.recipes.rows, ...third.recipes.rows].map(
      (recipe) => recipe.id,
    ),
  );
  assert.equal(ids.size, 6, 'recipe pages must not overlap or omit recipes');

  assert.equal(beyond.recipes.total, 6);
  assert.equal(beyond.recipes.rows.length, 0);
  assert.equal(beyond.recipes.totalPages, 3);
  assert.equal(beyond.recipes.hasNextPage, false);
});

test('unknown or blank country slug yields a not-found signal instead of an empty page', (t) => {
  const { db } = seededDatabase(t);

  for (const slug of ['atlantis', 'IRAN', 'iran/', '', '   ', 'not-a-country']) {
    const result = loadCountryPageData(db, slug, { locale: 'en' });
    assert.equal(result.status, 'not-found', `slug ${JSON.stringify(slug)}`);
    assert.equal(isDiscoveryNotFound(result), true);
    assert.equal(result.resource, 'country');
    assert.equal('country' in result, false);
    assert.equal('recipes' in result, false);
  }

  // Works the same in Persian.
  const fa = loadCountryPageData(db, 'atlantis', { locale: 'fa' });
  assert.equal(fa.status, 'not-found');
  assert.equal(isDiscoveryNotFound(fa), true);
});

test('inactive countries and regions are treated as not found', (t) => {
  const { db } = seededDatabase(t);
  db.prepare('UPDATE countries SET is_active = 0 WHERE slug = ?').run('mexico');
  db.prepare('UPDATE regions SET is_active = 0 WHERE slug = ?').run('gilan');

  const country = loadCountryPageData(db, 'mexico', { locale: 'en' });
  assert.equal(country.status, 'not-found');
  assert.equal(isDiscoveryNotFound(country), true);
  assert.ok(
    loadCountriesPageData(db, { locale: 'en' }).countries.rows.every(
      (row) => row.slug !== 'mexico',
    ),
  );

  const region = loadRegionPageData(db, 'gilan', { locale: 'fa' });
  assert.equal(region.status, 'not-found');
  assert.equal(isDiscoveryNotFound(region), true);
  assert.ok(
    loadRegionsPageData(db, { locale: 'en' }).regions.rows.every(
      (row) => row.slug !== 'gilan',
    ),
  );
});

test('country page falls back to English for unknown locale input', (t) => {
  const { db } = seededDatabase(t);
  const result = loadCountryPageData(db, 'iran', { locale: 'de-DE' });
  assert.equal(result.status, 'ok');
  assert.equal(result.locale, 'en');
  assert.equal(result.direction, 'ltr');
  assert.equal(result.country.name, 'Iran');
});

/* -------------------------------------------------------------------------- */
/* Regions index and detail                                                   */
/* -------------------------------------------------------------------------- */

test('regions index payload is localized in en and fa with country references and counts', (t) => {
  const { db } = seededDatabase(t);

  const en = loadRegionsPageData(db, { locale: 'en', pageSize: 50 });
  const fa = loadRegionsPageData(db, { locale: 'fa', pageSize: 50 });

  assert.equal(en.status, 'ok');
  assert.equal(en.kind, 'regions');
  assert.equal(en.locale, 'en');
  assert.equal(en.direction, 'ltr');
  assert.equal(fa.locale, 'fa');
  assert.equal(fa.direction, 'rtl');
  assert.equal(en.totalRegions, 15);
  assert.equal(fa.totalRegions, 15);
  assert.equal(en.regions.total, 15);
  assert.equal(en.regions.rows.length, 15);
  assert.equal(en.totalRecipes, 19);
  assert.equal(fa.totalRecipes, 19);

  const gilanEn = en.regions.rows.find((region) => region.slug === 'gilan');
  const gilanFa = fa.regions.rows.find((region) => region.slug === 'gilan');
  assert.equal(gilanEn.name, 'Gilan');
  assert.equal(gilanFa.name, 'گیلان');
  assert.match(gilanEn.description, /Caspian/);
  assert.match(gilanFa.description, /خزر/);
  assert.equal(gilanEn.country.name, 'Iran');
  assert.equal(gilanFa.country.name, 'ایران');
  assert.equal(gilanEn.recipeCount, 1);
  assert.ok(
    fa.regions.rows.every(
      (region) =>
        /[\u0600-\u06FF]/.test(region.name) &&
        /[\u0600-\u06FF]/.test(region.country.name),
    ),
  );
});

test('regions index is paginated with total counts', (t) => {
  const { db } = seededDatabase(t);
  const first = loadRegionsPageData(db, { locale: 'en', page: 1, pageSize: 4 });
  const last = loadRegionsPageData(db, { locale: 'fa', page: 4, pageSize: 4 });

  assert.equal(first.regions.total, 15);
  assert.equal(first.regions.totalPages, 4);
  assert.equal(first.regions.rows.length, 4);
  assert.equal(first.regions.hasNextPage, true);
  assert.equal(first.regions.hasPreviousPage, false);

  assert.equal(last.regions.page, 4);
  assert.equal(last.regions.rows.length, 3);
  assert.equal(last.regions.hasNextPage, false);
  assert.equal(last.regions.hasPreviousPage, true);
});

test('region page payload is localized in en and fa with related geographies', (t) => {
  const { db } = seededDatabase(t);

  const en = loadRegionPageData(db, 'punjab', { locale: 'en', pageSize: 20 });
  const fa = loadRegionPageData(db, 'punjab', { locale: 'fa', pageSize: 20 });

  assert.equal(en.status, 'ok');
  assert.equal(en.kind, 'region');
  assert.equal(en.locale, 'en');
  assert.equal(en.direction, 'ltr');
  assert.equal(fa.status, 'ok');
  assert.equal(fa.locale, 'fa');
  assert.equal(fa.direction, 'rtl');

  assert.equal(en.region.slug, 'punjab');
  assert.equal(en.region.name, 'Punjab');
  assert.equal(fa.region.name, 'پنجاب');
  assert.equal(en.country.slug, 'india');
  assert.equal(en.country.name, 'India');
  assert.equal(fa.country.name, 'هند');
  assert.ok(en.culturalBackground === null || typeof en.culturalBackground === 'string');

  // Related regions are the other regions of the same country only.
  assert.ok(Array.isArray(en.relatedRegions));
  assert.ok(en.relatedRegions.every((region) => region.slug !== 'punjab'));
  assert.ok(en.relatedRegions.every((region) => region.country.slug === 'india'));
  assert.ok(fa.relatedRegions.every((region) => region.country.slug === 'india'));
  assert.ok(en.relatedCountries.every((country) => country.slug !== 'india'));
  assert.ok(fa.relatedCountries.some((country) => country.name === 'ایتالیا'));

  assert.equal(en.recipes.total, 3);
  assert.equal(fa.recipes.total, 3);
  assert.equal(en.recipes.rows.length, 3);
  const enNames = en.recipes.rows.map((recipe) => recipe.name);
  const faNames = fa.recipes.rows.map((recipe) => recipe.name);
  assert.ok(enNames.includes('Chicken Tikka Masala'));
  assert.ok(faNames.includes('مرغ تیکا ماسالا'));
  assert.ok(
    fa.recipes.rows.every((recipe) => /[\u0600-\u06FF]/.test(recipe.name)),
  );
  assert.ok(en.recipes.rows.every((recipe) => recipe.region.slug === 'punjab'));
});

test('region page recipe list is paginated with total counts', (t) => {
  const { db } = seededDatabase(t);

  const first = loadRegionPageData(db, 'punjab', {
    locale: 'en',
    page: 1,
    pageSize: 2,
  });
  const second = loadRegionPageData(db, 'punjab', {
    locale: 'fa',
    page: 2,
    pageSize: 2,
  });
  const beyond = loadRegionPageData(db, 'punjab', {
    locale: 'en',
    page: 3,
    pageSize: 2,
  });

  assert.equal(first.recipes.total, 3);
  assert.equal(first.recipes.totalPages, 2);
  assert.equal(first.recipes.pageSize, 2);
  assert.equal(first.recipes.rows.length, 2);
  assert.equal(first.recipes.hasNextPage, true);
  assert.equal(first.recipes.hasPreviousPage, false);

  assert.equal(second.recipes.total, 3);
  assert.equal(second.recipes.rows.length, 1);
  assert.equal(second.recipes.hasNextPage, false);
  assert.equal(second.recipes.hasPreviousPage, true);

  const ids = new Set(
    [...first.recipes.rows, ...second.recipes.rows].map((recipe) => recipe.id),
  );
  assert.equal(ids.size, 3);

  assert.equal(beyond.recipes.total, 3);
  assert.equal(beyond.recipes.rows.length, 0);
  assert.equal(beyond.recipes.hasNextPage, false);
});

test('unknown region slug yields a not-found signal and empty regions stay renderable', (t) => {
  const { db } = seededDatabase(t);

  for (const slug of ['atlantis', 'PUNJAB', '', '   ', 'not-a-region']) {
    const result = loadRegionPageData(db, slug, { locale: 'en' });
    assert.equal(result.status, 'not-found', `slug ${JSON.stringify(slug)}`);
    assert.equal(isDiscoveryNotFound(result), true);
    assert.equal(result.resource, 'region');
    assert.equal('region' in result, false);
    assert.equal('recipes' in result, false);
  }
  const fa = loadRegionPageData(db, 'atlantis', { locale: 'fa' });
  assert.equal(fa.status, 'not-found');

  // A valid region with no published recipes is still a page; its recipe
  // list is empty with a zero total, so the page shows its empty state.
  const emptyRegion = loadRegionPageData(db, 'isfahan', {
    locale: 'fa',
    pageSize: 5,
  });
  assert.equal(emptyRegion.status, 'ok');
  assert.equal(emptyRegion.recipes.total, 0);
  assert.deepEqual(emptyRegion.recipes.rows, []);
  assert.equal(emptyRegion.recipes.totalPages, 0);
  assert.equal(emptyRegion.recipes.hasNextPage, false);
  const emptyState = EmptyState(emptyRegion.locale, 'region.recipesEmpty');
  assert.equal(emptyState.messageKey, 'region.recipesEmpty');
  assert.equal(emptyState.message, DISCOVERY_DICTIONARY.fa['region.recipesEmpty']);
  assert.equal(emptyState.informative, true);
});

test('region lookup can be disambiguated by country slug when slugs collide', (t) => {
  const { db } = seededDatabase(t);
  const italyId = Number(
    db.prepare('SELECT id FROM countries WHERE slug = ?').get('italy').id,
  );
  db.prepare(
    `INSERT INTO regions (country_id, slug, name_en, name_fa, description_en, description_fa, is_active, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, 1, 99)`,
  ).run(
    italyId,
    'tehran',
    'Tehran (Test)',
    'تهران آزمایشی',
    'Test region',
    'منطقه آزمایشی',
  );

  const byDefault = loadRegionPageData(db, 'tehran', { locale: 'en' });
  assert.equal(byDefault.status, 'ok');
  assert.equal(byDefault.country.slug, 'iran', 'Iran sorts first by default');

  const italian = loadRegionPageData(db, 'tehran', {
    locale: 'en',
    countrySlug: 'italy',
  });
  assert.equal(italian.status, 'ok');
  assert.equal(italian.country.slug, 'italy');
  assert.equal(italian.region.name, 'Tehran (Test)');

  const missing = loadRegionPageData(db, 'tehran', {
    locale: 'en',
    countrySlug: 'japan',
  });
  assert.equal(missing.status, 'not-found');
});

/* -------------------------------------------------------------------------- */
/* Repository behaviour                                                       */
/* -------------------------------------------------------------------------- */

test('recipe discovery repository returns only published, non-deleted recipes', (t) => {
  const { db } = seededDatabase(t);
  const iranId = Number(
    db.prepare('SELECT id FROM countries WHERE slug = ?').get('iran').id,
  );
  const insert = db.prepare(
    `INSERT INTO recipes (slug, country_id, name_en, name_fa, status, deleted_at, servings)
     VALUES (?, ?, ?, ?, ?, ?, 2)`,
  );
  insert.run('draft-iran-dish', iranId, 'Draft Dish', 'غذای پیش‌نویس', 'draft', null);
  insert.run('deleted-iran-dish', iranId, 'Deleted Dish', 'غذای حذف‌شده', 'published', '2026-01-01T00:00:00.000Z');

  const repo = new RecipeDiscoveryRepository(db);
  const page = repo.listByCountry(iranId, { locale: 'en', page: 1, pageSize: 20 });
  assert.equal(page.total, 4);
  assert.ok(!page.rows.some((recipe) => recipe.slug === 'draft-iran-dish'));
  assert.ok(!page.rows.some((recipe) => recipe.slug === 'deleted-iran-dish'));

  const empty = repo.listByCountry(999999, { locale: 'en' });
  assert.equal(empty.total, 0);
  assert.deepEqual(empty.rows, []);
  assert.equal(empty.totalPages, 0);
});

/* -------------------------------------------------------------------------- */
/* Source scans: pages use the service layer and never issue SQL directly     */
/* -------------------------------------------------------------------------- */

test('discovery pages exist under [locale] and load data through the service layer', () => {
  const serviceImport = /from ['"][^'"]*server\/domain\/discovery\/country-region-pages\.ts['"]/;
  const expected = [
    ['countries', 'loadCountriesPageData', 'countries.empty'],
    ['country', 'loadCountryPageData', 'country.recipesEmpty'],
    ['regions', 'loadRegionsPageData', 'regions.empty'],
    ['region', 'loadRegionPageData', 'region.recipesEmpty'],
  ];
  for (const [name, loader, emptyKey] of expected) {
    const url = PAGE_FILES[name];
    assert.match(url.pathname, /\/\[locale\]\//, `${name} must live under [locale]`);
    const source = read(url);
    assert.match(source, serviceImport, `${name} must import the discovery service`);
    assert.ok(source.includes(loader), `${name} must call ${loader}`);
    assert.ok(
      source.includes(`messageKey="${emptyKey}"`),
      `${name} must render EmptyState with ${emptyKey}`,
    );
    assert.equal(isDiscoveryMessageKey(emptyKey), true);
    assert.ok(source.includes('EmptyState'), `${name} must render EmptyState`);
    assert.ok(source.includes('resolveLocaleCode'), `${name} must resolve the locale`);
    // Every SQL / database-access pattern is forbidden in the page tree.
    for (const pattern of SQL_PATTERNS) {
      assert.doesNotMatch(
        source,
        pattern,
        `${name} must not match ${pattern} (no direct SQL or database access)`,
      );
    }
    assert.doesNotMatch(
      source,
      /from ['"][^'"]*server\/repositories\//,
      `${name} must not import repositories directly`,
    );
  }
});

test('country and region detail pages return a 404 via notFound() on the not-found signal', () => {
  for (const name of ['country', 'region']) {
    const source = read(PAGE_FILES[name]);
    assert.match(source, /import\s*\{\s*notFound\s*\}\s*from\s*['"]next\/navigation['"]/);
    assert.ok(
      source.includes("if (data.status === 'not-found') notFound();"),
      `${name} page must convert the not-found signal into next/navigation notFound()`,
    );
    assert.match(source, /export const dynamic = 'force-dynamic'/);
  }
});

test('discovery service is the only layer that composes repositories and issues no SQL itself', () => {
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

test('EmptyState component is exported and renders the dictionary message key', () => {
  const source = read(EMPTY_STATE_COMPONENT_FILE);
  assert.match(source, /export function EmptyState\b/);
  assert.match(source, /export default EmptyState/);
  assert.match(source, /import \{ buildEmptyState \} from ['"][^'"]*empty-state\.ts['"]/);
  assert.ok(source.includes('data-message-key={content.messageKey}'));
  assert.ok(source.includes('data-empty-state="true"'));
  assert.ok(source.includes('role="status"'));
  assert.ok(source.includes('lang={content.locale}'));
  assert.ok(source.includes('dir={content.direction}'));
});

test('discovery pages and components use CSS logical properties only for RTL safety', () => {
  const physical = [
    /\b(margin|padding)(Left|Right)\b/,
    /\b(textAlign)\s*:\s*['"](left|right)['"]/,
    /\b(left|right)\s*:\s*['"]/,
    /\bborder(Left|Right)\b/,
  ];
  for (const url of COMPONENT_FILES) {
    const source = read(url);
    for (const pattern of physical) {
      assert.doesNotMatch(
        source,
        pattern,
        `${url.pathname} must use logical properties instead of ${pattern}`,
      );
    }
  }
});
