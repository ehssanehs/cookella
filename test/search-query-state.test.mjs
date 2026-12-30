/**
 * Unit tests for the shareable search URL query state and its derived
 * payloads (PRD 3.4, 11, 12, 24):
 *
 *   - `parseQueryToFilters` / `serializeFiltersToQuery` round-trip;
 *   - malformed and unknown parameters are ignored with defaults applied;
 *   - pagination controls produce correct page numbers and total-count
 *     display payloads;
 *   - the query string is locale-independent (`/en` and `/fa` share it);
 *   - empty result sets produce an informative empty-state payload.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_SEARCH_FILTERS,
  MAX_SEARCH_LIST_LENGTH,
  MAX_SEARCH_PAGE_SIZE,
  SEARCH_QUERY_PARAM_KEYS,
  SEARCH_SORTS,
  buildSearchHref,
  buildSearchPath,
  countActiveSearchFilters,
  formatSearchQueryString,
  hasActiveSearchFilters,
  normalizeSearchFilters,
  parseQueryToFilters,
  serializeFiltersToQuery,
} from '../src/server/domain/search/query-state.ts';
import {
  buildPaginationModel,
  buildSearchPagination,
  buildSearchTotalCountPayload,
  buildTotalCountPayload,
} from '../src/server/domain/search/pagination.ts';
import {
  SEARCH_EMPTY_FILTERED_KEY,
  SEARCH_EMPTY_KEY,
  buildSearchEmptyState,
} from '../src/server/domain/search/empty-state.ts';
import {
  DISCOVERY_DICTIONARY,
  DISCOVERY_MESSAGE_KEYS,
  getDiscoveryStrings,
} from '../src/server/domain/discovery/dictionary.ts';
import { getDirection } from '../src/server/i18n/locale.ts';

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

/** Representative filter set exercising every parameter at once. */
const FULL_FILTERS = Object.freeze({
  q: 'saffron rice',
  ingredient: 'butter',
  country: 'iran',
  category: 'main-courses',
  difficulty: 'medium',
  diet: Object.freeze(['gluten-free', 'vegetarian']),
  exclude: Object.freeze(['milk', 'nuts']),
  minPrep: 10,
  maxPrep: 60,
  minCook: 5,
  maxCook: 90,
  minTime: 20,
  maxTime: 120,
  minServings: 2,
  maxServings: 6,
  minRating: 4.5,
  minPopularity: 70,
  premium: 'free',
  sort: 'rating',
  page: 3,
  pageSize: 24,
});

/* -------------------------------------------------------------------------- */
/* Round-trip                                                                 */
/* -------------------------------------------------------------------------- */

test('parseQueryToFilters and serializeFiltersToQuery are inverse for a representative filter set', () => {
  const query = serializeFiltersToQuery(FULL_FILTERS);

  // Parsing the serialized query yields the exact original filter object.
  assert.deepEqual(parseQueryToFilters(query), FULL_FILTERS);

  // Serializing the parsed query yields the exact same string (no drift).
  assert.equal(serializeFiltersToQuery(parseQueryToFilters(query)), query);

  // Also holds when the query is fed as a URLSearchParams or record and when
  // it carries a leading '?' or a full path.
  assert.deepEqual(parseQueryToFilters(`?${query}`), FULL_FILTERS);
  assert.deepEqual(parseQueryToFilters(new URLSearchParams(query)), FULL_FILTERS);
  assert.deepEqual(
    parseQueryToFilters(`/fa/search?${query}`),
    FULL_FILTERS,
  );

  // Every key in the canonical order is present exactly once.
  for (const key of SEARCH_QUERY_PARAM_KEYS) {
    assert.ok(query.includes(`${key}=`), `expected ${key} in serialized query`);
  }
});

test('round-trip holds for defaults, single-field filters and every sort', () => {
  // All-default filters serialize to the empty string.
  assert.equal(serializeFiltersToQuery(DEFAULT_SEARCH_FILTERS), '');
  assert.equal(serializeFiltersToQuery({}), '');
  assert.equal(serializeFiltersToQuery(null), '');
  assert.equal(serializeFiltersToQuery(undefined), '');
  assert.deepEqual(parseQueryToFilters(''), DEFAULT_SEARCH_FILTERS);

  // Explicit defaults are omitted, so they round-trip to DEFAULT_SEARCH_FILTERS.
  assert.equal(
    serializeFiltersToQuery({
      q: '',
      ingredient: '',
      country: '',
      category: '',
      difficulty: '',
      diet: [],
      exclude: [],
      minPrep: null,
      maxPrep: null,
      minCook: null,
      maxCook: null,
      minTime: null,
      maxTime: null,
      minServings: null,
      maxServings: null,
      minRating: null,
      minPopularity: null,
      premium: '',
      sort: 'relevance',
      page: 1,
      pageSize: 12,
    }),
    '',
  );

  const singles = [
    { q: 'rice' },
    { ingredient: 'saffron' },
    { country: 'italy' },
    { category: 'desserts' },
    { difficulty: 'hard' },
    { diet: ['vegan'] },
    { exclude: ['gluten'] },
    { minPrep: 0 },
    { maxPrep: 15 },
    { minCook: 0 },
    { maxCook: 30 },
    { minTime: 45 },
    { maxTime: 60 },
    { minServings: 2 },
    { maxServings: 8 },
    { minRating: 4.25 },
    { minPopularity: 0 },
    { premium: 'premium' },
    { page: 2 },
    { pageSize: MAX_SEARCH_PAGE_SIZE },
    ...SEARCH_SORTS.map((sort) => ({ sort })),
  ];
  for (const partial of singles) {
    const expected = normalizeSearchFilters(partial);
    const query = serializeFiltersToQuery(partial);
    assert.deepEqual(parseQueryToFilters(query), expected, JSON.stringify(partial));
    assert.equal(serializeFiltersToQuery(expected), query);
  }
});

test('serialization is canonical: sorted lists, fixed parameter order, defaults omitted', () => {
  assert.equal(
    serializeFiltersToQuery({ q: 'rice', country: 'iran', page: 2 }),
    'q=rice&country=iran&page=2',
  );
  // List order in the input does not matter; output is sorted and de-duplicated.
  assert.equal(
    serializeFiltersToQuery({ diet: ['vegetarian', 'gluten-free', 'vegetarian'] }),
    'diet=gluten-free%2Cvegetarian',
  );
  assert.equal(
    serializeFiltersToQuery({ exclude: ['nuts', 'milk'] }),
    'exclude=milk%2Cnuts',
  );
  // Whitespace in free text is collapsed.
  assert.equal(
    serializeFiltersToQuery({ q: '  saffron   rice  ' }),
    'q=saffron+rice',
  );
  // Unicode (Persian) text round-trips.
  const persian = normalizeSearchFilters({ q: 'قورمه سبزی', country: 'iran' });
  const persianQuery = serializeFiltersToQuery(persian);
  assert.deepEqual(parseQueryToFilters(persianQuery), persian);
  assert.equal(formatSearchQueryString(persian), `?${persianQuery}`);
});

/* -------------------------------------------------------------------------- */
/* Malformed / unknown input                                                  */
/* -------------------------------------------------------------------------- */

test('malformed or unknown query parameters are ignored safely with defaults applied', () => {
  const malformed =
    '?unknown=1&utm_source=x&__proto__=polluted&constructor=bad' +
    '&page=abc&pageSize=-3&minTime=-5&maxTime=1.5&minPrep=NaN&maxPrep=1e3' +
    '&minCook=Infinity&maxCook=999999999999999999999999' +
    '&minServings=two&maxServings=%20&minRating=9&minPopularity=101' +
    '&difficulty=spicy&premium=maybe&sort=random&country=IRAN!!' +
    '&category=../../etc&diet=,,,;&exclude=__&q=%20%20%20';

  const parsed = parseQueryToFilters(malformed);
  assert.deepEqual(parsed, DEFAULT_SEARCH_FILTERS);

  // Unknown keys never leak into the parsed object.
  assert.deepEqual(Object.keys(parsed).sort(), Object.keys(DEFAULT_SEARCH_FILTERS).sort());

  // Non-string / empty inputs also yield defaults, never throw.
  for (const input of [null, undefined, '', '?', 42, true, [], {}, new URLSearchParams()]) {
    assert.deepEqual(parseQueryToFilters(input), DEFAULT_SEARCH_FILTERS, String(input));
  }
});

test('partially valid queries keep the valid fields and default the rest', () => {
  const parsed = parseQueryToFilters(
    '?q=stew&page=0&minTime=abc&maxTime=60&difficulty=HARD&sort=RATING&country=Italy' +
      '&pageSize=999&minRating=6&maxRating=1&premium=FREE&diet=vegan,bad..slug,vegan',
  );
  assert.equal(parsed.q, 'stew');
  assert.equal(parsed.page, 1); // 0 is below the minimum -> default
  assert.equal(parsed.minTime, null); // non-numeric -> default
  assert.equal(parsed.maxTime, 60);
  assert.equal(parsed.difficulty, 'hard'); // case-insensitive
  assert.equal(parsed.sort, 'rating');
  assert.equal(parsed.country, 'italy');
  assert.equal(parsed.pageSize, MAX_SEARCH_PAGE_SIZE); // clamped, not rejected
  assert.equal(parsed.minRating, null); // out of 0..5 -> default
  assert.equal(parsed.premium, 'free');
  assert.deepEqual(parsed.diet, ['vegan']); // invalid slug dropped, duplicates removed
  assert.equal(parsed.maxRating, undefined); // unknown key ignored
});

test('repeated parameters and string[] searchParams records are accepted', () => {
  const fromParams = parseQueryToFilters(
    new URLSearchParams('diet=vegan&diet=vegetarian&q=first&q=second&page=2&page=3'),
  );
  assert.deepEqual(fromParams.diet, ['vegan', 'vegetarian']);
  assert.equal(fromParams.q, 'first'); // first non-empty scalar wins
  assert.equal(fromParams.page, 2);

  // Next.js `searchParams` shape: string | string[] | undefined.
  const fromRecord = parseQueryToFilters({
    q: 'rice',
    diet: ['vegan', 'gluten-free'],
    exclude: ['milk,nuts', 'egg'],
    page: '2',
    unknown: 'ignored',
  });
  assert.equal(fromRecord.q, 'rice');
  assert.deepEqual(fromRecord.diet, ['gluten-free', 'vegan']);
  assert.deepEqual(fromRecord.exclude, ['egg', 'milk', 'nuts']);
  assert.equal(fromRecord.page, 2);

  // Defensive coercion: scalars become text, while non-string junk inside
  // arrays is dropped.
  const withJunk = parseQueryToFilters({
    q: 42,
    diet: [null, undefined, 'vegan', 7],
    page: [undefined, '', '4'],
  });
  assert.equal(withJunk.q, '42');
  assert.deepEqual(withJunk.diet, ['7', 'vegan']);
  assert.equal(withJunk.page, 4);
});

test('list filters are capped and text values are length-bounded', () => {
  const many = Array.from({ length: MAX_SEARCH_LIST_LENGTH + 5 }, (_, i) => `diet-${i}`);
  const parsed = parseQueryToFilters({ diet: many });
  assert.equal(parsed.diet.length, MAX_SEARCH_LIST_LENGTH);

  const longText = 'a'.repeat(500);
  const bounded = parseQueryToFilters({ q: longText });
  assert.equal(bounded.q.length, 120);
  // Canonicalisation is idempotent, so serialization still round-trips.
  assert.deepEqual(parseQueryToFilters(serializeFiltersToQuery(bounded)), bounded);
});

/* -------------------------------------------------------------------------- */
/* Locale independence                                                        */
/* -------------------------------------------------------------------------- */

test('the serialized query string is locale-independent so the same URL works in en and fa', () => {
  const query = serializeFiltersToQuery(FULL_FILTERS);

  // The serializer has no locale input; hrefs differ only by the path prefix.
  const enHref = buildSearchHref('en', FULL_FILTERS);
  const faHref = buildSearchHref('fa', FULL_FILTERS);
  assert.equal(enHref, `/en/search?${query}`);
  assert.equal(faHref, `/fa/search?${query}`);
  assert.equal(enHref.split('?')[1], faHref.split('?')[1]);
  assert.equal(buildSearchPath('en'), '/en/search');
  assert.equal(buildSearchPath('fa'), '/fa/search');

  // Parsing either locale's href yields identical filters.
  assert.deepEqual(parseQueryToFilters(enHref), FULL_FILTERS);
  assert.deepEqual(parseQueryToFilters(faHref), FULL_FILTERS);

  // The default state has no query in either locale.
  assert.equal(buildSearchHref('en', {}), '/en/search');
  assert.equal(buildSearchHref('fa', {}), '/fa/search');

  // Unknown locales fall back to English, never break serialization.
  assert.equal(buildSearchHref('de', { q: 'rice' }), '/en/search?q=rice');

  // No locale token leaks into the query string itself.
  for (const token of ['locale=', 'lang=', 'en=', 'fa=']) {
    assert.equal(query.includes(token), false);
  }
});

/* -------------------------------------------------------------------------- */
/* Pagination and total count                                                 */
/* -------------------------------------------------------------------------- */

test('pagination controls produce correct page numbers for middle, first, last and out-of-range pages', () => {
  // 26 results, 10 per page -> 3 pages; page 2 covers rows 11..20.
  const second = buildPaginationModel({ page: 2, pageSize: 10, total: 26 });
  assert.equal(second.kind, 'pagination');
  assert.equal(second.page, 2);
  assert.equal(second.requestedPage, 2);
  assert.equal(second.totalPages, 3);
  assert.deepEqual(second.pages, [1, 2, 3]);
  assert.deepEqual(
    second.items.map((item) => (item.type === 'page' ? item.page : '…')),
    [1, 2, 3],
  );
  assert.equal(second.items.filter((item) => item.current).length, 1);
  assert.equal(second.items.find((item) => item.current).page, 2);
  assert.equal(second.hasPreviousPage, true);
  assert.equal(second.hasNextPage, true);
  assert.equal(second.previousPage, 1);
  assert.equal(second.nextPage, 3);
  assert.deepEqual(second.range, { from: 11, to: 20 });

  // First page: no previous.
  const first = buildPaginationModel({ page: 1, pageSize: 10, total: 26 });
  assert.equal(first.hasPreviousPage, false);
  assert.equal(first.previousPage, null);
  assert.equal(first.nextPage, 2);
  assert.deepEqual(first.range, { from: 1, to: 10 });

  // Last (partial) page: 21..26.
  const last = buildPaginationModel({ page: 3, pageSize: 10, total: 26 });
  assert.equal(last.hasPreviousPage, true);
  assert.equal(last.hasNextPage, false);
  assert.equal(last.nextPage, null);
  assert.deepEqual(last.range, { from: 21, to: 26 });

  // Page beyond the end is clamped for the controls but remembered as requested.
  const beyond = buildPaginationModel({ page: 99, pageSize: 10, total: 26 });
  assert.equal(beyond.requestedPage, 99);
  assert.equal(beyond.page, 3);
  assert.equal(beyond.hasNextPage, false);
  assert.equal(beyond.nextPage, null);
  assert.equal(beyond.previousPage, 2);
  assert.deepEqual(beyond.range, { from: 21, to: 26 });

  // Exactly one full page, and an exact multiple of the page size.
  const exact = buildPaginationModel({ page: 2, pageSize: 5, total: 10 });
  assert.equal(exact.totalPages, 2);
  assert.deepEqual(exact.range, { from: 6, to: 10 });

  // Invalid inputs fall back to defaults rather than producing NaN pages.
  const junk = buildPaginationModel({ page: Number.NaN, pageSize: -1, total: -5 });
  assert.equal(junk.page, 1);
  assert.equal(junk.pageSize, 12);
  assert.equal(junk.total, 0);
  assert.equal(junk.totalPages, 0);
});

test('pagination window uses ellipses for large page counts', () => {
  const middle = buildPaginationModel({ page: 5, pageSize: 10, total: 100, maxLinks: 7 });
  assert.equal(middle.totalPages, 10);
  assert.deepEqual(
    middle.items.map((item) => (item.type === 'page' ? item.page : '…')),
    [1, '…', 3, 4, 5, 6, 7, '…', 10],
  );
  assert.equal(middle.items.filter((item) => item.current).length, 1);
  assert.equal(middle.items.find((item) => item.current).page, 5);

  const start = buildPaginationModel({ page: 1, pageSize: 10, total: 100, maxLinks: 7 });
  assert.deepEqual(
    start.items.map((item) => (item.type === 'page' ? item.page : '…')),
    [1, 2, 3, 4, 5, 6, '…', 10],
  );

  const end = buildPaginationModel({ page: 10, pageSize: 10, total: 100, maxLinks: 7 });
  assert.deepEqual(
    end.items.map((item) => (item.type === 'page' ? item.page : '…')),
    [1, '…', 5, 6, 7, 8, 9, 10],
  );
  // Every window contains the current page and at most maxLinks numeric links.
  for (const page of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
    const model = buildPaginationModel({ page, pageSize: 10, total: 100, maxLinks: 7 });
    const numeric = model.items.filter((item) => item.type === 'page');
    assert.ok(numeric.length <= 7, `page ${page} shows ${numeric.length} links`);
    assert.equal(numeric.filter((item) => item.current).length, 1);
    assert.equal(numeric.find((item) => item.current).page, page);
    assert.equal(numeric[0].page, 1);
    assert.equal(numeric[numeric.length - 1].page, 10);
    assert.equal(model.pages.length, numeric.length);
  }
  // Every numeric item carries a label matching its page number.
  for (const item of end.items) {
    if (item.type === 'page') assert.equal(item.label, String(item.page));
  }
});

test('total-count display payload carries localized text, range and zero-state fields', () => {
  const en = buildTotalCountPayload('en', { page: 2, pageSize: 10, total: 26 });
  assert.equal(en.kind, 'result-count');
  assert.equal(en.locale, 'en');
  assert.equal(en.direction, 'ltr');
  assert.equal(en.total, 26);
  assert.equal(en.page, 2);
  assert.equal(en.totalPages, 3);
  assert.equal(en.from, 11);
  assert.equal(en.to, 20);
  assert.equal(en.hasResults, true);
  assert.equal(en.key, 'search.resultsCount');
  assert.equal(en.text, '26 recipes found');
  assert.equal(en.rangeKey, 'search.resultsRange');
  assert.equal(en.rangeText, 'Showing 11 to 20 of 26');

  // The primary sentence uses the TOTAL, not the rows visible on the page.
  assert.match(en.text, /26/);
  assert.doesNotMatch(en.text, /10|12/);

  const fa = buildTotalCountPayload('fa', { page: 2, pageSize: 10, total: 26 });
  assert.equal(fa.locale, 'fa');
  assert.equal(fa.direction, 'rtl');
  assert.equal(fa.key, 'search.resultsCount');
  assert.equal(fa.text, DISCOVERY_DICTIONARY.fa['search.resultsCount'].replace('{count}', '26'));
  assert.match(fa.text, /[\u0600-\u06FF]/);
  assert.equal(fa.rangeText, DISCOVERY_DICTIONARY.fa['search.resultsRange']
    .replace('{from}', '11')
    .replace('{to}', '20')
    .replace('{total}', '26'));

  // Singular wording for exactly one match.
  const single = buildTotalCountPayload('en', { page: 1, pageSize: 10, total: 1 });
  assert.equal(single.key, 'search.resultsCountOne');
  assert.equal(single.text, '1 recipe found');

  // Zero results: no range sentence, count still displayed.
  const zero = buildTotalCountPayload('en', { page: 1, pageSize: 10, total: 0 });
  assert.equal(zero.hasResults, false);
  assert.equal(zero.total, 0);
  assert.equal(zero.totalPages, 0);
  assert.equal(zero.from, 0);
  assert.equal(zero.to, 0);
  assert.equal(zero.key, 'search.resultsCount');
  assert.equal(zero.text, '0 recipes found');
  assert.equal(zero.rangeText, '');
});

test('search pagination hrefs preserve filters and change only the page', () => {
  const filters = normalizeSearchFilters({ q: 'rice', country: 'iran', page: 2, pageSize: 10 });
  const paging = buildSearchPagination('en', filters, 26);

  assert.equal(paging.locale, 'en');
  assert.equal(paging.direction, 'ltr');
  assert.equal(paging.page, 2);
  assert.deepEqual(paging.pages, [1, 2, 3]);
  assert.equal(paging.previousHref, '/en/search?q=rice&country=iran&pageSize=10');
  assert.equal(paging.nextHref, '/en/search?q=rice&country=iran&page=3&pageSize=10');
  assert.deepEqual(
    paging.items.map((item) => (item.type === 'page' ? item.href : '…')),
    [
      '/en/search?q=rice&country=iran&pageSize=10',
      '/en/search?q=rice&country=iran&page=2&pageSize=10',
      '/en/search?q=rice&country=iran&page=3&pageSize=10',
    ],
  );
  // Following any generated href keeps every filter intact.
  assert.deepEqual(parseQueryToFilters(paging.nextHref), {
    ...filters,
    page: 3,
  });

  // Persian pagination uses the same query string under /fa.
  const faPaging = buildSearchPagination('fa', filters, 26);
  assert.equal(faPaging.direction, 'rtl');
  assert.equal(faPaging.nextHref.split('?')[1], paging.nextHref.split('?')[1]);
  assert.ok(faPaging.nextHref.startsWith('/fa/search?'));

  // Single page / empty: no previous or next hrefs.
  const single = buildSearchPagination('en', { q: 'rice' }, 3);
  assert.equal(single.previousHref, null);
  assert.equal(single.nextHref, null);
  const empty = buildSearchPagination('en', { q: 'rice' }, 0);
  assert.equal(empty.totalPages, 0);
  assert.equal(empty.previousHref, null);
  assert.equal(empty.nextHref, null);
  assert.deepEqual(empty.items, []);
});

test('search total-count payload follows the filters page and pageSize', () => {
  const payload = buildSearchTotalCountPayload('fa', { page: 2, pageSize: 5, q: 'rice' }, 11);
  assert.equal(payload.total, 11);
  assert.equal(payload.page, 2);
  assert.equal(payload.totalPages, 3);
  assert.equal(payload.from, 6);
  assert.equal(payload.to, 10);
  assert.equal(payload.direction, 'rtl');
});

/* -------------------------------------------------------------------------- */
/* Empty state                                                                */
/* -------------------------------------------------------------------------- */

test('empty result sets produce an informative empty-state payload in both locales', () => {
  // Unfiltered empty search (no URL parameters at all).
  const enUnfiltered = buildSearchEmptyState('en', {});
  assert.equal(enUnfiltered.kind, 'empty-state');
  assert.equal(enUnfiltered.locale, 'en');
  assert.equal(enUnfiltered.direction, 'ltr');
  assert.equal(enUnfiltered.messageKey, SEARCH_EMPTY_KEY);
  assert.equal(enUnfiltered.headingKey, 'empty.heading');
  assert.equal(enUnfiltered.heading, DISCOVERY_DICTIONARY.en['empty.heading']);
  assert.equal(enUnfiltered.message, DISCOVERY_DICTIONARY.en['search.empty']);
  assert.equal(enUnfiltered.informative, true);
  assert.equal(enUnfiltered.filtered, false);

  // Filtered empty search uses the "widen your filters" message.
  const enFiltered = buildSearchEmptyState('en', { q: 'zzz-no-match', country: 'iran' });
  assert.equal(enFiltered.messageKey, SEARCH_EMPTY_FILTERED_KEY);
  assert.equal(enFiltered.message, DISCOVERY_DICTIONARY.en['search.emptyFiltered']);
  assert.equal(enFiltered.informative, true);
  assert.equal(enFiltered.filtered, true);
  assert.notEqual(enFiltered.message, enUnfiltered.message);

  // Persian payload is right-to-left with Persian text.
  const faFiltered = buildSearchEmptyState('fa', { q: 'zzz-no-match' });
  assert.equal(faFiltered.locale, 'fa');
  assert.equal(faFiltered.direction, 'rtl');
  assert.equal(faFiltered.messageKey, SEARCH_EMPTY_FILTERED_KEY);
  assert.equal(faFiltered.message, DISCOVERY_DICTIONARY.fa['search.emptyFiltered']);
  assert.match(faFiltered.message, /[\u0600-\u06FF]/);
  assert.equal(faFiltered.informative, true);

  const faUnfiltered = buildSearchEmptyState('fa', DEFAULT_SEARCH_FILTERS);
  assert.equal(faUnfiltered.messageKey, SEARCH_EMPTY_KEY);
  assert.equal(faUnfiltered.direction, 'rtl');
  assert.match(faUnfiltered.message, /[\u0600-\u06FF]/);

  // An unknown locale falls back to English and still yields a real payload.
  const fallback = buildSearchEmptyState('xx', {});
  assert.equal(fallback.locale, 'en');
  assert.equal(fallback.direction, 'ltr');
  assert.equal(fallback.informative, true);

  // Sort/page/pageSize alone do not count as active filters.
  assert.equal(hasActiveSearchFilters({ sort: 'time', page: 3, pageSize: 24 }), false);
  assert.equal(buildSearchEmptyState('en', { sort: 'time', page: 3 }).filtered, false);
});

/* -------------------------------------------------------------------------- */
/* Active-filter counting and dictionary                                      */
/* -------------------------------------------------------------------------- */

test('active filter count reflects each applied criterion', () => {
  assert.equal(countActiveSearchFilters({}), 0);
  assert.equal(countActiveSearchFilters(FULL_FILTERS), 20);
  assert.equal(countActiveSearchFilters({ q: 'rice', diet: ['vegan', 'vegetarian'] }), 3);
  assert.equal(hasActiveSearchFilters(FULL_FILTERS), true);
  assert.equal(hasActiveSearchFilters({}), false);
});

test('search dictionary keys exist in both locales with translated text', () => {
  const en = getDiscoveryStrings('en');
  const fa = getDiscoveryStrings('fa');
  const searchKeys = DISCOVERY_MESSAGE_KEYS.filter((key) =>
    key.startsWith('search.') || key === 'discovery.searchLink',
  );
  assert.ok(searchKeys.length >= 50, 'search strings must be registered');
  for (const key of searchKeys) {
    assert.equal(typeof en[key], 'string', `en ${key}`);
    assert.equal(typeof fa[key], 'string', `fa ${key}`);
    assert.ok(en[key].trim() !== '', `en ${key} must not be empty`);
    assert.ok(/[\u0600-\u06FF]/.test(fa[key]), `fa ${key} must be Persian`);
    assert.notEqual(en[key], fa[key], `fa ${key} must be translated`);
  }
  assert.equal(getDirection('fa'), 'rtl');
  assert.equal(getDirection('en'), 'ltr');
});
