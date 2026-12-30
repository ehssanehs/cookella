/**
 * Recipe listing queries that back the public country and region discovery
 * pages (PRD sections 3.1-3.2, 4.1).
 *
 * This repository only reads published, non-deleted recipes and only exposes
 * the card fields the discovery pages render. Every query is parameterized;
 * localized names/descriptions are selected in both languages and resolved for
 * the requested locale (unknown locale -> English).
 *
 * It never opens a connection: callers pass an open, migrated `DatabaseSync`
 * handle. Listing methods return the shared pagination envelope
 * `{ rows, total, page, pageSize, totalPages, hasNextPage, hasPreviousPage }`.
 */
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

import { resolveLocaleCode, type LocaleCode } from '../i18n/locale.ts';

export interface PaginatedResult<T> {
  readonly rows: T[];
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
  readonly totalPages: number;
  readonly hasNextPage: boolean;
  readonly hasPreviousPage: boolean;
}

export interface RecipeListOptions {
  locale?: string;
  /** 1-based page number (default 1). */
  page?: number;
  /** Items per page, clamped to 1..100 (default 12). */
  pageSize?: number;
}

/** Sort orders offered by the food category recipe lists (PRD 3.3). */
export const CATEGORY_SORTS = ['newest', 'rating', 'time'] as const;

export type CategoryRecipeSort = (typeof CATEGORY_SORTS)[number];

/** Default order for category recipe lists. */
export const DEFAULT_CATEGORY_SORT: CategoryRecipeSort = 'newest';

export interface CategoryRecipeListOptions extends RecipeListOptions {
  /** One of `newest`, `rating` or `time`; unknown values fall back to `newest`. */
  sort?: CategoryRecipeSort | string;
}

/** Localized country cross-link with the number of matching recipes. */
export interface CategoryCountryLink {
  readonly id: number;
  readonly code: string;
  readonly slug: string;
  readonly name: string;
  readonly flagEmoji: string | null;
  readonly recipeCount: number;
}

/** Localized taxonomy reference embedded in a recipe card. */
export interface RecipeCountryRef {
  readonly id: number;
  readonly code: string;
  readonly slug: string;
  readonly name: string;
  readonly flagEmoji: string | null;
}

export interface RecipeRegionRef {
  readonly id: number;
  readonly slug: string;
  readonly name: string;
  readonly countrySlug: string;
}

export interface RecipeCategoryRef {
  readonly id: number;
  readonly slug: string;
  readonly name: string;
}

/** Localized recipe card shown on country and region pages. */
export interface DiscoveryRecipeCard {
  readonly id: number;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly culturalBackground: string | null;
  readonly country: RecipeCountryRef | null;
  readonly region: RecipeRegionRef | null;
  readonly category: RecipeCategoryRef | null;
  readonly difficulty: string;
  readonly prepMinutes: number;
  readonly cookMinutes: number;
  readonly totalMinutes: number;
  readonly servings: number;
  readonly isPremium: boolean;
  readonly isFeatured: boolean;
  readonly imageUrl: string | null;
  readonly foodRating: number;
  readonly foodRatingCount: number;
  readonly tutorialRating: number;
  readonly tutorialRatingCount: number;
  readonly popularityScore: number;
}

export interface RecipeCardRow {
  id: number;
  slug: string;
  name_en: string;
  name_fa: string;
  description_en: string;
  description_fa: string;
  cultural_background_en: string | null;
  cultural_background_fa: string | null;
  difficulty: string;
  prep_minutes: number;
  cook_minutes: number;
  total_minutes: number;
  servings: number;
  is_premium: number;
  is_featured: number;
  image_url: string | null;
  food_rating_avg: number;
  food_rating_count: number;
  tutorial_rating_avg: number;
  tutorial_rating_count: number;
  popularity_score: number;
  country_id: number | null;
  country_code: string | null;
  country_slug: string | null;
  country_name_en: string | null;
  country_name_fa: string | null;
  country_flag_emoji: string | null;
  region_id: number | null;
  region_slug: string | null;
  region_name_en: string | null;
  region_name_fa: string | null;
  category_id: number | null;
  category_slug: string | null;
  category_name_en: string | null;
  category_name_fa: string | null;
}

/** FROM/JOIN/WHERE fragment shared by read-only recipe card queries. */
export const READABLE_FROM = `
  FROM recipes rc
  LEFT JOIN countries c ON c.id = rc.country_id
  LEFT JOIN regions rg ON rg.id = rc.region_id
  LEFT JOIN categories cat ON cat.id = rc.category_id
  WHERE rc.status = 'published'
    AND rc.deleted_at IS NULL
`;

/** Column list selected for a localized recipe card. */
export const CARD_COLUMNS = `
  rc.id, rc.slug, rc.name_en, rc.name_fa,
  rc.description_en, rc.description_fa,
  rc.cultural_background_en, rc.cultural_background_fa,
  rc.difficulty, rc.prep_minutes, rc.cook_minutes, rc.total_minutes,
  rc.servings, rc.is_premium, rc.is_featured, rc.image_url,
  rc.food_rating_avg, rc.food_rating_count,
  rc.tutorial_rating_avg, rc.tutorial_rating_count,
  rc.popularity_score,
  c.id AS country_id, c.code AS country_code, c.slug AS country_slug,
  c.name_en AS country_name_en, c.name_fa AS country_name_fa,
  c.flag_emoji AS country_flag_emoji,
  rg.id AS region_id, rg.slug AS region_slug,
  rg.name_en AS region_name_en, rg.name_fa AS region_name_fa,
  cat.id AS category_id, cat.slug AS category_slug,
  cat.name_en AS category_name_en, cat.name_fa AS category_name_fa
`;

/** Default card count per page. */
export const DEFAULT_RECIPE_PAGE_SIZE = 12;
/** Upper bound for `pageSize`. */
export const MAX_RECIPE_PAGE_SIZE = 100;
/** Default number of country cross-links returned for a category. */
export const DEFAULT_CATEGORY_COUNTRY_LIMIT = 6;
/** Upper bound for the country cross-link limit. */
export const MAX_CATEGORY_COUNTRY_LIMIT = 24;

/**
 * Fixed ORDER BY clauses per sort option. Values are selected from this map
 * by key, so user input never reaches the SQL text. Every clause ends with
 * the unique `rc.id` as a tie-breaker so pagination is deterministic.
 */
const CATEGORY_ORDER_BY: Readonly<Record<CategoryRecipeSort, string>> = {
  newest: 'rc.published_at DESC, rc.id ASC',
  rating:
    'rc.food_rating_avg DESC, rc.food_rating_count DESC, rc.id ASC',
  time: 'rc.total_minutes ASC, rc.id ASC',
};

/** Narrows unknown input to a supported category sort, falling back to `newest`. */
export function normalizeCategorySort(value: unknown): CategoryRecipeSort {
  return typeof value === 'string' &&
    (CATEGORY_SORTS as readonly string[]).includes(value)
    ? (value as CategoryRecipeSort)
    : DEFAULT_CATEGORY_SORT;
}

function pick(locale: LocaleCode, en: string, fa: string): string {
  return locale === 'fa' ? fa : en;
}

function pickNullable(
  locale: LocaleCode,
  en: string | null,
  fa: string | null,
): string | null {
  const primary = locale === 'fa' ? fa : en;
  if (primary !== null && primary !== undefined && primary.trim() !== '') {
    return primary;
  }
  const fallback = locale === 'fa' ? en : fa;
  return fallback === undefined ? null : fallback;
}

function boolOf(value: number | null | undefined): boolean {
  return Number(value ?? 0) !== 0;
}

function normalizePage(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 1;
  const page = Math.floor(value);
  return page < 1 ? 1 : page;
}

function normalizePageSize(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_RECIPE_PAGE_SIZE;
  }
  const size = Math.floor(value);
  if (size < 1) return DEFAULT_RECIPE_PAGE_SIZE;
  return size > MAX_RECIPE_PAGE_SIZE ? MAX_RECIPE_PAGE_SIZE : size;
}

export function envelope<T>(
  rows: T[],
  total: number,
  page: number,
  pageSize: number,
): PaginatedResult<T> {
  const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize);
  return {
    rows,
    total,
    page,
    pageSize,
    totalPages,
    hasNextPage: page < totalPages,
    hasPreviousPage: page > 1 && totalPages > 0,
  };
}

export function rowToCard(row: RecipeCardRow, locale: LocaleCode): DiscoveryRecipeCard {
  return {
    id: Number(row.id),
    slug: row.slug,
    name: pick(locale, row.name_en, row.name_fa),
    description: pick(locale, row.description_en, row.description_fa),
    culturalBackground: pickNullable(
      locale,
      row.cultural_background_en,
      row.cultural_background_fa,
    ),
    country:
      row.country_id === null || row.country_code === null || row.country_slug === null
        ? null
        : {
            id: Number(row.country_id),
            code: row.country_code,
            slug: row.country_slug,
            name: pick(
              locale,
              row.country_name_en ?? '',
              row.country_name_fa ?? '',
            ),
            flagEmoji: row.country_flag_emoji,
          },
    region:
      row.region_id === null || row.region_slug === null
        ? null
        : {
            id: Number(row.region_id),
            slug: row.region_slug,
            name: pick(
              locale,
              row.region_name_en ?? '',
              row.region_name_fa ?? '',
            ),
            countrySlug: row.country_slug ?? '',
          },
    category:
      row.category_id === null || row.category_slug === null
        ? null
        : {
            id: Number(row.category_id),
            slug: row.category_slug,
            name: pick(
              locale,
              row.category_name_en ?? '',
              row.category_name_fa ?? '',
            ),
          },
    difficulty: row.difficulty,
    prepMinutes: Number(row.prep_minutes),
    cookMinutes: Number(row.cook_minutes),
    totalMinutes: Number(row.total_minutes),
    servings: Number(row.servings),
    isPremium: boolOf(row.is_premium),
    isFeatured: boolOf(row.is_featured),
    imageUrl: row.image_url,
    foodRating: Number(row.food_rating_avg),
    foodRatingCount: Number(row.food_rating_count),
    tutorialRating: Number(row.tutorial_rating_avg),
    tutorialRatingCount: Number(row.tutorial_rating_count),
    popularityScore: Number(row.popularity_score),
  };
}

function isValidId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

/**
 * Read-only recipe queries scoped to one country or one region. Results are
 * ordered by popularity, then food rating, then id so pagination is stable.
 */
export class RecipeDiscoveryRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  private paginateBy(
    where: string,
    id: number,
    options: RecipeListOptions,
    orderBy: string,
  ): PaginatedResult<DiscoveryRecipeCard> {
    const locale = resolveLocaleCode(options.locale);
    const page = normalizePage(options.page);
    const pageSize = normalizePageSize(options.pageSize);

    if (!isValidId(id)) {
      return envelope([], 0, page, pageSize);
    }

    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS total ${READABLE_FROM} AND ${where} = ?`)
      .get(id) as { total: number } | undefined;
    const total = totalRow === undefined ? 0 : Number(totalRow.total);

    const params: SQLInputValue[] = [id, pageSize, (page - 1) * pageSize];
    const rows = this.db
      .prepare(
        `SELECT ${CARD_COLUMNS} ${READABLE_FROM} AND ${where} = ?
         ORDER BY ${orderBy}
         LIMIT ? OFFSET ?`,
      )
      .all(...params) as unknown as RecipeCardRow[];

    return envelope(
      rows.map((row) => rowToCard(row, locale)),
      total,
      page,
      pageSize,
    );
  }

  /** Paginated published recipes whose country is `countryId`. */
  listByCountry(
    countryId: number,
    options: RecipeListOptions = {},
  ): PaginatedResult<DiscoveryRecipeCard> {
    return this.paginateBy(
      'rc.country_id',
      countryId,
      options,
      'rc.popularity_score DESC, rc.food_rating_avg DESC, rc.id ASC',
    );
  }

  /** Paginated published recipes whose region is `regionId`. */
  listByRegion(
    regionId: number,
    options: RecipeListOptions = {},
  ): PaginatedResult<DiscoveryRecipeCard> {
    return this.paginateBy(
      'rc.region_id',
      regionId,
      options,
      'rc.popularity_score DESC, rc.food_rating_avg DESC, rc.id ASC',
    );
  }

  /**
   * Paginated published recipes directly assigned to `categoryId`, ordered by
   * the requested sort (`newest` by publication date, `rating` by food rating
   * then rating count, `time` by total minutes). Ties break on the unique
   * recipe id so ordering and pagination stay deterministic.
   */
  listByCategory(
    categoryId: number,
    options: CategoryRecipeListOptions = {},
  ): PaginatedResult<DiscoveryRecipeCard> {
    const sort = normalizeCategorySort(options.sort);
    return this.paginateBy(
      'rc.category_id',
      categoryId,
      options,
      CATEGORY_ORDER_BY[sort],
    );
  }

  /**
   * Active countries that have at least one published, non-deleted recipe in
   * `categoryId`, with the matching recipe count, ordered by count descending
   * then country sort order and English name. Used for category cross-links.
   */
  listCountriesByCategory(
    categoryId: number,
    options: { locale?: string; limit?: number } = {},
  ): CategoryCountryLink[] {
    if (!isValidId(categoryId)) return [];
    const locale = resolveLocaleCode(options.locale);
    const rawLimit =
      typeof options.limit === 'number' && Number.isFinite(options.limit)
        ? Math.floor(options.limit)
        : DEFAULT_CATEGORY_COUNTRY_LIMIT;
    if (rawLimit < 1) return [];
    const limit = Math.min(rawLimit, MAX_CATEGORY_COUNTRY_LIMIT);
    const rows = this.db
      .prepare(
        `SELECT c.id, c.code, c.slug, c.name_en, c.name_fa, c.flag_emoji,
                COUNT(rc.id) AS recipe_count
           FROM recipes rc
           JOIN countries c ON c.id = rc.country_id
          WHERE rc.category_id = ?
            AND rc.status = 'published'
            AND rc.deleted_at IS NULL
            AND c.is_active = 1
          GROUP BY c.id
          ORDER BY recipe_count DESC,
                   c.sort_order ASC,
                   c.name_en COLLATE NOCASE ASC,
                   c.id ASC
          LIMIT ?`,
      )
      .all(categoryId, limit) as unknown as Array<{
      id: number;
      code: string;
      slug: string;
      name_en: string;
      name_fa: string;
      flag_emoji: string | null;
      recipe_count: number;
    }>;
    return rows.map((row) => ({
      id: Number(row.id),
      code: row.code,
      slug: row.slug,
      name: pick(locale, row.name_en, row.name_fa),
      flagEmoji: row.flag_emoji,
      recipeCount: Number(row.recipe_count),
    }));
  }
}
