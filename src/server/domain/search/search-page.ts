/**
 * Page data-loading service for the shareable recipe search page
 * `/[locale]/search` (PRD sections 3.4, 4, 11, 12, 24, 25).
 *
 * The App Router page calls `loadSearchPageData` and never touches
 * repositories or SQL directly. The loader:
 *
 *   1. canonicalises the URL query state through `parseQueryToFilters`
 *      (unknown/malformed parameters are ignored, defaults applied);
 *   2. runs the advanced search through `RecipeSearchRepository`;
 *   3. builds pagination, total-count and empty-state payloads;
 *   4. loads localized facet options (countries, categories, diets,
 *      allergens) plus sort options and locale-switch links that keep the
 *      identical query string across `/en` and `/fa`.
 *
 * Search results are always `status: 'ok'`: an empty result set is a normal
 * page with a localized `emptyState` payload, never a 404.
 */
import type { DatabaseSync } from 'node:sqlite';

import {
  getDirection,
  resolveLocaleCode,
  type LocaleCode,
  type TextDirection,
} from '../../i18n/locale.ts';
import {
  RecipeSearchRepository,
} from '../../repositories/recipe-search.repository.ts';
import type {
  DiscoveryRecipeCard,
  PaginatedResult,
} from '../../repositories/recipe-discovery.repository.ts';
import { TaxonomyRepository } from '../../repositories/taxonomy.repository.ts';
import {
  tDiscovery,
  type DiscoveryMessageKey,
} from '../discovery/dictionary.ts';
import {
  buildSearchEmptyState,
  type SearchEmptyStateModel,
} from './empty-state.ts';
import {
  buildSearchPagination,
  buildSearchTotalCountPayload,
  type SearchPaginationModel,
  type TotalCountPayload,
} from './pagination.ts';
import {
  DEFAULT_SEARCH_FILTERS,
  SEARCH_DIFFICULTIES,
  SEARCH_PREMIUM_FILTERS,
  SEARCH_SORTS,
  buildSearchHref,
  buildSearchPath,
  countActiveSearchFilters,
  formatSearchQueryString,
  normalizeSearchFilters,
  parseQueryToFilters,
  serializeFiltersToQuery,
  type SearchDifficulty,
  type SearchFilters,
  type SearchPremiumFilter,
  type SearchQueryInput,
  type SearchSort,
} from './query-state.ts';

/* -------------------------------------------------------------------------- */
/* Payload types                                                              */
/* -------------------------------------------------------------------------- */

/** One selectable value in the filter panel. */
export interface SearchFacetOption {
  readonly value: string;
  readonly label: string;
  readonly selected: boolean;
}

/** One selectable result ordering with its shareable href. */
export interface SearchSortOption {
  readonly value: SearchSort;
  readonly label: string;
  readonly href: string;
  readonly active: boolean;
}

/** Localized options rendered by the filter panel. */
export interface SearchFilterOptions {
  readonly countries: readonly SearchFacetOption[];
  readonly categories: readonly SearchFacetOption[];
  readonly diets: readonly SearchFacetOption[];
  readonly allergens: readonly SearchFacetOption[];
  readonly difficulties: readonly SearchFacetOption[];
  readonly premium: readonly SearchFacetOption[];
}

/** Complete payload for `/[locale]/search`. */
export interface SearchPageData {
  readonly status: 'ok';
  readonly kind: 'search';
  readonly locale: LocaleCode;
  readonly direction: TextDirection;
  /** Canonical filter state parsed from the URL. */
  readonly filters: SearchFilters;
  /** Canonical query string without `?` (locale-independent). */
  readonly query: string;
  /** Canonical query string with leading `?`, or `''`. */
  readonly queryString: string;
  /** Form action / self path, e.g. `/en/search`. */
  readonly path: string;
  /** Canonical shareable href for the current state. */
  readonly canonicalHref: string;
  readonly hasActiveFilters: boolean;
  readonly activeFilterCount: number;
  readonly results: PaginatedResult<DiscoveryRecipeCard>;
  readonly pagination: SearchPaginationModel;
  readonly totalCount: TotalCountPayload;
  /** Localized empty-state payload when there are zero matches. */
  readonly emptyState: SearchEmptyStateModel | null;
  readonly sortOptions: readonly SearchSortOption[];
  readonly filterOptions: SearchFilterOptions;
  /** The same search state addressed in each supported locale. */
  readonly localeLinks: Readonly<Record<LocaleCode, string>>;
}

export interface SearchPageOptions {
  /** Route locale (unknown -> `en`). */
  readonly locale?: string;
  /** Raw query input (Next.js `searchParams` record, URLSearchParams or string). */
  readonly query?: SearchQueryInput;
  /** Already-parsed filters; takes precedence over `query` when provided. */
  readonly filters?:
    | Partial<SearchFilters>
    | Readonly<Record<string, unknown>>
    | null;
}

/* -------------------------------------------------------------------------- */
/* Label maps                                                                 */
/* -------------------------------------------------------------------------- */

const SORT_LABEL_KEYS: Readonly<Record<SearchSort, DiscoveryMessageKey>> =
  Object.freeze({
    relevance: 'search.sort.relevance',
    newest: 'search.sort.newest',
    rating: 'search.sort.rating',
    time: 'search.sort.time',
    popularity: 'search.sort.popularity',
  });

const DIFFICULTY_LABEL_KEYS: Readonly<Record<SearchDifficulty, DiscoveryMessageKey>> =
  Object.freeze({
    easy: 'difficulty.easy',
    medium: 'difficulty.medium',
    hard: 'difficulty.hard',
  });

const PREMIUM_LABEL_KEYS: Readonly<Record<SearchPremiumFilter, DiscoveryMessageKey>> =
  Object.freeze({
    free: 'search.premium.free',
    premium: 'search.premium.premium',
  });

/** Known dietary flags with localized labels. */
export const DIET_LABEL_KEYS: Readonly<Record<string, DiscoveryMessageKey>> =
  Object.freeze({
    vegan: 'search.diet.vegan',
    vegetarian: 'search.diet.vegetarian',
    'gluten-free': 'search.diet.gluten-free',
    'dairy-free': 'search.diet.dairy-free',
    'high-protein': 'search.diet.high-protein',
  });

/** Known allergens with localized labels. */
export const ALLERGEN_LABEL_KEYS: Readonly<Record<string, DiscoveryMessageKey>> =
  Object.freeze({
    milk: 'search.allergen.milk',
    gluten: 'search.allergen.gluten',
    egg: 'search.allergen.egg',
    nuts: 'search.allergen.nuts',
    soy: 'search.allergen.soy',
    sesame: 'search.allergen.sesame',
  });

/** Humanises an unmapped slug (e.g. `tree-nuts` -> `Tree nuts`). */
export function humanizeFacetValue(value: string): string {
  const spaced = value.replace(/-/g, ' ').trim();
  return spaced === '' ? value : spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function facetLabel(
  locale: LocaleCode,
  keys: Readonly<Record<string, DiscoveryMessageKey>>,
  value: string,
): string {
  const key = keys[value];
  return key === undefined ? humanizeFacetValue(value) : tDiscovery(locale, key);
}

/* -------------------------------------------------------------------------- */
/* Option builders                                                            */
/* -------------------------------------------------------------------------- */

function buildFilterOptions(
  locale: LocaleCode,
  filters: SearchFilters,
  taxonomy: TaxonomyRepository,
  search: RecipeSearchRepository,
): SearchFilterOptions {
  const countries = taxonomy
    .listCountries({ locale })
    .map((country) => ({
      value: country.slug,
      label: country.name,
      selected: country.slug === filters.country,
    }));
  const categories = taxonomy
    .listCategories({ locale })
    .map((category) => ({
      value: category.slug,
      label: category.name,
      selected: category.slug === filters.category,
    }));

  // Union of values present in the catalogue and values selected in the URL,
  // so an unknown-but-well-formed slug still shows as checked.
  const dietValues = [...new Set([...search.listDietaryFlags(), ...filters.diet])].sort();
  const allergenValues = [
    ...new Set([...search.listAllergens(), ...filters.exclude]),
  ].sort();

  return {
    countries,
    categories,
    diets: dietValues.map((value) => ({
      value,
      label: facetLabel(locale, DIET_LABEL_KEYS, value),
      selected: filters.diet.includes(value),
    })),
    allergens: allergenValues.map((value) => ({
      value,
      label: facetLabel(locale, ALLERGEN_LABEL_KEYS, value),
      selected: filters.exclude.includes(value),
    })),
    difficulties: SEARCH_DIFFICULTIES.map((value) => ({
      value,
      label: tDiscovery(locale, DIFFICULTY_LABEL_KEYS[value]),
      selected: filters.difficulty === value,
    })),
    premium: SEARCH_PREMIUM_FILTERS.map((value) => ({
      value,
      label: tDiscovery(locale, PREMIUM_LABEL_KEYS[value]),
      selected: filters.premium === value,
    })),
  };
}

function buildSortOptions(
  locale: LocaleCode,
  filters: SearchFilters,
): SearchSortOption[] {
  return SEARCH_SORTS.map((value) => ({
    value,
    label: tDiscovery(locale, SORT_LABEL_KEYS[value]),
    href: buildSearchHref(locale, { ...filters, sort: value, page: 1 }),
    active: filters.sort === value,
  }));
}

/* -------------------------------------------------------------------------- */
/* Loader                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Loads everything `/[locale]/search` needs. `options.query` is parsed with
 * `parseQueryToFilters`; `options.filters` (when supplied) is normalised with
 * the same rules. Both paths ignore unknown keys and apply defaults.
 */
export function loadSearchPageData(
  db: DatabaseSync,
  options: SearchPageOptions = {},
): SearchPageData {
  const locale = resolveLocaleCode(options.locale);
  const filters =
    options.filters !== undefined && options.filters !== null
      ? normalizeSearchFilters(options.filters)
      : options.query !== undefined
        ? parseQueryToFilters(options.query)
        : DEFAULT_SEARCH_FILTERS;

  const search = new RecipeSearchRepository(db);
  const taxonomy = new TaxonomyRepository(db);

  const results = search.search(filters, { locale });
  const pagination = buildSearchPagination(locale, filters, results.total);
  const totalCount = buildSearchTotalCountPayload(locale, filters, results.total);
  const query = serializeFiltersToQuery(filters);
  const path = buildSearchPath(locale);
  const activeFilterCount = countActiveSearchFilters(filters);

  return {
    status: 'ok',
    kind: 'search',
    locale,
    direction: getDirection(locale),
    filters,
    query,
    queryString: formatSearchQueryString(filters),
    path,
    canonicalHref: buildSearchHref(locale, filters),
    hasActiveFilters: activeFilterCount > 0,
    activeFilterCount,
    results,
    pagination,
    totalCount,
    emptyState:
      results.total === 0 ? buildSearchEmptyState(locale, filters) : null,
    sortOptions: buildSortOptions(locale, filters),
    filterOptions: buildFilterOptions(locale, filters, taxonomy, search),
    localeLinks: {
      en: buildSearchHref('en', filters),
      fa: buildSearchHref('fa', filters),
    },
  };
}
