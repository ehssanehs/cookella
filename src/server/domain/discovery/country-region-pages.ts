/**
 * Page data-loading service for the country and region discovery pages
 * (PRD sections 3.1-3.2, 4.1, 11, 22.3-22.4).
 *
 * App Router pages call these functions and never touch repositories or SQL
 * directly. Each loader composes the read repositories:
 *
 *   - `TaxonomyRepository` for localized countries, regions, their cultural
 *     background (localized description), region <-> country relations and
 *     published recipe counts;
 *   - `RecipeDiscoveryRepository` for the paginated recipe cards shown on a
 *     country or region page.
 *
 * Unknown or inactive slugs return a `{ status: 'not-found' }` signal (see
 * `isDiscoveryNotFound`) so the page calls Next's `notFound()` instead of
 * rendering an empty shell. Locale input is resolved to `en` / `fa`; the
 * payload carries `locale`, `direction` (`rtl` for Persian) and localized text.
 */
import type { DatabaseSync } from 'node:sqlite';

import {
  getDirection,
  resolveLocaleCode,
  type LocaleCode,
  type TextDirection,
} from '../../i18n/locale.ts';
import {
  RecipeDiscoveryRepository,
  type DiscoveryRecipeCard,
  type PaginatedResult as RecipePage,
} from '../../repositories/recipe-discovery.repository.ts';
import {
  TaxonomyRepository,
  type Country,
  type PaginatedResult as TaxonomyPage,
  type Region,
} from '../../repositories/taxonomy.repository.ts';

/* -------------------------------------------------------------------------- */
/* Result types                                                               */
/* -------------------------------------------------------------------------- */

/** Discriminating status shared by every discovery page result. */
export type DiscoveryResource = 'country' | 'region';

/** Returned for an unknown or inactive slug instead of an empty page. */
export interface DiscoveryNotFound {
  readonly status: 'not-found';
  readonly resource: DiscoveryResource;
  readonly slug: string;
}

/** A country with its active regions always attached. */
export type CountryWithRegions = Country & { regions: Region[] };

export interface CountriesIndexData {
  readonly status: 'ok';
  readonly kind: 'countries';
  readonly locale: LocaleCode;
  readonly direction: TextDirection;
  readonly countries: TaxonomyPage<CountryWithRegions>;
  readonly totalCountries: number;
  readonly totalRecipes: number;
}

export interface RegionsIndexData {
  readonly status: 'ok';
  readonly kind: 'regions';
  readonly locale: LocaleCode;
  readonly direction: TextDirection;
  readonly regions: TaxonomyPage<Region>;
  readonly totalRegions: number;
  readonly totalRecipes: number;
}

export interface CountryPageData {
  readonly status: 'ok';
  readonly kind: 'country';
  readonly locale: LocaleCode;
  readonly direction: TextDirection;
  readonly country: CountryWithRegions;
  /** Localized country description used as cultural background, if any. */
  readonly culturalBackground: string | null;
  /** Active regions belonging to this country (related geographies). */
  readonly regions: Region[];
  /** Other active countries for internal linking. */
  readonly relatedCountries: Country[];
  /** Paginated published recipes from this country, with total count. */
  readonly recipes: RecipePage<DiscoveryRecipeCard>;
}

export interface RegionPageData {
  readonly status: 'ok';
  readonly kind: 'region';
  readonly locale: LocaleCode;
  readonly direction: TextDirection;
  readonly region: Region;
  /** The country this region belongs to (localized). */
  readonly country: Country;
  /** Localized region description used as cultural background, if any. */
  readonly culturalBackground: string | null;
  /** Other active regions of the same country (related geographies). */
  readonly relatedRegions: Region[];
  /** Other active countries for internal linking. */
  readonly relatedCountries: Country[];
  /** Paginated published recipes from this region, with total count. */
  readonly recipes: RecipePage<DiscoveryRecipeCard>;
}

export type CountriesIndexResult = CountriesIndexData;
export type CountryPageResult = CountryPageData | DiscoveryNotFound;
export type RegionsIndexResult = RegionsIndexData;
export type RegionPageResult = RegionPageData | DiscoveryNotFound;

/* -------------------------------------------------------------------------- */
/* Options                                                                    */
/* -------------------------------------------------------------------------- */

export interface ListPageOptions {
  /** Locale for names, descriptions and recipe cards (unknown -> `en`). */
  readonly locale?: string;
  /** 1-based page number for the list (countries/regions or recipes). */
  readonly page?: number;
  /** Items per page, clamped by the repository. */
  readonly pageSize?: number;
}

export interface RegionPageOptions extends ListPageOptions {
  /** Optional country slug to disambiguate a region slug shared by countries. */
  readonly countrySlug?: string;
  /** Optional country code (e.g. `IR`) for the same purpose. */
  readonly countryCode?: string;
}

/** Maximum number of related-country links shown on a detail page. */
export const RELATED_COUNTRIES_LIMIT = 6;

/** Search-param value shapes accepted from Next.js `searchParams`. */
export type QueryParamValue = string | string[] | undefined;

function parsePositiveIntQuery(value: QueryParamValue): number | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : undefined;
}

/**
 * Parses a `?page=` query value. Missing, non-numeric, zero and negative
 * values yield `undefined` so the repository default (page 1) applies.
 */
export function parsePageQuery(value: QueryParamValue): number | undefined {
  return parsePositiveIntQuery(value);
}

/** Parses a `?pageSize=` query value; invalid values fall back to the default. */
export function parsePageSizeQuery(value: QueryParamValue): number | undefined {
  return parsePositiveIntQuery(value);
}

/**
 * Builds the href for a 1-based page within a paginated list, keeping the
 * base path and using no query string for page 1.
 */
export function pageHref(basePath: string, page: number): string {
  const safe = Number.isFinite(page) && page > 1 ? Math.floor(page) : 1;
  return safe === 1 ? basePath : `${basePath}?page=${safe}`;
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

/** True when a loader result is the not-found signal. */
export function isDiscoveryNotFound<T extends { status: string }>(
  result: T | DiscoveryNotFound,
): result is DiscoveryNotFound {
  return result.status === 'not-found';
}

function notFound(
  resource: DiscoveryResource,
  slug: unknown,
): DiscoveryNotFound {
  return {
    status: 'not-found',
    resource,
    slug: typeof slug === 'string' ? slug.trim() : '',
  };
}

function normalizeSlug(slug: unknown): string {
  return typeof slug === 'string' ? slug.trim() : '';
}

function normalizeListPage(options: ListPageOptions): {
  locale: LocaleCode;
  page: number | undefined;
  pageSize: number | undefined;
} {
  return {
    locale: resolveLocaleCode(options.locale),
    page: options.page,
    pageSize: options.pageSize,
  };
}

function meta(locale: LocaleCode): {
  locale: LocaleCode;
  direction: TextDirection;
} {
  return { locale, direction: getDirection(locale) };
}

function culturalBackgroundOf(
  description: string | null | undefined,
): string | null {
  if (typeof description !== 'string') return null;
  const trimmed = description.trim();
  return trimmed === '' ? null : trimmed;
}

function withRegions(
  taxonomy: TaxonomyRepository,
  country: Country,
  locale: LocaleCode,
): CountryWithRegions {
  return {
    ...country,
    regions: taxonomy.listRegions({ locale, countryId: country.id }),
  };
}

/* -------------------------------------------------------------------------- */
/* Loaders                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Data for `/[locale]/countries`: paginated active countries, each with its
 * active regions and published recipe count, localized for `locale`.
 */
export function loadCountriesPageData(
  db: DatabaseSync,
  options: ListPageOptions = {},
): CountriesIndexData {
  const taxonomy = new TaxonomyRepository(db);
  const { locale, page, pageSize } = normalizeListPage(options);
  const paginated = taxonomy.paginateCountries({
    locale,
    page,
    pageSize,
    withRegions: false,
  });
  const countries: CountryWithRegions[] = paginated.rows.map((country) =>
    withRegions(taxonomy, country, locale),
  );
  const allCountries = taxonomy.listCountries({ locale });
  return {
    status: 'ok',
    kind: 'countries',
    ...meta(locale),
    countries: { ...paginated, rows: countries },
    totalCountries: paginated.total,
    totalRecipes: allCountries.reduce(
      (sum, country) => sum + country.recipeCount,
      0,
    ),
  };
}

/**
 * Data for `/[locale]/countries/[slug]`. Returns a not-found signal for an
 * unknown, blank or inactive country slug.
 */
export function loadCountryPageData(
  db: DatabaseSync,
  slug: string,
  options: ListPageOptions = {},
): CountryPageResult {
  const key = normalizeSlug(slug);
  if (key === '') return notFound('country', slug);

  const taxonomy = new TaxonomyRepository(db);
  const recipesRepo = new RecipeDiscoveryRepository(db);
  const { locale, page, pageSize } = normalizeListPage(options);

  const country = taxonomy.getCountryWithRegions(key, { locale });
  if (country === undefined) return notFound('country', slug);

  const regions = country.regions;
  const relatedCountries = taxonomy
    .listCountries({ locale })
    .filter((candidate) => candidate.id !== country.id)
    .slice(0, RELATED_COUNTRIES_LIMIT);

  return {
    status: 'ok',
    kind: 'country',
    ...meta(locale),
    country,
    culturalBackground: culturalBackgroundOf(country.description),
    regions,
    relatedCountries,
    recipes: recipesRepo.listByCountry(country.id, { locale, page, pageSize }),
  };
}

/**
 * Data for `/[locale]/regions`: paginated active regions with their localized
 * country, description and published recipe count.
 */
export function loadRegionsPageData(
  db: DatabaseSync,
  options: ListPageOptions = {},
): RegionsIndexData {
  const taxonomy = new TaxonomyRepository(db);
  const { locale, page, pageSize } = normalizeListPage(options);
  const paginated = taxonomy.paginateRegions({ locale, page, pageSize });
  const allRegions = taxonomy.listRegions({ locale });
  return {
    status: 'ok',
    kind: 'regions',
    ...meta(locale),
    regions: paginated,
    totalRegions: paginated.total,
    totalRecipes: allRegions.reduce(
      (sum, region) => sum + region.recipeCount,
      0,
    ),
  };
}

/**
 * Data for `/[locale]/regions/[slug]`. Region slugs are unique per country, so
 * an optional `countrySlug` / `countryCode` disambiguates. Returns a not-found
 * signal for an unknown, blank or inactive region slug.
 */
export function loadRegionPageData(
  db: DatabaseSync,
  slug: string,
  options: RegionPageOptions = {},
): RegionPageResult {
  const key = normalizeSlug(slug);
  if (key === '') return notFound('region', slug);

  const taxonomy = new TaxonomyRepository(db);
  const recipesRepo = new RecipeDiscoveryRepository(db);
  const { locale, page, pageSize } = normalizeListPage(options);

  const lookupOptions: {
    locale: LocaleCode;
    countrySlug?: string;
    countryCode?: string;
  } = { locale };
  if (typeof options.countrySlug === 'string' && options.countrySlug.trim() !== '') {
    lookupOptions.countrySlug = options.countrySlug.trim();
  }
  if (typeof options.countryCode === 'string' && options.countryCode.trim() !== '') {
    lookupOptions.countryCode = options.countryCode.trim();
  }

  const region = taxonomy.lookupRegionBySlug(key, lookupOptions);
  if (region === undefined) return notFound('region', slug);

  const countryRecord = taxonomy.lookupCountryBySlug(region.country.slug, {
    locale,
  });
  if (countryRecord === undefined) return notFound('region', slug);

  const siblings = taxonomy.listRegions({ locale, countryId: region.countryId });
  const relatedRegions = siblings.filter(
    (candidate) => candidate.id !== region.id,
  );
  const relatedCountries = taxonomy
    .listCountries({ locale })
    .filter((candidate) => candidate.id !== region.countryId)
    .slice(0, RELATED_COUNTRIES_LIMIT);

  return {
    status: 'ok',
    kind: 'region',
    ...meta(locale),
    region,
    country: countryRecord,
    culturalBackground: culturalBackgroundOf(region.description),
    relatedRegions,
    relatedCountries,
    recipes: recipesRepo.listByRegion(region.id, { locale, page, pageSize }),
  };
}
