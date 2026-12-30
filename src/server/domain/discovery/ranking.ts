/**
 * Deterministic discovery ranking (PRD sections 3.1-3.3, 25, 27).
 *
 * This module turns plain recipe and cuisine records into ordered discovery
 * shelves: trending, popular, newest, seasonal and featured cuisines. It is a
 * pure domain module:
 *
 *   - it has no imports at all, so it cannot reach a database handle, a
 *     repository, the filesystem, the network or the environment;
 *   - it never reads the clock or random numbers: every date-dependent result
 *     is driven by an explicit `referenceDate` (or an explicit `period`);
 *   - it never mutates its inputs and returns a fresh array on every call;
 *   - empty, null or malformed input yields an empty array instead of throwing.
 *
 * Ordering is total and reproducible: scores are compared descending and any
 * remaining tie is broken by a documented deterministic key (recipe id or
 * cuisine slug/code/id), never by input order or locale.
 *
 * Scoring summary
 * ---------------
 *   popular  = views * w.views + cooks * w.cooks + decayedRating * w.rating
 *   trending = popular-style engagement * recencyFactor(referenceDate)
 *   newest   = publishedAt timestamp (recipes without a publish date are
 *              excluded because they are not published yet)
 *   seasonal = seasonal recipes whose season matches the current period
 *   featured = baseScore(cuisine) * configuredWeight(cuisine)
 *
 * Rating decay is a Bayesian average: a recipe with a small number of ratings
 * is pulled towards the prior mean, so one 5-star vote does not outrank a
 * consistently well-rated recipe. `decayRating` exposes that calculation.
 */

/* -------------------------------------------------------------------------- */
/* Public types                                                               */
/* -------------------------------------------------------------------------- */

export type Season = 'spring' | 'summer' | 'autumn' | 'winter';

export const SEASONS: readonly Season[] = Object.freeze([
  'spring',
  'summer',
  'autumn',
  'winter',
]);

export type Hemisphere = 'northern' | 'southern';

/** Minimal recipe shape understood by the ranking functions. */
export interface RankableRecipe {
  readonly id: number | string;
  readonly slug?: string;
  /** Number of recipe page views (missing/invalid counts as 0). */
  readonly views?: number | null;
  /** Number of times the recipe was cooked (missing/invalid counts as 0). */
  readonly cooks?: number | null;
  /** Average food rating on a 0..5 scale. */
  readonly rating?: number | null;
  /**
   * Number of ratings behind `rating`. When omitted, a supplied rating is
   * treated as a single vote. Zero means "no ratings yet" so the decayed
   * rating equals the prior mean.
   */
  readonly ratingCount?: number | null;
  /** ISO publish date; recipes without a parseable date are unpublished. */
  readonly publishedAt?: string | Date | number | null;
  /** `true` or `1` marks a recipe as seasonal. */
  readonly isSeasonal?: boolean | number | null;
  /** Optional season name ("spring", "summer", ...); null means any season. */
  readonly season?: string | null;
  /** Tag slugs; a `seasonal` tag also marks the recipe as seasonal. */
  readonly tags?: readonly string[] | null;
}

/** Tunable weights shared by the popular and trending scores. */
export interface RankingWeights {
  readonly views: number;
  readonly cooks: number;
  readonly rating: number;
  readonly ratingPriorMean: number;
  readonly ratingPriorWeight: number;
  readonly recencyHalfLifeDays: number;
}

/** All-time popularity weights: engagement plus decayed rating. */
export const DEFAULT_POPULAR_WEIGHTS: RankingWeights = Object.freeze({
  views: 1,
  cooks: 3,
  rating: 20,
  ratingPriorMean: 3.5,
  ratingPriorWeight: 5,
  recencyHalfLifeDays: 30,
});

/** Trending weights: engagement plus decayed rating, then recency decay. */
export const DEFAULT_TRENDING_WEIGHTS: RankingWeights = Object.freeze({
  views: 1,
  cooks: 4,
  rating: 25,
  ratingPriorMean: 3.5,
  ratingPriorWeight: 5,
  recencyHalfLifeDays: 30,
});

/** Shared alias for callers that do not need to distinguish the two. */
export const DEFAULT_RANKING_WEIGHTS: RankingWeights = DEFAULT_TRENDING_WEIGHTS;

/** Default weight for a cuisine that has no configured weight. */
export const DEFAULT_CUISINE_WEIGHT = 1;

/** Detailed score inputs for popular/trending/seasonal ranking. */
export interface ScoreBreakdown {
  /** Sanitized view count. */
  readonly views: number;
  /** Sanitized cook count. */
  readonly cooks: number;
  /** Bayesian-decayed rating (0..5). */
  readonly rating: number;
  /** Weighted views + cooks + decayed rating, before recency decay. */
  readonly engagementScore: number;
  /** Recency multiplier in (0, 1]; 1 when no reference date applies. */
  readonly recencyFactor: number;
  /** Final score used for ordering. */
  readonly score: number;
}

/** One ranked item: the untouched input plus rank, score and breakdown. */
export interface RankedEntry<T, B = ScoreBreakdown> {
  readonly item: T;
  /** 1-based position in the returned (possibly limited) array. */
  readonly rank: number;
  /** Convenience copy of `breakdown.score`. */
  readonly score: number;
  readonly breakdown: B;
}

export interface RankOptions {
  /** Maximum number of entries to return; 0 yields an empty array. */
  readonly limit?: number | null;
}

export interface WeightedRankOptions extends RankOptions {
  readonly weights?: Partial<RankingWeights> | null;
}

export interface TrendingOptions extends WeightedRankOptions {
  /** "Now" for recency decay; without it recency is neutral (factor 1). */
  readonly referenceDate?: Date | string | number | null;
}

export interface SeasonalOptions extends TrendingOptions {
  /** Defaults to northern hemisphere when omitted or unknown. */
  readonly hemisphere?: Hemisphere | string | null;
  /**
   * Explicit current period (e.g. "summer"). Overrides the season derived
   * from `referenceDate`; useful for editorial previews and tests.
   */
  readonly period?: string | null;
}

export interface NewestBreakdown {
  /** Normalized ISO-8601 publish timestamp. */
  readonly publishedAt: string;
  /** Publish timestamp in milliseconds since the Unix epoch. */
  readonly publishedAtMs: number;
}

export interface SeasonalBreakdown extends ScoreBreakdown {
  /** The current period the selection was made for. */
  readonly period: string;
  /** The recipe's own season after normalization, or null. */
  readonly recipeSeason: string | null;
  /** True when the recipe names its season explicitly (not a generic tag). */
  readonly explicitSeasonMatch: boolean;
}

/** Minimal cuisine shape understood by `rankFeaturedCuisines`. */
export interface FeaturedCuisineCandidate {
  readonly id?: number | string;
  readonly slug?: string;
  readonly code?: string;
  readonly name?: string;
  readonly recipeCount?: number | null;
  /** Explicit base score; when omitted `recipeCount` is used. */
  readonly baseScore?: number | null;
}

export interface FeaturedCuisineBreakdown {
  readonly baseScore: number;
  readonly weight: number;
  /** Weight key that matched (slug, code or id), or null for the default. */
  readonly matchedWeightKey: string | null;
}

export interface FeaturedCuisineOptions extends RankOptions {
  /** Weights keyed by cuisine slug, ISO code or stringified id. */
  readonly weights?: Readonly<Record<string, number>> | null;
  /** Weight for cuisines with no matching key (default 1). */
  readonly defaultWeight?: number | null;
}

/* -------------------------------------------------------------------------- */
/* Small pure helpers                                                         */
/* -------------------------------------------------------------------------- */

const DAY_MS = 86_400_000;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Finite number or fallback. */
function finiteOr(value: unknown, fallback: number): number {
  return isFiniteNumber(value) ? value : fallback;
}

/** Non-negative finite number or fallback (used for configurable weights). */
function nonNegativeOr(value: unknown, fallback: number): number {
  return isFiniteNumber(value) && value >= 0 ? value : fallback;
}

/** Metric sanitizer: anything absent, negative or non-finite counts as 0. */
function metric(value: unknown): number {
  return isFiniteNumber(value) && value > 0 ? value : 0;
}

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function safeList<T>(input: readonly T[] | null | undefined): readonly T[] {
  return Array.isArray(input) ? input : [];
}

function normalizeHemisphere(value: unknown): Hemisphere {
  return value === 'southern' ? 'southern' : 'northern';
}

function normalizeToken(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const token = value.trim().toLowerCase();
  return token === '' ? null : token;
}

/**
 * Parses a date-like value to epoch milliseconds. Accepts a Date, an ISO-ish
 * string or a finite epoch number. Anything else returns undefined.
 */
function toTimestamp(value: unknown): number | undefined {
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? time : undefined;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return undefined;
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/** Locale-independent id comparison: numeric ids numerically, others by code unit. */
function compareIds(a: unknown, b: unknown): number {
  if (isFiniteNumber(a) && isFiniteNumber(b)) {
    if (a === b) return 0;
    return a < b ? -1 : 1;
  }
  const left = String(a ?? '');
  const right = String(b ?? '');
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function compareStrings(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function applyLimit<T>(items: T[], limit: unknown): T[] {
  if (!isFiniteNumber(limit)) return items;
  return items.slice(0, Math.max(0, Math.floor(limit)));
}

function withRanks<T, B>(entries: RankedEntry<T, B>[], limit: unknown): RankedEntry<T, B>[] {
  return applyLimit(entries, limit).map((entry, index) => ({
    item: entry.item,
    rank: index + 1,
    score: entry.score,
    breakdown: entry.breakdown,
  }));
}

function resolveWeights(
  defaults: RankingWeights,
  overrides: Partial<RankingWeights> | null | undefined,
): RankingWeights {
  const source = overrides !== null && typeof overrides === 'object' ? overrides : {};
  const halfLife = source.recencyHalfLifeDays;
  return {
    views: nonNegativeOr(source.views, defaults.views),
    cooks: nonNegativeOr(source.cooks, defaults.cooks),
    rating: nonNegativeOr(source.rating, defaults.rating),
    ratingPriorMean: clamp(
      finiteOr(source.ratingPriorMean, defaults.ratingPriorMean),
      0,
      5,
    ),
    ratingPriorWeight: nonNegativeOr(
      source.ratingPriorWeight,
      defaults.ratingPriorWeight,
    ),
    recencyHalfLifeDays:
      isFiniteNumber(halfLife) && halfLife > 0
        ? halfLife
        : defaults.recencyHalfLifeDays,
  };
}

/* -------------------------------------------------------------------------- */
/* Rating decay                                                               */
/* -------------------------------------------------------------------------- */

/**
 * Bayesian (decayed) rating on a 0..5 scale.
 *
 *   decayed = (count * rating + m * priorMean) / (count + m)
 *
 * `m` is the prior weight in "virtual votes". With no ratings (or no rating
 * value) the result is the prior mean. When `ratingCount` is omitted but a
 * rating exists, the rating is treated as one vote. Invalid inputs never
 * throw and never return NaN.
 */
export function decayRating(
  rating: unknown,
  ratingCount: unknown,
  priorMean: unknown = DEFAULT_TRENDING_WEIGHTS.ratingPriorMean,
  priorWeight: unknown = DEFAULT_TRENDING_WEIGHTS.ratingPriorWeight,
): number {
  const prior = clamp(finiteOr(priorMean, 3.5), 0, 5);
  const m = nonNegativeOr(priorWeight, 5);
  if (!isFiniteNumber(rating) || rating < 0) return prior;

  const value = clamp(rating, 0, 5);
  let count: number;
  if (ratingCount === undefined || ratingCount === null) {
    count = 1;
  } else {
    count = isFiniteNumber(ratingCount) && ratingCount > 0
      ? Math.floor(ratingCount)
      : 0;
  }

  if (m === 0) return count > 0 ? value : prior;
  return (count * value + m * prior) / (count + m);
}

/* -------------------------------------------------------------------------- */
/* Popular and trending scores                                                */
/* -------------------------------------------------------------------------- */

function metricsFor(
  recipe: RankableRecipe | null | undefined,
  weights: RankingWeights,
): Pick<ScoreBreakdown, 'views' | 'cooks' | 'rating' | 'engagementScore'> {
  const views = metric(recipe?.views);
  const cooks = metric(recipe?.cooks);
  const rating = decayRating(
    recipe?.rating,
    recipe?.ratingCount,
    weights.ratingPriorMean,
    weights.ratingPriorWeight,
  );
  const engagementScore =
    views * weights.views + cooks * weights.cooks + rating * weights.rating;
  return { views, cooks, rating, engagementScore };
}

function recencyFactorFor(
  recipe: RankableRecipe | null | undefined,
  referenceDate: unknown,
  halfLifeDays: number,
): number {
  const reference = toTimestamp(referenceDate);
  if (reference === undefined) return 1;
  const published = toTimestamp(recipe?.publishedAt);
  // A missing publish date cannot be age-decayed; leave it neutral.
  if (published === undefined) return 1;
  const ageDays = Math.max(0, (reference - published) / DAY_MS);
  if (!(halfLifeDays > 0)) return 1;
  return Math.pow(2, -ageDays / halfLifeDays);
}

/**
 * All-time popularity score: weighted views, cooks and decayed rating.
 */
export function computePopularScore(
  recipe: RankableRecipe | null | undefined,
  weights?: Partial<RankingWeights> | null,
): ScoreBreakdown {
  const resolved = resolveWeights(DEFAULT_POPULAR_WEIGHTS, weights);
  const metrics = metricsFor(recipe, resolved);
  return {
    views: metrics.views,
    cooks: metrics.cooks,
    rating: metrics.rating,
    engagementScore: metrics.engagementScore,
    recencyFactor: 1,
    score: metrics.engagementScore,
  };
}

/**
 * Trending score: the same engagement terms multiplied by an exponential
 * recency factor with the configured half-life. Without a reference date the
 * factor is 1, so the result stays deterministic.
 */
export function computeTrendingScore(
  recipe: RankableRecipe | null | undefined,
  options: Pick<TrendingOptions, 'referenceDate' | 'weights'> | null | undefined = {},
): ScoreBreakdown {
  const resolved = resolveWeights(DEFAULT_TRENDING_WEIGHTS, options?.weights);
  const metrics = metricsFor(recipe, resolved);
  const recencyFactor = recencyFactorFor(
    recipe,
    options?.referenceDate,
    resolved.recencyHalfLifeDays,
  );
  return {
    views: metrics.views,
    cooks: metrics.cooks,
    rating: metrics.rating,
    engagementScore: metrics.engagementScore,
    recencyFactor,
    score: metrics.engagementScore * recencyFactor,
  };
}

function isRankableRecipe(value: unknown): value is RankableRecipe {
  return value !== null && typeof value === 'object';
}

/**
 * Orders recipes by all-time popularity. Ties break by recipe id ascending.
 */
export function rankPopular<T extends RankableRecipe>(
  recipes: readonly T[] | null | undefined,
  options: WeightedRankOptions | null | undefined = {},
): RankedEntry<T>[] {
  const list = safeList(recipes);
  if (list.length === 0) return [];

  const entries: RankedEntry<T>[] = [];
  for (const item of list) {
    if (!isRankableRecipe(item)) continue;
    const breakdown = computePopularScore(item, options?.weights);
    entries.push({ item, rank: 0, score: breakdown.score, breakdown });
  }

  entries.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return compareIds(a.item.id, b.item.id);
  });

  return withRanks(entries, options?.limit);
}

/**
 * Orders recipes by recency-weighted trending score. Ties break by recipe id
 * ascending. When `referenceDate` is supplied, newer engagement scores higher.
 */
export function rankTrending<T extends RankableRecipe>(
  recipes: readonly T[] | null | undefined,
  options: TrendingOptions | null | undefined = {},
): RankedEntry<T>[] {
  const list = safeList(recipes);
  if (list.length === 0) return [];

  const entries: RankedEntry<T>[] = [];
  for (const item of list) {
    if (!isRankableRecipe(item)) continue;
    const breakdown = computeTrendingScore(item, options);
    entries.push({ item, rank: 0, score: breakdown.score, breakdown });
  }

  entries.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return compareIds(a.item.id, b.item.id);
  });

  return withRanks(entries, options?.limit);
}

/* -------------------------------------------------------------------------- */
/* Newest                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Orders published recipes newest-first by `publishedAt`. Recipes without a
 * parseable publish date are skipped. Equal timestamps break by id ascending.
 */
export function rankNewest<T extends RankableRecipe>(
  recipes: readonly T[] | null | undefined,
  options: RankOptions | null | undefined = {},
): RankedEntry<T, NewestBreakdown>[] {
  const list = safeList(recipes);
  if (list.length === 0) return [];

  const entries: RankedEntry<T, NewestBreakdown>[] = [];
  for (const item of list) {
    if (!isRankableRecipe(item)) continue;
    const publishedAtMs = toTimestamp(item.publishedAt);
    if (publishedAtMs === undefined) continue;
    entries.push({
      item,
      rank: 0,
      score: publishedAtMs,
      breakdown: {
        publishedAt: new Date(publishedAtMs).toISOString(),
        publishedAtMs,
      },
    });
  }

  entries.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return compareIds(a.item.id, b.item.id);
  });

  return withRanks(entries, options?.limit);
}

/* -------------------------------------------------------------------------- */
/* Seasonal                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Maps a calendar month (1..12, UTC) to a meteorological season. Returns null
 * for anything that is not a valid month. The southern hemisphere flips the
 * northern mapping.
 */
export function seasonForMonth(
  month: unknown,
  hemisphere: Hemisphere | string | null | undefined = 'northern',
): Season | null {
  if (!isFiniteNumber(month)) return null;
  const value = Math.trunc(month);
  if (value < 1 || value > 12) return null;

  let season: Season;
  if (value === 12 || value <= 2) season = 'winter';
  else if (value <= 5) season = 'spring';
  else if (value <= 8) season = 'summer';
  else season = 'autumn';

  if (normalizeHemisphere(hemisphere) === 'southern') {
    if (season === 'winter') return 'summer';
    if (season === 'summer') return 'winter';
    if (season === 'spring') return 'autumn';
    return 'spring';
  }
  return season;
}

/**
 * Derives the current season from an explicit reference date. Returns null
 * when the date is missing or unparseable; the module never reads the clock.
 */
export function seasonForDate(
  referenceDate: Date | string | number | null | undefined,
  hemisphere: Hemisphere | string | null | undefined = 'northern',
): Season | null {
  const timestamp = toTimestamp(referenceDate);
  if (timestamp === undefined) return null;
  const month = new Date(timestamp).getUTCMonth() + 1;
  return seasonForMonth(month, hemisphere);
}

function isSeasonalRecipe(recipe: RankableRecipe): boolean {
  if (recipe.isSeasonal === true || recipe.isSeasonal === 1) return true;
  const tags = Array.isArray(recipe.tags) ? recipe.tags : [];
  for (const tag of tags) {
    if (typeof tag === 'string' && tag.trim().toLowerCase() === 'seasonal') {
      return true;
    }
  }
  return false;
}

function resolvePeriod(
  options: SeasonalOptions | null | undefined,
  hemisphere: Hemisphere,
): string | null {
  const explicit = normalizeToken(options?.period);
  if (explicit !== null) return explicit;
  return seasonForDate(options?.referenceDate, hemisphere);
}

/**
 * Selects recipes for the current seasonal period and orders them by trending
 * score (using the same reference date), with explicit season matches ahead
 * of generically tagged recipes on ties, then id ascending.
 *
 * A recipe is eligible when it is flagged seasonal (`isSeasonal` true/1 or a
 * `seasonal` tag) AND its optional `season` field is empty, `"all"`, `"any"`,
 * or equal to the current period. The current period is `options.period` when
 * given, otherwise the season derived from `options.referenceDate`. When
 * neither yields a period, an empty array is returned.
 */
export function rankSeasonal<T extends RankableRecipe>(
  recipes: readonly T[] | null | undefined,
  options: SeasonalOptions | null | undefined = {},
): RankedEntry<T, SeasonalBreakdown>[] {
  const list = safeList(recipes);
  if (list.length === 0) return [];

  const hemisphere = normalizeHemisphere(options?.hemisphere);
  const period = resolvePeriod(options, hemisphere);
  if (period === null) return [];

  const entries: RankedEntry<T, SeasonalBreakdown>[] = [];
  for (const item of list) {
    if (!isRankableRecipe(item)) continue;
    if (!isSeasonalRecipe(item)) continue;

    const recipeSeason = normalizeToken(item.season);
    const explicitSeasonMatch =
      recipeSeason !== null && recipeSeason !== 'all' && recipeSeason !== 'any';
    if (explicitSeasonMatch && recipeSeason !== period) continue;

    const base = computeTrendingScore(item, options);
    entries.push({
      item,
      rank: 0,
      score: base.score,
      breakdown: {
        ...base,
        period,
        recipeSeason,
        explicitSeasonMatch,
      },
    });
  }

  entries.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.breakdown.explicitSeasonMatch !== b.breakdown.explicitSeasonMatch) {
      return a.breakdown.explicitSeasonMatch ? -1 : 1;
    }
    return compareIds(a.item.id, b.item.id);
  });

  return withRanks(entries, options?.limit);
}

/* -------------------------------------------------------------------------- */
/* Featured cuisines                                                          */
/* -------------------------------------------------------------------------- */

function cuisineKey(candidate: FeaturedCuisineCandidate): string {
  if (typeof candidate.slug === 'string' && candidate.slug !== '') {
    return candidate.slug;
  }
  if (typeof candidate.code === 'string' && candidate.code !== '') {
    return candidate.code;
  }
  if (candidate.id !== undefined && candidate.id !== null) {
    return String(candidate.id);
  }
  return '';
}

function cuisineBaseScore(candidate: FeaturedCuisineCandidate): number {
  if (
    isFiniteNumber(candidate.baseScore) &&
    candidate.baseScore >= 0
  ) {
    return candidate.baseScore;
  }
  if (
    isFiniteNumber(candidate.recipeCount) &&
    candidate.recipeCount >= 0
  ) {
    return candidate.recipeCount;
  }
  return 0;
}

function lookupCuisineWeight(
  table: Readonly<Record<string, number>> | null | undefined,
  candidate: FeaturedCuisineCandidate,
  fallback: number,
): { weight: number; matchedWeightKey: string | null } {
  if (table !== null && table !== undefined && typeof table === 'object') {
    const keys: string[] = [];
    if (typeof candidate.slug === 'string' && candidate.slug !== '') {
      keys.push(candidate.slug);
    }
    if (typeof candidate.code === 'string' && candidate.code !== '') {
      keys.push(candidate.code);
    }
    if (
      typeof candidate.id === 'string' ||
      (typeof candidate.id === 'number' && Number.isFinite(candidate.id))
    ) {
      keys.push(String(candidate.id));
    }

    for (const key of keys) {
      if (!Object.prototype.hasOwnProperty.call(table, key)) continue;
      const value = table[key];
      if (isFiniteNumber(value) && value >= 0) {
        return { weight: value, matchedWeightKey: key };
      }
    }
  }
  return { weight: fallback, matchedWeightKey: null };
}

/**
 * Orders featured cuisines by `baseScore * weight`. The base score is the
 * candidate's explicit `baseScore`, falling back to its published
 * `recipeCount`, then 0. Weights are looked up by slug, then ISO code, then
 * stringified id; cuisines without a configured weight use `defaultWeight`
 * (1 by default). Weights must be finite and non-negative; invalid weights
 * are ignored rather than throwing. Ties break by base score descending, then
 * cuisine key ascending, then id ascending.
 */
export function rankFeaturedCuisines<T extends FeaturedCuisineCandidate>(
  cuisines: readonly T[] | null | undefined,
  options: FeaturedCuisineOptions | null | undefined = {},
): RankedEntry<T, FeaturedCuisineBreakdown>[] {
  const list = safeList(cuisines);
  if (list.length === 0) return [];

  const fallbackWeight = nonNegativeOr(
    options?.defaultWeight,
    DEFAULT_CUISINE_WEIGHT,
  );

  const entries: RankedEntry<T, FeaturedCuisineBreakdown>[] = [];
  for (const item of list) {
    if (item === null || typeof item !== 'object') continue;
    const baseScore = cuisineBaseScore(item);
    const { weight, matchedWeightKey } = lookupCuisineWeight(
      options?.weights,
      item,
      fallbackWeight,
    );
    const score = baseScore * weight;
    entries.push({
      item,
      rank: 0,
      score,
      breakdown: { baseScore, weight, matchedWeightKey },
    });
  }

  entries.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.breakdown.baseScore !== a.breakdown.baseScore) {
      return b.breakdown.baseScore - a.breakdown.baseScore;
    }
    const keyOrder = compareStrings(
      cuisineKey(a.item),
      cuisineKey(b.item),
    );
    if (keyOrder !== 0) return keyOrder;
    return compareIds(a.item.id, b.item.id);
  });

  return withRanks(entries, options?.limit);
}
