/**
 * Tests for the deterministic discovery ranking module
 * (`src/server/domain/discovery/ranking.ts`).
 *
 * All fixtures are plain in-memory records; no database is opened. The final
 * test scans the module source to prove it has no imports, no database handle,
 * no clock access and no randomness.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  DEFAULT_CUISINE_WEIGHT,
  DEFAULT_POPULAR_WEIGHTS,
  DEFAULT_RANKING_WEIGHTS,
  DEFAULT_TRENDING_WEIGHTS,
  SEASONS,
  computePopularScore,
  computeTrendingScore,
  decayRating,
  rankFeaturedCuisines,
  rankNewest,
  rankPopular,
  rankSeasonal,
  rankTrending,
  seasonForDate,
  seasonForMonth,
} from '../src/server/domain/discovery/ranking.ts';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function ids(entries) {
  return entries.map((entry) => entry.item.id);
}

function closeTo(actual, expected, epsilon = 1e-9) {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= epsilon,
    `expected ${actual} to be within ${epsilon} of ${expected}`,
  );
}

function shuffle(list) {
  // Deterministic rotation/reversal mix: no randomness in tests.
  return [...list.slice(3), ...list.slice(0, 3)].reverse();
}

/* -------------------------------------------------------------------------- */
/* Trending and popular                                                       */
/* -------------------------------------------------------------------------- */

// Fixed fixture with known view/cook/rating values. Under the default
// trending weights (views 1, cooks 4, rating 25, prior mean 3.5, prior weight
// 5, no reference date so recency is neutral):
//   r2: 5000*1 + 20*4 + 4.13636*25 = 5183.409  (highest views)
//   r1: 1000*1 + 100*4 + 4.57317*25 = 1514.329
//   r3: 100*1 + 300*4 + 4.85484*25 = 1421.371  (most cooks + best rating)
//   r4: 0 + 0 + 3.75*25 = 93.75               (single 5-star vote, decayed)
//   r5: 0 + 0 + 3.5*25 = 87.5                 (no ratings -> prior mean)
//   r6: 0 + 0 + 3.5*25 = 87.5                 (tie with r5 -> lower id first)
const TRENDING_FIXTURE = [
  { id: 1, slug: 'one', views: 1000, cooks: 100, rating: 4.6, ratingCount: 200 },
  { id: 2, slug: 'two', views: 5000, cooks: 20, rating: 4.2, ratingCount: 50 },
  { id: 3, slug: 'three', views: 100, cooks: 300, rating: 4.9, ratingCount: 150 },
  { id: 4, slug: 'four', views: 0, cooks: 0, rating: 5, ratingCount: 1 },
  { id: 5, slug: 'five', views: 0, cooks: 0, rating: 4.9, ratingCount: 0 },
  { id: 6, slug: 'six', views: 0, cooks: 0 },
];

test('rankTrending orders a fixed fixture deterministically using views, cooks and decayed rating', () => {
  const first = rankTrending(TRENDING_FIXTURE);
  assert.deepEqual(ids(first), [2, 1, 3, 4, 5, 6]);
  assert.deepEqual(first.map((entry) => entry.rank), [1, 2, 3, 4, 5, 6]);

  // Repeating the call yields a deeply equal result.
  const second = rankTrending(TRENDING_FIXTURE);
  assert.deepEqual(second, first);

  // Input order must not affect the outcome.
  assert.deepEqual(ids(rankTrending(shuffle(TRENDING_FIXTURE))), [2, 1, 3, 4, 5, 6]);
  assert.deepEqual(ids(rankTrending([...TRENDING_FIXTURE].reverse())), [2, 1, 3, 4, 5, 6]);

  // Exact scores for known inputs (no reference date -> recency factor 1).
  const byId = new Map(first.map((entry) => [entry.item.id, entry]));
  const r2 = byId.get(2);
  closeTo(r2.score, 5183.409090909091);
  closeTo(r2.breakdown.views, 5000);
  closeTo(r2.breakdown.cooks, 20);
  closeTo(r2.breakdown.rating, 227.5 / 55);
  closeTo(r2.breakdown.engagementScore, 5183.409090909091);
  assert.equal(r2.breakdown.recencyFactor, 1);

  const r1 = byId.get(1);
  closeTo(r1.score, 1514.329268292683);
  const r3 = byId.get(3);
  closeTo(r3.score, 1421.3709677419356);
  const r4 = byId.get(4);
  closeTo(r4.score, 93.75);
  const r5 = byId.get(5);
  closeTo(r5.score, 87.5);
  const r6 = byId.get(6);
  closeTo(r6.score, 87.5);
});

test('rankTrending tie-breaks equal scores by numeric id, not input order or string order', () => {
  const tied = [
    { id: 10, views: 100, cooks: 5, rating: 4, ratingCount: 20 },
    { id: 2, views: 100, cooks: 5, rating: 4, ratingCount: 20 },
    { id: 7, views: 100, cooks: 5, rating: 4, ratingCount: 20 },
  ];
  assert.deepEqual(ids(rankTrending(tied)), [2, 7, 10]);
  assert.deepEqual(ids(rankTrending([...tied].reverse())), [2, 7, 10]);
});

test('rating decay stops a single high vote from beating a consistently rated recipe', () => {
  // Single 5-star vote decays to (1*5 + 5*3.5) / 6 = 3.75.
  closeTo(decayRating(5, 1), 3.75);
  // Omitted count is treated as one vote.
  closeTo(decayRating(5, undefined), 3.75);
  // Zero ratings fall back to the prior mean.
  closeTo(decayRating(4.9, 0), 3.5);
  // No rating value at all falls back to the prior mean.
  closeTo(decayRating(undefined, 10), 3.5);
  closeTo(decayRating(null, null), 3.5);
  // Invalid values never produce NaN.
  assert.ok(Number.isFinite(decayRating(Number.NaN, 10)));
  assert.ok(Number.isFinite(decayRating(4, Number.NaN)));
  // Ratings are clamped to 0..5 before shrinkage.
  closeTo(decayRating(9, 100), (100 * 5 + 5 * 3.5) / 105);
  closeTo(decayRating(9, 100, 3.5, 0), 5);
  closeTo(decayRating(-2, 100), 3.5);
  // Prior weight 0 disables shrinkage entirely.
  closeTo(decayRating(4.2, 3, 3.5, 0), 4.2);

  const newcomers = { id: 1, views: 0, cooks: 0, rating: 5, ratingCount: 1 };
  const veteran = { id: 2, views: 0, cooks: 0, rating: 4.5, ratingCount: 100 };
  const ranked = rankTrending([newcomers, veteran]);
  assert.deepEqual(ids(ranked), [2, 1]);
  closeTo(ranked[0].breakdown.rating, (100 * 4.5 + 5 * 3.5) / 105);
  closeTo(ranked[1].breakdown.rating, 3.75);
});

test('rankTrending applies exponential recency decay when a reference date is supplied', () => {
  const fresh = {
    id: 1,
    views: 1000,
    cooks: 0,
    rating: 4.5,
    ratingCount: 100,
    publishedAt: '2026-01-01T00:00:00.000Z',
  };
  const recent = {
    id: 2,
    views: 800,
    cooks: 0,
    rating: 4.5,
    ratingCount: 100,
    publishedAt: '2026-03-01T00:00:00.000Z',
  };

  // Without a reference date the view count wins.
  assert.deepEqual(ids(rankPopular([fresh, recent])), [1, 2]);
  assert.deepEqual(ids(rankTrending([fresh, recent])), [1, 2]);

  // On 2026-04-01, `fresh` is 90 days old (2^-3 = 1/8) and `recent` 31 days.
  const ranked = rankTrending([fresh, recent], {
    referenceDate: '2026-04-01T00:00:00.000Z',
  });
  assert.deepEqual(ids(ranked), [2, 1]);
  const byId = new Map(ranked.map((entry) => [entry.item.id, entry]));
  closeTo(byId.get(1).breakdown.recencyFactor, 2 ** (-90 / 30));
  closeTo(byId.get(2).breakdown.recencyFactor, 2 ** (-31 / 30));
  closeTo(
    byId.get(1).score,
    byId.get(1).breakdown.engagementScore * 2 ** (-90 / 30),
  );

  // A half-life of exactly 30 days halves the score after 30 days.
  const one = rankTrending(
    [
      { id: 1, views: 100, cooks: 0, rating: 4, ratingCount: 10, publishedAt: '2026-02-01T00:00:00.000Z' },
      { id: 2, views: 100, cooks: 0, rating: 4, ratingCount: 10, publishedAt: '2026-01-02T00:00:00.000Z' },
    ],
    { referenceDate: '2026-03-03T00:00:00.000Z' },
  );
  // id 1 is 30 days old -> factor 0.5; id 2 is 60 days old -> factor 0.25.
  closeTo(one[0].breakdown.recencyFactor, 0.5);
  closeTo(one[1].breakdown.recencyFactor, 0.25);
  assert.deepEqual(ids(one), [1, 2]);

  // Future publish dates are clamped to age 0 (factor 1).
  const future = rankTrending(
    [{ id: 1, views: 10, publishedAt: '2027-01-01T00:00:00.000Z' }],
    { referenceDate: '2026-01-01T00:00:00.000Z' },
  );
  assert.equal(future[0].breakdown.recencyFactor, 1);

  // Recipes without a publish date stay neutral instead of being dropped.
  const undated = rankTrending([{ id: 1, views: 10 }], {
    referenceDate: '2026-01-01T00:00:00.000Z',
  });
  assert.equal(undated[0].breakdown.recencyFactor, 1);
});

test('rankTrending accepts Date and epoch reference dates identically', () => {
  const fixture = [
    { id: 1, views: 500, publishedAt: '2026-01-01T00:00:00.000Z' },
    { id: 2, views: 400, publishedAt: '2026-03-01T00:00:00.000Z' },
  ];
  const reference = Date.parse('2026-04-01T00:00:00.000Z');
  const fromDate = rankTrending(fixture, { referenceDate: new Date(reference) });
  const fromNumber = rankTrending(fixture, { referenceDate: reference });
  const fromString = rankTrending(fixture, { referenceDate: '2026-04-01T00:00:00.000Z' });
  assert.deepEqual(fromDate, fromNumber);
  assert.deepEqual(fromNumber, fromString);
});

test('rankPopular scores all-time engagement and honours custom weights', () => {
  const ranked = rankPopular(TRENDING_FIXTURE);
  assert.deepEqual(ids(ranked), [2, 1, 3, 4, 5, 6]);
  // r2 with popular weights (views 1, cooks 3, rating 20):
  // 5000 + 60 + 4.13636*20 = 5142.727
  closeTo(ranked[0].score, 5142.727272727273);
  assert.equal(ranked[0].breakdown.recencyFactor, 1);

  // Rating-only weights reorder by decayed rating: r3 (4.855) > r1 (4.573) > r2.
  const ratingOnly = rankPopular(TRENDING_FIXTURE, {
    weights: { views: 0, cooks: 0, rating: 1 },
  });
  assert.deepEqual(ids(ratingOnly), [3, 1, 2, 4, 5, 6]);
  closeTo(ratingOnly[0].score, 4.85483870967742);

  // Cooks-only weights put r3 first, then r1, then r2.
  const cooksOnly = rankPopular(TRENDING_FIXTURE, {
    weights: { views: 0, rating: 0, cooks: 1 },
  });
  assert.deepEqual(ids(cooksOnly), [3, 1, 2, 4, 5, 6]);

  // Zero weights make every score 0, so the id tie-break decides.
  const zeroed = rankPopular(
    [TRENDING_FIXTURE[2], TRENDING_FIXTURE[0], TRENDING_FIXTURE[1]],
    { weights: { views: 0, cooks: 0, rating: 0 } },
  );
  assert.deepEqual(ids(zeroed), [1, 2, 3]);
  assert.ok(zeroed.every((entry) => entry.score === 0));
});

test('popular and trending scores sanitize malformed metrics without throwing', () => {
  const malformed = {
    id: 99,
    views: Number.NaN,
    cooks: -50,
    rating: 'five',
    ratingCount: Number.POSITIVE_INFINITY,
    publishedAt: { not: 'a date' },
  };
  const popular = computePopularScore(malformed);
  const trending = computeTrendingScore(malformed, { referenceDate: '2026-01-01' });
  for (const breakdown of [popular, trending]) {
    assert.equal(breakdown.views, 0);
    assert.equal(breakdown.cooks, 0);
    closeTo(breakdown.rating, 3.5);
    assert.ok(Number.isFinite(breakdown.score));
    assert.ok(Number.isFinite(breakdown.engagementScore));
  }
  closeTo(popular.score, 3.5 * DEFAULT_POPULAR_WEIGHTS.rating);
  closeTo(trending.score, 3.5 * DEFAULT_TRENDING_WEIGHTS.rating);

  // Null/undefined recipes are also safe.
  assert.ok(Number.isFinite(computePopularScore(null).score));
  assert.ok(Number.isFinite(computeTrendingScore(undefined).score));
  assert.equal(computeTrendingScore(null, null).recencyFactor, 1);
});

test('limit truncates ranked results and assigns ranks from 1', () => {
  assert.deepEqual(ids(rankTrending(TRENDING_FIXTURE, { limit: 2 })), [2, 1]);
  assert.deepEqual(
    rankTrending(TRENDING_FIXTURE, { limit: 2 }).map((entry) => entry.rank),
    [1, 2],
  );
  assert.deepEqual(rankPopular(TRENDING_FIXTURE, { limit: 0 }), []);
  assert.deepEqual(rankPopular(TRENDING_FIXTURE, { limit: -5 }), []);
  assert.deepEqual(rankPopular(TRENDING_FIXTURE, { limit: Number.NaN }).length, 6);
  assert.equal(rankPopular(TRENDING_FIXTURE, { limit: 3 }).length, 3);
});

/* -------------------------------------------------------------------------- */
/* Newest                                                                     */
/* -------------------------------------------------------------------------- */

test('rankNewest orders by publish date descending and skips unpublished recipes', () => {
  const fixture = [
    { id: 1, publishedAt: '2026-01-12T08:00:00.000Z' },
    { id: 2, publishedAt: '2026-03-05T10:00:00.000Z' },
    { id: 3, publishedAt: '2026-02-20T00:00:00.000Z' },
    { id: 4, publishedAt: null },
    { id: 5, publishedAt: 'not-a-date' },
    { id: 6, publishedAt: '2026-03-05T10:00:00.000Z' },
    { id: 7 },
    { id: 8, publishedAt: '' },
  ];
  const ranked = rankNewest(fixture);
  // Publish dates desc; ids 2 and 6 share an instant -> id 2 first; 4, 5, 7, 8 skipped.
  assert.deepEqual(ids(ranked), [2, 6, 3, 1]);
  assert.deepEqual(ranked.map((entry) => entry.rank), [1, 2, 3, 4]);

  closeTo(ranked[0].score, Date.parse('2026-03-05T10:00:00.000Z'));
  assert.equal(ranked[0].breakdown.publishedAt, '2026-03-05T10:00:00.000Z');
  assert.equal(ranked[3].breakdown.publishedAt, '2026-01-12T08:00:00.000Z');

  // Input order does not matter.
  assert.deepEqual(ids(rankNewest([...fixture].reverse())), [2, 6, 3, 1]);

  // Timezone offsets are compared as instants, not as strings.
  const offsets = rankNewest([
    { id: 1, publishedAt: '2026-03-05T10:00:00+02:00' }, // 08:00Z
    { id: 2, publishedAt: '2026-03-05T09:00:00Z' },
  ]);
  assert.deepEqual(ids(offsets), [2, 1]);

  // Date objects and epoch numbers are accepted too.
  const typed = rankNewest([
    { id: 1, publishedAt: new Date('2026-01-01T00:00:00Z') },
    { id: 2, publishedAt: Date.parse('2026-02-01T00:00:00Z') },
  ]);
  assert.deepEqual(ids(typed), [1, 2].reverse());

  assert.deepEqual(ids(rankNewest(fixture, { limit: 2 })), [2, 6]);
});

/* -------------------------------------------------------------------------- */
/* Seasonal                                                                   */
/* -------------------------------------------------------------------------- */

test('seasonForMonth maps calendar months and hemispheres; invalid input returns null', () => {
  const expectedNorthern = {
    1: 'winter',
    2: 'winter',
    3: 'spring',
    4: 'spring',
    5: 'spring',
    6: 'summer',
    7: 'summer',
    8: 'summer',
    9: 'autumn',
    10: 'autumn',
    11: 'autumn',
    12: 'winter',
  };
  for (const [month, season] of Object.entries(expectedNorthern)) {
    assert.equal(seasonForMonth(Number(month)), season);
  }
  assert.equal(seasonForMonth(7, 'southern'), 'winter');
  assert.equal(seasonForMonth(1, 'southern'), 'summer');
  assert.equal(seasonForMonth(4, 'southern'), 'autumn');
  assert.equal(seasonForMonth(10, 'southern'), 'spring');
  assert.equal(seasonForMonth(7, 'unknown-hemisphere'), 'summer');
  assert.equal(seasonForMonth(0), null);
  assert.equal(seasonForMonth(13), null);
  assert.equal(seasonForMonth(Number.NaN), null);
  assert.equal(seasonForMonth('7'), null);
  assert.equal(seasonForDate('not-a-date'), null);
  assert.equal(seasonForDate(null), null);
  assert.equal(seasonForDate(undefined), null);
  assert.equal(seasonForDate('2026-07-15T12:00:00.000Z'), 'summer');
  assert.equal(seasonForDate('2026-07-15T12:00:00.000Z', 'southern'), 'winter');
  assert.deepEqual([...SEASONS], ['spring', 'summer', 'autumn', 'winter']);
});

test('rankSeasonal selects recipes for the period derived from the supplied reference date', () => {
  const fixture = [
    { id: 1, isSeasonal: true, season: 'summer', tags: ['seasonal'], views: 300 },
    { id: 2, isSeasonal: true, season: 'spring', tags: ['seasonal'], views: 1000 },
    { id: 3, isSeasonal: false, season: null, tags: ['seasonal'], views: 100 },
    { id: 4, isSeasonal: false, season: null, tags: ['quick', 'vegan'], views: 5000 },
    { id: 5, isSeasonal: true, season: null, tags: [], views: 10 },
    { id: 6, isSeasonal: true, season: 'winter', tags: ['seasonal'], views: 200 },
  ];

  // July -> northern summer: explicit summer (1), generic seasonal (3, 5).
  const summer = rankSeasonal(fixture, { referenceDate: '2026-07-15T12:00:00.000Z' });
  assert.deepEqual(ids(summer), [1, 3, 5]);
  assert.deepEqual(summer.map((entry) => entry.rank), [1, 2, 3]);
  assert.ok(summer.every((entry) => entry.breakdown.period === 'summer'));
  assert.equal(summer[0].breakdown.explicitSeasonMatch, true);
  assert.equal(summer[1].breakdown.explicitSeasonMatch, false);
  assert.equal(summer[1].breakdown.recipeSeason, null);
  closeTo(summer[0].score, 300 + 3.5 * DEFAULT_TRENDING_WEIGHTS.rating);

  // April -> northern spring.
  assert.deepEqual(
    ids(rankSeasonal(fixture, { referenceDate: '2026-04-15T12:00:00.000Z' })),
    [2, 3, 5],
  );
  // January -> northern winter.
  assert.deepEqual(
    ids(rankSeasonal(fixture, { referenceDate: '2026-01-15T12:00:00.000Z' })),
    [6, 3, 5],
  );
  // October -> northern autumn: no explicit autumn recipe, generic ones only.
  assert.deepEqual(
    ids(rankSeasonal(fixture, { referenceDate: '2026-10-15T12:00:00.000Z' })),
    [3, 5],
  );

  // Same July date in the southern hemisphere is winter.
  const southern = rankSeasonal(fixture, {
    referenceDate: '2026-07-15T12:00:00.000Z',
    hemisphere: 'southern',
  });
  assert.deepEqual(ids(southern), [6, 3, 5]);
  assert.ok(southern.every((entry) => entry.breakdown.period === 'winter'));

  // Southern January is summer.
  assert.deepEqual(
    ids(
      rankSeasonal(fixture, {
        referenceDate: '2026-01-15T12:00:00.000Z',
        hemisphere: 'southern',
      }),
    ),
    [1, 3, 5],
  );

  // Explicit period overrides the date-derived season.
  assert.deepEqual(
    ids(
      rankSeasonal(fixture, {
        referenceDate: '2026-07-15T12:00:00.000Z',
        period: 'Spring',
      }),
    ),
    [2, 3, 5],
  );

  // Date objects, epoch milliseconds and ISO strings behave identically.
  const reference = Date.parse('2026-07-15T12:00:00.000Z');
  const fromDate = rankSeasonal(fixture, { referenceDate: new Date(reference) });
  const fromNumber = rankSeasonal(fixture, { referenceDate: reference });
  assert.deepEqual(fromDate, summer);
  assert.deepEqual(fromNumber, summer);
});

test('rankSeasonal excludes non-seasonal recipes and respects the seasonal tag', () => {
  const fixture = [
    { id: 1, tags: ['Seasonal'], views: 5 }, // case-insensitive tag
    { id: 2, tags: ['seasonal'], season: 'all', views: 4 }, // "all" matches any period
    { id: 3, tags: ['seasonal'], season: 'any', views: 3 }, // "any" matches any period
    { id: 4, tags: ['summer'], views: 100 }, // a bare tag is not enough
    { id: 5, isSeasonal: 1, views: 2 }, // numeric flag from a database row
    { id: 6, isSeasonal: 0, tags: [], views: 100 },
    { id: 7, tags: ['seasonal'], season: 'monsoon', views: 100 }, // unknown explicit season
  ];
  const ranked = rankSeasonal(fixture, { referenceDate: '2026-07-15T00:00:00.000Z' });
  assert.deepEqual(ids(ranked), [1, 2, 3, 5]);
});

test('rankSeasonal is empty-safe when no period can be determined or nothing matches', () => {
  const fixture = [
    { id: 1, isSeasonal: true, season: 'summer' },
    { id: 2, tags: ['quick'] },
  ];
  // No reference date and no period -> no current period -> empty array.
  assert.deepEqual(rankSeasonal(fixture), []);
  assert.deepEqual(rankSeasonal(fixture, {}), []);
  assert.deepEqual(rankSeasonal(fixture, null), []);
  // Invalid reference date -> no current period -> empty array.
  assert.deepEqual(rankSeasonal(fixture, { referenceDate: 'nope' }), []);
  // A period where nothing matches.
  assert.deepEqual(
    rankSeasonal(fixture, { referenceDate: '2026-10-15T00:00:00.000Z' }),
    [],
  );
  // No recipes at all.
  assert.deepEqual(rankSeasonal([], { referenceDate: '2026-07-15' }), []);
  // Explicit period still works without a reference date.
  assert.deepEqual(
    ids(rankSeasonal(fixture, { period: 'summer' })),
    [1],
  );
});

/* -------------------------------------------------------------------------- */
/* Featured cuisines                                                          */
/* -------------------------------------------------------------------------- */

const CUISINE_FIXTURE = [
  { id: 1, slug: 'italian', code: 'IT', name: 'Italian', recipeCount: 10 },
  { id: 2, slug: 'japanese', code: 'JP', name: 'Japanese', recipeCount: 8 },
  { id: 3, slug: 'mexican', code: 'MX', name: 'Mexican', recipeCount: 6 },
  { id: 4, slug: 'persian', code: 'IR', name: 'Persian', recipeCount: 6 },
];

test('rankFeaturedCuisines orders by recipe count with default weights and stable ties', () => {
  const ranked = rankFeaturedCuisines(CUISINE_FIXTURE);
  assert.equal(DEFAULT_CUISINE_WEIGHT, 1);
  assert.deepEqual(ids(ranked), [1, 2, 3, 4]); // mexican/persian tie -> key asc
  assert.deepEqual(ranked.map((entry) => entry.rank), [1, 2, 3, 4]);
  assert.deepEqual(ranked.map((entry) => entry.score), [10, 8, 6, 6]);
  assert.ok(ranked.every((entry) => entry.breakdown.weight === 1));
  assert.ok(ranked.every((entry) => entry.breakdown.matchedWeightKey === null));

  // Input order does not matter, including for the tied pair.
  assert.deepEqual(ids(rankFeaturedCuisines([...CUISINE_FIXTURE].reverse())), [1, 2, 3, 4]);
  assert.deepEqual(ids(rankFeaturedCuisines(shuffle(CUISINE_FIXTURE))), [1, 2, 3, 4]);
});

test('changing cuisine weights changes ordering predictably', () => {
  const bySlug = rankFeaturedCuisines(CUISINE_FIXTURE, {
    weights: { mexican: 2 },
  });
  // 10, 8, 12, 6
  assert.deepEqual(ids(bySlug), [3, 1, 2, 4]);
  assert.deepEqual(bySlug.map((entry) => entry.score), [12, 10, 8, 6]);
  assert.equal(bySlug[0].breakdown.weight, 2);
  assert.equal(bySlug[0].breakdown.matchedWeightKey, 'mexican');

  const persianBoost = rankFeaturedCuisines(CUISINE_FIXTURE, {
    weights: { persian: 3 },
  });
  // 10, 8, 6, 18
  assert.deepEqual(ids(persianBoost), [4, 1, 2, 3]);

  // Weights may be keyed by ISO code or stringified id too.
  assert.deepEqual(
    ids(rankFeaturedCuisines(CUISINE_FIXTURE, { weights: { JP: 3 } })),
    [2, 1, 3, 4],
  );
  assert.deepEqual(
    ids(rankFeaturedCuisines(CUISINE_FIXTURE, { weights: { 4: 2 } })),
    [4, 1, 2, 3],
  );

  // Slug takes precedence over code and id for the same cuisine.
  const precedence = rankFeaturedCuisines(CUISINE_FIXTURE, {
    weights: { italian: 0, IT: 9, 1: 9 },
  });
  assert.deepEqual(ids(precedence), [2, 3, 4, 1]);
  assert.equal(precedence.at(-1).score, 0);
  assert.equal(precedence.at(-1).breakdown.matchedWeightKey, 'italian');

  // A zero weight removes a cuisine from the top without dropping it.
  const zeroed = rankFeaturedCuisines(CUISINE_FIXTURE, { weights: { italian: 0 } });
  assert.deepEqual(ids(zeroed), [2, 3, 4, 1]);
  assert.deepEqual(zeroed.map((entry) => entry.score), [8, 6, 6, 0]);

  // defaultWeight scales every unconfigured cuisine.
  const scaled = rankFeaturedCuisines(CUISINE_FIXTURE, {
    weights: { persian: 4 },
    defaultWeight: 2,
  });
  // 20, 16, 12, 24
  assert.deepEqual(ids(scaled), [4, 1, 2, 3]);
  assert.deepEqual(scaled.map((entry) => entry.score), [24, 20, 16, 12]);

  // Reversing the weight change restores the original order.
  assert.deepEqual(
    ids(rankFeaturedCuisines(CUISINE_FIXTURE, { weights: { mexican: 1 } })),
    [1, 2, 3, 4],
  );
});

test('rankFeaturedCuisines supports explicit base scores, ignores invalid weights and applies limits', () => {
  // baseScore overrides recipeCount.
  const explicit = rankFeaturedCuisines([
    { id: 1, slug: 'a', recipeCount: 100, baseScore: 1 },
    { id: 2, slug: 'b', recipeCount: 2 },
  ]);
  assert.deepEqual(ids(explicit), [2, 1]);
  assert.deepEqual(explicit.map((entry) => entry.breakdown.baseScore), [2, 1]);

  // Invalid weights (NaN, negative, non-numeric, unknown keys) fall back safely.
  const invalid = rankFeaturedCuisines(CUISINE_FIXTURE, {
    weights: { italian: Number.NaN, japanese: -5, mexican: 'x', unknown: 99 },
  });
  assert.deepEqual(ids(invalid), [1, 2, 3, 4]);
  assert.ok(invalid.every((entry) => entry.breakdown.matchedWeightKey === null));

  // Non-finite/negative defaultWeight falls back to 1.
  const badDefault = rankFeaturedCuisines(CUISINE_FIXTURE, {
    defaultWeight: -3,
    weights: null,
  });
  assert.deepEqual(badDefault.map((entry) => entry.score), [10, 8, 6, 6]);

  // Missing base and recipeCount -> 0; ties still deterministic by key.
  const sparse = rankFeaturedCuisines([
    { slug: 'z' },
    { slug: 'a' },
    { slug: 'm', recipeCount: Number.NaN },
  ]);
  assert.deepEqual(sparse.map((entry) => entry.item.slug), ['a', 'm', 'z']);
  assert.ok(sparse.every((entry) => entry.score === 0));

  // Equal score and equal base -> key ascending.
  const tie = rankFeaturedCuisines(
    [
      { id: 1, slug: 'beta', recipeCount: 5 },
      { id: 2, slug: 'alpha', recipeCount: 5 },
    ],
    { weights: { beta: 2, alpha: 2 } },
  );
  assert.deepEqual(tie.map((entry) => entry.item.slug), ['alpha', 'beta']);

  // Limits.
  assert.deepEqual(
    rankFeaturedCuisines(CUISINE_FIXTURE, { limit: 2 }).map((entry) => entry.item.slug),
    ['italian', 'japanese'],
  );
  assert.deepEqual(rankFeaturedCuisines(CUISINE_FIXTURE, { limit: 0 }), []);
  assert.equal(rankFeaturedCuisines(CUISINE_FIXTURE, { limit: 99 }).length, 4);
});

/* -------------------------------------------------------------------------- */
/* Empty-state safety                                                         */
/* -------------------------------------------------------------------------- */

test('every ranking function returns an empty array for empty, null or undefined input', () => {
  const reference = { referenceDate: '2026-07-15T00:00:00.000Z' };

  for (const input of [[], null, undefined, Object.freeze([])]) {
    assert.deepEqual(rankTrending(input), []);
    assert.deepEqual(rankPopular(input), []);
    assert.deepEqual(rankNewest(input), []);
    assert.deepEqual(rankSeasonal(input, reference), []);
    assert.deepEqual(rankFeaturedCuisines(input), []);
  }

  // Arrays containing only nullish entries are filtered, not thrown on.
  const junk = [null, undefined];
  assert.deepEqual(rankTrending(junk), []);
  assert.deepEqual(rankPopular(junk), []);
  assert.deepEqual(rankNewest(junk), []);
  assert.deepEqual(rankSeasonal(junk, reference), []);
  assert.deepEqual(rankFeaturedCuisines(junk), []);

  // Options being null/undefined never throws.
  assert.deepEqual(rankTrending([], null), []);
  assert.deepEqual(rankPopular([], undefined), []);
  assert.deepEqual(rankNewest([], null), []);
  assert.deepEqual(rankFeaturedCuisines([], null), []);
});

test('ranking functions do not mutate inputs and return fresh arrays', () => {
  const input = TRENDING_FIXTURE.map((recipe) => Object.freeze({ ...recipe }));
  const snapshot = JSON.stringify(input);

  const trending = rankTrending(input);
  const popular = rankPopular(input);
  const newest = rankNewest([{ id: 1, publishedAt: '2026-01-01T00:00:00Z' }]);
  const cuisines = rankFeaturedCuisines(CUISINE_FIXTURE);

  assert.notEqual(trending, input);
  assert.notEqual(trending, rankTrending(input));
  assert.equal(JSON.stringify(input), snapshot);
  assert.equal(input[0].id, 1);
  assert.equal(popular.length, input.length);
  assert.equal(newest.length, 1);
  assert.equal(cuisines.length, CUISINE_FIXTURE.length);
});

/* -------------------------------------------------------------------------- */
/* Purity and architecture (source scan)                                      */
/* -------------------------------------------------------------------------- */

const RANKING_PATH = new URL(
  '../src/server/domain/discovery/ranking.ts',
  import.meta.url,
);
const RANKING_SOURCE = readFileSync(RANKING_PATH, 'utf8');

test('ranking module has no imports, so it cannot receive a database handle (source scan)', () => {
  // No static or dynamic imports at all.
  assert.doesNotMatch(RANKING_SOURCE, /^\s*import\s/m);
  assert.doesNotMatch(RANKING_SOURCE, /\bfrom\s+['"]/);
  assert.doesNotMatch(RANKING_SOURCE, /\bimport\s*\(/);
  assert.doesNotMatch(RANKING_SOURCE, /\brequire\s*\(/);

  // No SQLite, SQL, repository or filesystem access.
  assert.doesNotMatch(RANKING_SOURCE, /sqlite/i);
  assert.doesNotMatch(RANKING_SOURCE, /DatabaseSync/);
  assert.doesNotMatch(RANKING_SOURCE, /\.prepare\s*\(/);
  assert.doesNotMatch(RANKING_SOURCE, /\.exec\s*\(/);
  assert.doesNotMatch(RANKING_SOURCE, /\bSELECT\b|\bINSERT\b|\bUPDATE\b|\bDELETE\b/);
  assert.doesNotMatch(RANKING_SOURCE, /node:fs|readFileSync|writeFileSync|process\./);

  // No network access.
  assert.doesNotMatch(RANKING_SOURCE, /\bfetch\s*\(|http:\/\/|https:\/\//);
});

test('ranking module is deterministic: no clock reads, randomness or timers (source scan)', () => {
  assert.doesNotMatch(RANKING_SOURCE, /Date\.now\s*\(/);
  assert.doesNotMatch(RANKING_SOURCE, /new\s+Date\s*\(\s*\)/);
  assert.doesNotMatch(RANKING_SOURCE, /Math\.random\s*\(/);
  assert.doesNotMatch(RANKING_SOURCE, /setTimeout|setInterval|performance\.now/);
  // Every ranking entry point is synchronous.
  assert.doesNotMatch(RANKING_SOURCE, /\basync\b|\bawait\b/);
});

test('ranking module exports the documented pure functions', () => {
  for (const fn of [
    computePopularScore,
    computeTrendingScore,
    decayRating,
    rankFeaturedCuisines,
    rankNewest,
    rankPopular,
    rankSeasonal,
    rankTrending,
    seasonForDate,
    seasonForMonth,
  ]) {
    assert.equal(typeof fn, 'function');
  }
  assert.deepEqual(DEFAULT_RANKING_WEIGHTS, DEFAULT_TRENDING_WEIGHTS);
});
