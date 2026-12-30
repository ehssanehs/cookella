/**
 * Shareable URL query state for the recipe search page
 * (PRD sections 3.4, 11, 12, 24).
 *
 * The search page keeps all of its filter state in the URL query string so a
 * result set can be bookmarked, shared or re-opened in another language. This
 * module is the single pure definition of that state:
 *
 *   - `parseQueryToFilters` turns untrusted query input (a query string, a
 *     `URLSearchParams`, or a Next.js `searchParams` record) into canonical
 *     `SearchFilters`, silently ignoring unknown or malformed values and
 *     applying defaults;
 *   - `serializeFiltersToQuery` turns filters back into the canonical query
 *     string, omitting defaults;
 *   - `buildSearchHref` adds the locale prefix.
 *
 * Locale is deliberately NOT part of the serialised state: the same query
 * string is valid under `/en/search` and `/fa/search`. Locale only selects the
 * URL prefix and the language used to render labels.
 *
 * The module is dependency-free apart from the locale registry and performs no
 * I/O, so it can be exercised directly by `node --test`.
 */
import { resolveLocaleCode, type LocaleCode } from '../../i18n/locale.ts';

/* -------------------------------------------------------------------------- */
/* Vocabulary                                                                 */
/* -------------------------------------------------------------------------- */

/** Difficulty values accepted by the search filter. */
export const SEARCH_DIFFICULTIES = ['easy', 'medium', 'hard'] as const;
export type SearchDifficulty = (typeof SEARCH_DIFFICULTIES)[number];

/** Result orderings accepted by the search page. */
export const SEARCH_SORTS = [
  'relevance',
  'newest',
  'rating',
  'time',
  'popularity',
] as const;
export type SearchSort = (typeof SEARCH_SORTS)[number];

/** Access filters (`free` shows only free recipes, `premium` only premium). */
export const SEARCH_PREMIUM_FILTERS = ['free', 'premium'] as const;
export type SearchPremiumFilter = (typeof SEARCH_PREMIUM_FILTERS)[number];

/** Default ordering when no (or an unknown) `sort` is supplied. */
export const DEFAULT_SEARCH_SORT: SearchSort = 'relevance';
/** Default 1-based page. */
export const DEFAULT_SEARCH_PAGE = 1;
/** Default page size, matching the discovery lists. */
export const DEFAULT_SEARCH_PAGE_SIZE = 12;
/** Upper bound for `pageSize` in shareable URLs. */
export const MAX_SEARCH_PAGE_SIZE = 48;
/** Upper bound for `page`; larger values are clamped so URLs stay sane. */
export const MAX_SEARCH_PAGE = 100000;
/** Upper bound for time / servings numeric filters (minutes or portions). */
export const MAX_SEARCH_INTEGER = 100000;
/** Longest free-text value kept from the URL. */
export const MAX_SEARCH_TEXT_LENGTH = 120;
/** Maximum number of values kept in each multi-value filter. */
export const MAX_SEARCH_LIST_LENGTH = 12;

/** Every query parameter understood by the search page, in canonical order. */
export const SEARCH_QUERY_PARAM_KEYS = [
  'q',
  'ingredient',
  'country',
  'category',
  'difficulty',
  'diet',
  'exclude',
  'minPrep',
  'maxPrep',
  'minCook',
  'maxCook',
  'minTime',
  'maxTime',
  'minServings',
  'maxServings',
  'minRating',
  'minPopularity',
  'premium',
  'sort',
  'page',
  'pageSize',
] as const;

export type SearchQueryParamKey = (typeof SEARCH_QUERY_PARAM_KEYS)[number];

/* -------------------------------------------------------------------------- */
/* Filter model                                                               */
/* -------------------------------------------------------------------------- */

/**
 * Canonical search filters. Field names are identical to their query
 * parameter names so `parseQueryToFilters(serializeFiltersToQuery(f))` is the
 * identity on canonical filter objects.
 */
export interface SearchFilters {
  /** Free-text query matched against names, descriptions and ingredients. */
  readonly q: string;
  /** Ingredient substring filter. */
  readonly ingredient: string;
  /** Country slug, or `''` for any country. */
  readonly country: string;
  /** Category slug, or `''` for any category. */
  readonly category: string;
  /** Difficulty, or `''` for any difficulty. */
  readonly difficulty: SearchDifficulty | '';
  /** Dietary preferences; every listed value must be present. */
  readonly diet: readonly string[];
  /** Allergens to exclude; no listed value may be present. */
  readonly exclude: readonly string[];
  readonly minPrep: number | null;
  readonly maxPrep: number | null;
  readonly minCook: number | null;
  readonly maxCook: number | null;
  /** Total time bounds in minutes. */
  readonly minTime: number | null;
  readonly maxTime: number | null;
  readonly minServings: number | null;
  readonly maxServings: number | null;
  /** Minimum food rating (0..5, up to two decimals). */
  readonly minRating: number | null;
  /** Minimum popularity score (0..100). */
  readonly minPopularity: number | null;
  readonly premium: SearchPremiumFilter | '';
  readonly sort: SearchSort;
  /** 1-based page number. */
  readonly page: number;
  readonly pageSize: number;
}

/** Defaults applied when a parameter is absent or invalid. */
export const DEFAULT_SEARCH_FILTERS: SearchFilters = Object.freeze({
  q: '',
  ingredient: '',
  country: '',
  category: '',
  difficulty: '',
  diet: Object.freeze([]) as readonly string[],
  exclude: Object.freeze([]) as readonly string[],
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
  sort: DEFAULT_SEARCH_SORT,
  page: DEFAULT_SEARCH_PAGE,
  pageSize: DEFAULT_SEARCH_PAGE_SIZE,
});

/**
 * Accepted query input:
 *   - a raw query string, with or without a leading `?` (or a full URL / path
 *     containing `?`);
 *   - a `URLSearchParams`;
 *   - a Next.js `searchParams`-style record (string, string[] or undefined).
 */
export type SearchQueryInput =
  | string
  | URLSearchParams
  | Readonly<Record<string, string | readonly string[] | undefined | null>>
  | null
  | undefined;

/* -------------------------------------------------------------------------- */
/* Parsing primitives                                                         */
/* -------------------------------------------------------------------------- */

type ParamLookup = ReadonlyMap<string, readonly string[]>;

function stringifyValue(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return undefined;
}

function lookupFromString(input: string): ParamLookup {
  let raw = input.trim();
  const queryIndex = raw.indexOf('?');
  if (queryIndex !== -1) raw = raw.slice(queryIndex + 1);
  const hashIndex = raw.indexOf('#');
  if (hashIndex !== -1) raw = raw.slice(0, hashIndex);
  if (raw.startsWith('?')) raw = raw.slice(1);
  const params = new URLSearchParams(raw);
  const lookup = new Map<string, string[]>();
  for (const [key, value] of params.entries()) {
    const existing = lookup.get(key);
    if (existing === undefined) lookup.set(key, [value]);
    else existing.push(value);
  }
  return lookup;
}

function lookupFromSearchParams(params: URLSearchParams): ParamLookup {
  const lookup = new Map<string, string[]>();
  for (const [key, value] of params.entries()) {
    const existing = lookup.get(key);
    if (existing === undefined) lookup.set(key, [value]);
    else existing.push(value);
  }
  return lookup;
}

function lookupFromRecord(
  record: Readonly<Record<string, unknown>>,
): ParamLookup {
  const lookup = new Map<string, string[]>();
  for (const key of Object.keys(record)) {
    const value = record[key];
    if (Array.isArray(value)) {
      const items = value.map(stringifyValue).filter(
        (item): item is string => item !== undefined,
      );
      if (items.length > 0) lookup.set(key, items);
      continue;
    }
    const scalar = stringifyValue(value);
    if (scalar !== undefined) lookup.set(key, [scalar]);
  }
  return lookup;
}

function toLookup(input: SearchQueryInput | unknown): ParamLookup {
  if (typeof input === 'string') return lookupFromString(input);
  if (input instanceof URLSearchParams) return lookupFromSearchParams(input);
  if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
    return lookupFromRecord(input as Readonly<Record<string, unknown>>);
  }
  return new Map();
}

/** First non-blank value for `key`, or `undefined`. */
function firstValue(lookup: ParamLookup, key: string): string | undefined {
  const values = lookup.get(key);
  if (values === undefined) return undefined;
  for (const value of values) {
    if (value.trim() !== '') return value;
  }
  return undefined;
}

function parseText(raw: string | undefined): string {
  if (raw === undefined) return '';
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  return collapsed.length > MAX_SEARCH_TEXT_LENGTH
    ? collapsed.slice(0, MAX_SEARCH_TEXT_LENGTH).trimEnd()
    : collapsed;
}

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function parseSlug(raw: string | undefined): string {
  if (raw === undefined) return '';
  const normalized = raw.trim().toLowerCase();
  if (normalized.length === 0 || normalized.length > 64) return '';
  return SLUG_PATTERN.test(normalized) ? normalized : '';
}

function parseSlugList(values: readonly string[] | undefined): string[] {
  if (values === undefined) return [];
  const unique = new Set<string>();
  for (const value of values) {
    for (const part of value.split(',')) {
      const slug = parseSlug(part);
      if (slug !== '') unique.add(slug);
    }
  }
  return [...unique].sort().slice(0, MAX_SEARCH_LIST_LENGTH);
}

/**
 * Parses a non-negative integer string within `[min, max]`. Values below
 * `min`, above `max`, negative numbers, decimals, exponents and non-numeric
 * text return `null` so the caller applies its default. (Page and pageSize
 * are clamped separately by their callers, where an oversized page is more
 * useful as "the last page" than as a reset to page 1.)
 */
function parseBoundedInt(
  raw: string | undefined,
  min: number,
  max: number,
): number | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min || value > max) return null;
  return value;
}

/** Parses a rating between 0 and 5 with at most two decimal places. */
function parseRating(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0 || value > 5) return null;
  return Math.round(value * 100) / 100;
}

function parseDifficulty(raw: string | undefined): SearchDifficulty | '' {
  if (raw === undefined) return '';
  const normalized = raw.trim().toLowerCase();
  return (SEARCH_DIFFICULTIES as readonly string[]).includes(normalized)
    ? (normalized as SearchDifficulty)
    : '';
}

function parsePremium(raw: string | undefined): SearchPremiumFilter | '' {
  if (raw === undefined) return '';
  const normalized = raw.trim().toLowerCase();
  return (SEARCH_PREMIUM_FILTERS as readonly string[]).includes(normalized)
    ? (normalized as SearchPremiumFilter)
    : '';
}

function parseSort(raw: string | undefined): SearchSort {
  if (raw === undefined) return DEFAULT_SEARCH_SORT;
  const normalized = raw.trim().toLowerCase();
  return (SEARCH_SORTS as readonly string[]).includes(normalized)
    ? (normalized as SearchSort)
    : DEFAULT_SEARCH_SORT;
}

/* -------------------------------------------------------------------------- */
/* Parse / normalise                                                          */
/* -------------------------------------------------------------------------- */

function filtersFromLookup(lookup: ParamLookup): SearchFilters {
  const text = (key: string) => firstValue(lookup, key);
  const list = (key: string) => lookup.get(key);
  return {
    q: parseText(text('q')),
    ingredient: parseText(text('ingredient')),
    country: parseSlug(text('country')),
    category: parseSlug(text('category')),
    difficulty: parseDifficulty(text('difficulty')),
    diet: parseSlugList(list('diet')),
    exclude: parseSlugList(list('exclude')),
    minPrep: parseBoundedInt(text('minPrep'), 0, MAX_SEARCH_INTEGER),
    maxPrep: parseBoundedInt(text('maxPrep'), 0, MAX_SEARCH_INTEGER),
    minCook: parseBoundedInt(text('minCook'), 0, MAX_SEARCH_INTEGER),
    maxCook: parseBoundedInt(text('maxCook'), 0, MAX_SEARCH_INTEGER),
    minTime: parseBoundedInt(text('minTime'), 0, MAX_SEARCH_INTEGER),
    maxTime: parseBoundedInt(text('maxTime'), 0, MAX_SEARCH_INTEGER),
    minServings: parseBoundedInt(text('minServings'), 0, MAX_SEARCH_INTEGER),
    maxServings: parseBoundedInt(text('maxServings'), 0, MAX_SEARCH_INTEGER),
    minRating: parseRating(text('minRating')),
    minPopularity: parseBoundedInt(text('minPopularity'), 0, 100),
    premium: parsePremium(text('premium')),
    sort: parseSort(text('sort')),
    page: Math.min(
      parseBoundedInt(text('page'), 1, Number.MAX_SAFE_INTEGER) ??
        DEFAULT_SEARCH_PAGE,
      MAX_SEARCH_PAGE,
    ),
    pageSize: Math.min(
      parseBoundedInt(text('pageSize'), 1, Number.MAX_SAFE_INTEGER) ??
        DEFAULT_SEARCH_PAGE_SIZE,
      MAX_SEARCH_PAGE_SIZE,
    ),
  };
}

/**
 * Parses query input into canonical filters. Never throws: unknown keys are
 * ignored, malformed values fall back to defaults, and repeated list
 * parameters are merged.
 */
export function parseQueryToFilters(input: SearchQueryInput): SearchFilters {
  return filtersFromLookup(toLookup(input));
}

/**
 * Canonicalises an arbitrary partial filter object (for example one built in
 * a test or from a cookie) through the same rules as URL parsing. Numbers are
 * accepted directly as well as strings; unknown fields are dropped.
 */
export function normalizeSearchFilters(
  input: Partial<SearchFilters> | Readonly<Record<string, unknown>> | null | undefined,
): SearchFilters {
  if (input === null || input === undefined) return DEFAULT_SEARCH_FILTERS;
  return filtersFromLookup(toLookup(input));
}

/* -------------------------------------------------------------------------- */
/* Serialise                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Serialises filters to the canonical query string WITHOUT a leading `?`.
 * Default values are omitted, list filters are sorted and joined with commas,
 * and parameters are emitted in `SEARCH_QUERY_PARAM_KEYS` order so the output
 * is deterministic and locale-independent.
 */
export function serializeFiltersToQuery(
  input: Partial<SearchFilters> | Readonly<Record<string, unknown>> | null | undefined,
): string {
  const filters = normalizeSearchFilters(input);
  const params = new URLSearchParams();
  const add = (key: SearchQueryParamKey, value: string | number | null) => {
    if (value === null || value === '') return;
    params.set(key, String(value));
  };
  add('q', filters.q);
  add('ingredient', filters.ingredient);
  add('country', filters.country);
  add('category', filters.category);
  add('difficulty', filters.difficulty);
  add('diet', filters.diet.length > 0 ? filters.diet.join(',') : '');
  add('exclude', filters.exclude.length > 0 ? filters.exclude.join(',') : '');
  add('minPrep', filters.minPrep);
  add('maxPrep', filters.maxPrep);
  add('minCook', filters.minCook);
  add('maxCook', filters.maxCook);
  add('minTime', filters.minTime);
  add('maxTime', filters.maxTime);
  add('minServings', filters.minServings);
  add('maxServings', filters.maxServings);
  add('minRating', filters.minRating);
  add('minPopularity', filters.minPopularity);
  add('premium', filters.premium);
  if (filters.sort !== DEFAULT_SEARCH_SORT) add('sort', filters.sort);
  if (filters.page !== DEFAULT_SEARCH_PAGE) add('page', filters.page);
  if (filters.pageSize !== DEFAULT_SEARCH_PAGE_SIZE) {
    add('pageSize', filters.pageSize);
  }
  return params.toString();
}

/** Path of the search page for `locale`, without a query string. */
export function buildSearchPath(locale: unknown): string {
  return `/${resolveLocaleCode(locale)}/search`;
}

/**
 * Locale-prefixed href for a search state. Only the path prefix depends on
 * `locale`; the query string is identical for every locale, so a shared link
 * works unchanged after switching language.
 */
export function buildSearchHref(
  locale: unknown,
  input: Partial<SearchFilters> | Readonly<Record<string, unknown>> | null | undefined,
): string {
  const query = serializeFiltersToQuery(input);
  const path = buildSearchPath(locale);
  return query === '' ? path : `${path}?${query}`;
}

/** Locale-neutral query string for a search state, with leading `?` when non-empty. */
export function formatSearchQueryString(
  input: Partial<SearchFilters> | Readonly<Record<string, unknown>> | null | undefined,
): string {
  const query = serializeFiltersToQuery(input);
  return query === '' ? '' : `?${query}`;
}

/* -------------------------------------------------------------------------- */
/* Active-filter helpers                                                      */
/* -------------------------------------------------------------------------- */

const ACTIVE_FILTER_FIELDS = [
  'q',
  'ingredient',
  'country',
  'category',
  'difficulty',
  'minPrep',
  'maxPrep',
  'minCook',
  'maxCook',
  'minTime',
  'maxTime',
  'minServings',
  'maxServings',
  'minRating',
  'minPopularity',
  'premium',
] as const;

/**
 * Number of active filtering criteria (sort, page and pageSize are view
 * preferences, not filters). Each selected dietary preference or excluded
 * allergen counts individually.
 */
export function countActiveSearchFilters(
  input: Partial<SearchFilters> | Readonly<Record<string, unknown>> | null | undefined,
): number {
  const filters = normalizeSearchFilters(input);
  let count = 0;
  for (const field of ACTIVE_FILTER_FIELDS) {
    const value = filters[field];
    if (value !== '' && value !== null) count += 1;
  }
  return count + filters.diet.length + filters.exclude.length;
}

/** True when at least one filtering criterion is active. */
export function hasActiveSearchFilters(
  input: Partial<SearchFilters> | Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  return countActiveSearchFilters(input) > 0;
}

/** The locale a search URL belongs to (delegates to the locale registry). */
export function searchLocaleOf(locale: unknown): LocaleCode {
  return resolveLocaleCode(locale);
}
