/**
 * Read repository for the Cookella discovery taxonomy (PRD sections 3.1-3.4):
 * countries, regions, categories and tags.
 *
 * Owns every query behind country, region and category landing pages:
 *  - localized names and descriptions in English (`en`) and Persian (`fa`),
 *  - recipe counts limited to published, non-deleted recipes,
 *  - region <-> country relations (each region carries its country; a country
 *    can list its regions),
 *  - category parent/child sub-groupings rendered as a tree, and
 *  - tag queries by kind, recipe, popularity and free-text search.
 *
 * The repository never opens its own connection: callers pass an open
 * `node:sqlite` `DatabaseSync` handle that has been migrated with the
 * Cookella migrations (tables `countries`, `regions`, `categories`, `tags`,
 * `recipes` and `recipe_tags` live in migrations 0001 and 0002).
 *
 * Every query is fully parameterized with `?` placeholders; untrusted slugs,
 * search terms and ids never reach the SQL text. Unknown slugs return
 * `undefined` (lookups) or `[]` (listings) instead of throwing.
 */
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

import { resolveLocaleCode, type LocaleCode } from '../i18n/locale.ts';

/* -------------------------------------------------------------------------- */
/* Public types                                                               */
/* -------------------------------------------------------------------------- */

/** Locale codes supported by taxonomy content. */
export type TaxonomyLocale = LocaleCode;

/** Tag kinds declared by the `tags.kind` CHECK constraint. */
export const TAG_KINDS = [
  'general',
  'dietary',
  'technique',
  'season',
  'occasion',
] as const;

export type TagKind = (typeof TAG_KINDS)[number];

/** Resources addressable through the generic `lookupBySlug` helper. */
export type TaxonomyResource =
  | 'country'
  | 'countries'
  | 'region'
  | 'regions'
  | 'category'
  | 'categories'
  | 'tag'
  | 'tags';

export interface Country {
  id: number;
  code: string;
  slug: string;
  /** Name in the requested locale. */
  name: string;
  nameEn: string;
  nameFa: string;
  /** Description in the requested locale, when present. */
  description: string | null;
  descriptionEn: string | null;
  descriptionFa: string | null;
  nativeName: string | null;
  flagEmoji: string | null;
  isActive: boolean;
  sortOrder: number;
  /** Active regions attached to this country. */
  regionCount: number;
  /** Published, non-deleted recipes whose country is this country. */
  recipeCount: number;
  /** Present only when `withRegions` was requested. */
  regions?: Region[];
}

/** Minimal country reference embedded in every region record. */
export interface CountryRef {
  id: number;
  code: string;
  slug: string;
  name: string;
  nameEn: string;
  nameFa: string;
  flagEmoji: string | null;
}

export interface Region {
  id: number;
  countryId: number;
  slug: string;
  name: string;
  nameEn: string;
  nameFa: string;
  description: string | null;
  descriptionEn: string | null;
  descriptionFa: string | null;
  isActive: boolean;
  sortOrder: number;
  /** Published, non-deleted recipes whose region is this region. */
  recipeCount: number;
  /** The country this region belongs to, localized for the same locale. */
  country: CountryRef;
}

export interface Category {
  id: number;
  slug: string;
  name: string;
  nameEn: string;
  nameFa: string;
  description: string | null;
  descriptionEn: string | null;
  descriptionFa: string | null;
  icon: string | null;
  parentId: number | null;
  parentSlug: string | null;
  isActive: boolean;
  sortOrder: number;
  /** Published, non-deleted recipes directly assigned to this category. */
  recipeCount: number;
  /** Number of direct subcategories. */
  childCount: number;
}

export interface CategoryNode extends Category {
  children: CategoryNode[];
  /** Direct recipe count plus the recipe counts of every descendant. */
  totalRecipeCount: number;
}

export interface Tag {
  id: number;
  slug: string;
  name: string;
  nameEn: string;
  nameFa: string;
  kind: TagKind;
  /** Published, non-deleted recipes carrying this tag. */
  recipeCount: number;
}

/** Shared pagination envelope: `{ rows, total, page, pageSize, ... }`. */
export interface PaginatedResult<T> {
  rows: T[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPreviousPage: boolean;
}

export interface PaginationOptions {
  /** 1-based page number (default 1). */
  page?: number;
  /** Items per page, clamped to 1..100 (default 20). */
  pageSize?: number;
}

export interface CountryListOptions {
  /** Locale for names and descriptions; unknown values fall back to `en`. */
  locale?: string;
  /** Include rows with `is_active = 0` (default false). */
  includeInactive?: boolean;
  /** Case-insensitive substring match on names and slug. */
  search?: string;
  /** Attach each country's regions under `regions`. */
  withRegions?: boolean;
}

export interface RegionListOptions {
  locale?: string;
  includeInactive?: boolean;
  countryId?: number;
  countryCode?: string;
  countrySlug?: string;
  /** Case-insensitive substring match on names, slug and country name. */
  search?: string;
}

export interface RegionLookupOptions {
  locale?: string;
  includeInactive?: boolean;
  /** Disambiguate a region slug that exists in several countries. */
  countryId?: number;
  countryCode?: string;
  countrySlug?: string;
}

export interface CategoryListOptions {
  locale?: string;
  includeInactive?: boolean;
  /** `null` restricts to root categories; a number restricts to its children. */
  parentId?: number | null;
  /** Restrict to children of the category with this slug. */
  parentSlug?: string;
  /** Shorthand for `parentId: null`. */
  rootsOnly?: boolean;
  /** Case-insensitive substring match on names, slug and description. */
  search?: string;
}

export interface TagListOptions {
  locale?: string;
  kind?: TagKind;
  /** Case-insensitive substring match on names and slug. */
  search?: string;
  /** Restrict to tags attached to this recipe id. */
  recipeId?: number;
  /** Maximum number of rows to return (no limit when omitted). */
  limit?: number;
  /** Rows to skip before returning results. */
  offset?: number;
  /** `name` (default) sorts alphabetically; `recipes` sorts by usage. */
  sort?: 'name' | 'recipes';
}

export interface LookupOptions {
  locale?: string;
  includeInactive?: boolean;
  countryId?: number;
  countryCode?: string;
  countrySlug?: string;
}

/* -------------------------------------------------------------------------- */
/* Row shapes                                                                 */
/* -------------------------------------------------------------------------- */

interface CountryRow {
  id: number;
  code: string;
  slug: string;
  name_en: string;
  name_fa: string;
  native_name: string | null;
  description_en: string | null;
  description_fa: string | null;
  flag_emoji: string | null;
  is_active: number;
  sort_order: number;
  region_count: number;
  recipe_count: number;
}

interface RegionRow {
  id: number;
  country_id: number;
  slug: string;
  name_en: string;
  name_fa: string;
  description_en: string | null;
  description_fa: string | null;
  is_active: number;
  sort_order: number;
  recipe_count: number;
  country_code: string;
  country_slug: string;
  country_name_en: string;
  country_name_fa: string;
  country_flag_emoji: string | null;
}

interface CategoryRow {
  id: number;
  slug: string;
  name_en: string;
  name_fa: string;
  description_en: string | null;
  description_fa: string | null;
  icon: string | null;
  parent_id: number | null;
  parent_slug: string | null;
  is_active: number;
  sort_order: number;
  recipe_count: number;
  child_count: number;
}

interface TagRow {
  id: number;
  slug: string;
  name_en: string;
  name_fa: string;
  kind: string;
  recipe_count: number;
}

/* -------------------------------------------------------------------------- */
/* Normalisation helpers                                                      */
/* -------------------------------------------------------------------------- */

const MAX_PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 20;

function localeOf(input: unknown): TaxonomyLocale {
  return resolveLocaleCode(input);
}

function pick(locale: TaxonomyLocale, en: string, fa: string): string {
  return locale === 'fa' ? fa : en;
}

function pickNullable(
  locale: TaxonomyLocale,
  en: string | null,
  fa: string | null,
): string | null {
  return locale === 'fa' ? fa : en;
}

function boolOf(value: number): boolean {
  return Number(value) !== 0;
}

/**
 * Escapes `%`, `_` and `\` so user search text is matched literally inside a
 * `LIKE ? ESCAPE '\'` pattern.
 */
function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

function textSearch(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/** Returns a trimmed slug, or `null` when the input cannot be a slug. */
function slugOf(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function isTagKind(value: unknown): value is TagKind {
  return (
    typeof value === 'string' &&
    (TAG_KINDS as readonly string[]).includes(value)
  );
}

function normalizePositiveInt(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const floored = Math.floor(value);
  return floored < 1 ? 1 : floored;
}

function normalizeNonNegativeInt(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const floored = Math.floor(value);
  return floored < 0 ? 0 : floored;
}

function normalizePage(value: unknown): number {
  return normalizePositiveInt(value, 1);
}

function normalizePageSize(value: unknown): number {
  const size = normalizePositiveInt(value, DEFAULT_PAGE_SIZE);
  return size > MAX_PAGE_SIZE ? MAX_PAGE_SIZE : size;
}

function envelope<T>(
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

/* -------------------------------------------------------------------------- */
/* Row mappers                                                                */
/* -------------------------------------------------------------------------- */

function rowToCountry(row: CountryRow, locale: TaxonomyLocale): Country {
  return {
    id: Number(row.id),
    code: row.code,
    slug: row.slug,
    name: pick(locale, row.name_en, row.name_fa),
    nameEn: row.name_en,
    nameFa: row.name_fa,
    description: pickNullable(locale, row.description_en, row.description_fa),
    descriptionEn: row.description_en,
    descriptionFa: row.description_fa,
    nativeName: row.native_name,
    flagEmoji: row.flag_emoji,
    isActive: boolOf(row.is_active),
    sortOrder: Number(row.sort_order),
    regionCount: Number(row.region_count),
    recipeCount: Number(row.recipe_count),
  };
}

function rowToRegion(row: RegionRow, locale: TaxonomyLocale): Region {
  return {
    id: Number(row.id),
    countryId: Number(row.country_id),
    slug: row.slug,
    name: pick(locale, row.name_en, row.name_fa),
    nameEn: row.name_en,
    nameFa: row.name_fa,
    description: pickNullable(locale, row.description_en, row.description_fa),
    descriptionEn: row.description_en,
    descriptionFa: row.description_fa,
    isActive: boolOf(row.is_active),
    sortOrder: Number(row.sort_order),
    recipeCount: Number(row.recipe_count),
    country: {
      id: Number(row.country_id),
      code: row.country_code,
      slug: row.country_slug,
      name: pick(locale, row.country_name_en, row.country_name_fa),
      nameEn: row.country_name_en,
      nameFa: row.country_name_fa,
      flagEmoji: row.country_flag_emoji,
    },
  };
}

function rowToCategory(row: CategoryRow, locale: TaxonomyLocale): Category {
  return {
    id: Number(row.id),
    slug: row.slug,
    name: pick(locale, row.name_en, row.name_fa),
    nameEn: row.name_en,
    nameFa: row.name_fa,
    description: pickNullable(locale, row.description_en, row.description_fa),
    descriptionEn: row.description_en,
    descriptionFa: row.description_fa,
    icon: row.icon,
    parentId: row.parent_id === null ? null : Number(row.parent_id),
    parentSlug: row.parent_slug,
    isActive: boolOf(row.is_active),
    sortOrder: Number(row.sort_order),
    recipeCount: Number(row.recipe_count),
    childCount: Number(row.child_count),
  };
}

function rowToTag(row: TagRow, locale: TaxonomyLocale): Tag {
  return {
    id: Number(row.id),
    slug: row.slug,
    name: pick(locale, row.name_en, row.name_fa),
    nameEn: row.name_en,
    nameFa: row.name_fa,
    kind: (isTagKind(row.kind) ? row.kind : 'general') as TagKind,
    recipeCount: Number(row.recipe_count),
  };
}

/* -------------------------------------------------------------------------- */
/* Repository                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Read-only taxonomy queries over an open, migrated `DatabaseSync` handle.
 * Constructing the repository never issues DDL and never opens a connection.
 */
export class TaxonomyRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /* ---------------------------------------------------------------------- */
  /* Countries                                                              */
  /* ---------------------------------------------------------------------- */

  private countrySelect(includeInactive: boolean): string {
    const regionFilter = includeInactive ? '' : ' AND r.is_active = 1';
    return `
      SELECT c.*,
             (SELECT COUNT(*) FROM regions r
               WHERE r.country_id = c.id${regionFilter}) AS region_count,
             (SELECT COUNT(*) FROM recipes rc
               WHERE rc.country_id = c.id
                 AND rc.status = 'published'
                 AND rc.deleted_at IS NULL) AS recipe_count
        FROM countries c`;
  }

  private buildCountryFilters(
    options: CountryListOptions,
  ): { where: string; params: SQLInputValue[] } {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (options.includeInactive !== true) clauses.push('c.is_active = 1');
    const search = textSearch(options.search);
    if (search !== null) {
      const pattern = likePattern(search);
      clauses.push(
        `(c.name_en LIKE ? ESCAPE '\\' OR c.name_fa LIKE ? ESCAPE '\\' OR c.slug LIKE ? ESCAPE '\\')`,
      );
      params.push(pattern, pattern, pattern);
    }
    return {
      where: clauses.length === 0 ? '' : `WHERE ${clauses.join(' AND ')}`,
      params,
    };
  }

  /** Lists countries ordered by `sort_order`, then English name. */
  listCountries(options: CountryListOptions = {}): Country[] {
    const locale = localeOf(options.locale);
    const includeInactive = options.includeInactive === true;
    const { where, params } = this.buildCountryFilters(options);
    const rows = this.db
      .prepare(
        `${this.countrySelect(includeInactive)}
         ${where}
         ORDER BY c.sort_order ASC, c.name_en COLLATE NOCASE ASC, c.id ASC`,
      )
      .all(...params) as unknown as CountryRow[];
    const countries = rows.map((row) => rowToCountry(row, locale));
    if (options.withRegions === true) {
      for (const country of countries) {
        country.regions = this.listRegions({
          locale,
          includeInactive,
          countryId: country.id,
        });
      }
    }
    return countries;
  }

  /** Paginated country listing using the shared `{ rows, total, ... }` envelope. */
  paginateCountries(
    options: CountryListOptions & PaginationOptions = {},
  ): PaginatedResult<Country> {
    const locale = localeOf(options.locale);
    const includeInactive = options.includeInactive === true;
    const page = normalizePage(options.page);
    const pageSize = normalizePageSize(options.pageSize);
    const { where, params } = this.buildCountryFilters(options);
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS total FROM countries c ${where}`)
      .get(...params) as { total: number } | undefined;
    const total = totalRow === undefined ? 0 : Number(totalRow.total);
    const rows = this.db
      .prepare(
        `${this.countrySelect(includeInactive)}
         ${where}
         ORDER BY c.sort_order ASC, c.name_en COLLATE NOCASE ASC, c.id ASC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, pageSize, (page - 1) * pageSize) as unknown as CountryRow[];
    return envelope(
      rows.map((row) => rowToCountry(row, locale)),
      total,
      page,
      pageSize,
    );
  }

  /** Returns the country with this exact slug, or `undefined`. */
  lookupCountryBySlug(
    slug: string,
    options: { locale?: string; includeInactive?: boolean } = {},
  ): Country | undefined {
    const key = slugOf(slug);
    if (key === null) return undefined;
    const locale = localeOf(options.locale);
    const includeInactive = options.includeInactive === true;
    const activeClause = includeInactive ? '' : 'AND c.is_active = 1';
    const row = this.db
      .prepare(
        `${this.countrySelect(includeInactive)}
         WHERE c.slug = ? ${activeClause}`,
      )
      .get(key) as CountryRow | undefined;
    return row === undefined ? undefined : rowToCountry(row, locale);
  }

  /** Alias for {@link lookupCountryBySlug}. */
  getCountryBySlug(
    slug: string,
    options: { locale?: string; includeInactive?: boolean } = {},
  ): Country | undefined {
    return this.lookupCountryBySlug(slug, options);
  }

  /**
   * Looks up a country by slug or two-letter code and attaches its regions.
   * Returns `undefined` for unknown or inactive values.
   */
  getCountryWithRegions(
    slugOrCode: string,
    options: { locale?: string; includeInactive?: boolean } = {},
  ): (Country & { regions: Region[] }) | undefined {
    const key = slugOf(slugOrCode);
    if (key === null) return undefined;
    const locale = localeOf(options.locale);
    const includeInactive = options.includeInactive === true;
    const activeClause = includeInactive ? '' : 'AND c.is_active = 1';
    const row = this.db
      .prepare(
        `${this.countrySelect(includeInactive)}
         WHERE (c.slug = ? OR c.code = ?) ${activeClause}`,
      )
      .get(key, key) as CountryRow | undefined;
    if (row === undefined) return undefined;
    const country = rowToCountry(row, locale);
    const regions = this.listRegions({
      locale,
      includeInactive,
      countryId: country.id,
    });
    return { ...country, regions };
  }

  /* ---------------------------------------------------------------------- */
  /* Regions                                                                */
  /* ---------------------------------------------------------------------- */

  private regionSelect(includeInactive: boolean): string {
    const regionFilter = includeInactive ? '' : ' AND r.is_active = 1';
    const countryFilter = includeInactive ? '' : ' AND c.is_active = 1';
    return `
      SELECT r.*,
             c.code AS country_code,
             c.slug AS country_slug,
             c.name_en AS country_name_en,
             c.name_fa AS country_name_fa,
             c.flag_emoji AS country_flag_emoji,
             (SELECT COUNT(*) FROM recipes rc
               WHERE rc.region_id = r.id
                 AND rc.status = 'published'
                 AND rc.deleted_at IS NULL) AS recipe_count
        FROM regions r
        JOIN countries c ON c.id = r.country_id
       WHERE 1 = 1${regionFilter}${countryFilter}`;
  }

  private appendRegionFilters(
    clauses: string[],
    params: SQLInputValue[],
    options: RegionListOptions,
  ): void {
    if (options.countryId !== undefined) {
      if (typeof options.countryId === 'number' && Number.isFinite(options.countryId)) {
        clauses.push('r.country_id = ?');
        params.push(options.countryId);
      } else {
        // Non-numeric id can never match a row.
        clauses.push('1 = 0');
      }
    }
    if (options.countryCode !== undefined) {
      clauses.push('c.code = ?');
      params.push(String(options.countryCode));
    }
    if (options.countrySlug !== undefined) {
      clauses.push('c.slug = ?');
      params.push(String(options.countrySlug));
    }
    const search = textSearch(options.search);
    if (search !== null) {
      const pattern = likePattern(search);
      clauses.push(
        `(r.name_en LIKE ? ESCAPE '\\' OR r.name_fa LIKE ? ESCAPE '\\' OR r.slug LIKE ? ESCAPE '\\' OR c.name_en LIKE ? ESCAPE '\\' OR c.name_fa LIKE ? ESCAPE '\\')`,
      );
      params.push(pattern, pattern, pattern, pattern, pattern);
    }
  }

  private buildRegionQuery(
    options: RegionListOptions,
  ): { sql: string; params: SQLInputValue[]; locale: TaxonomyLocale } {
    const locale = localeOf(options.locale);
    const includeInactive = options.includeInactive === true;
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    this.appendRegionFilters(clauses, params, options);
    const extra = clauses.length === 0 ? '' : `AND ${clauses.join(' AND ')}`;
    const sql = `${this.regionSelect(includeInactive)} ${extra}`;
    return { sql, params, locale };
  }

  /**
   * Lists regions with their country (localized) and published recipe counts,
   * ordered by country then region sort order.
   */
  listRegions(options: RegionListOptions = {}): Region[] {
    const { sql, params, locale } = this.buildRegionQuery(options);
    const rows = this.db
      .prepare(
        `${sql}
         ORDER BY c.sort_order ASC, c.name_en COLLATE NOCASE ASC,
                  r.sort_order ASC, r.name_en COLLATE NOCASE ASC, r.id ASC`,
      )
      .all(...params) as unknown as RegionRow[];
    return rows.map((row) => rowToRegion(row, locale));
  }

  /** Paginated region listing using the shared envelope. */
  paginateRegions(
    options: RegionListOptions & PaginationOptions = {},
  ): PaginatedResult<Region> {
    const { sql, params, locale } = this.buildRegionQuery(options);
    const page = normalizePage(options.page);
    const pageSize = normalizePageSize(options.pageSize);
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS total FROM (${sql})`)
      .get(...params) as { total: number } | undefined;
    const total = totalRow === undefined ? 0 : Number(totalRow.total);
    const rows = this.db
      .prepare(
        `${sql}
         ORDER BY c.sort_order ASC, c.name_en COLLATE NOCASE ASC,
                  r.sort_order ASC, r.name_en COLLATE NOCASE ASC, r.id ASC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, pageSize, (page - 1) * pageSize) as unknown as RegionRow[];
    return envelope(
      rows.map((row) => rowToRegion(row, locale)),
      total,
      page,
      pageSize,
    );
  }

  /** Lists all regions belonging to a country identified by slug or code. */
  listRegionsForCountry(
    countrySlugOrCode: string,
    options: { locale?: string; includeInactive?: boolean } = {},
  ): Region[] {
    const key = slugOf(countrySlugOrCode);
    if (key === null) return [];
    const country = this.db
      .prepare('SELECT id FROM countries WHERE slug = ? OR code = ?')
      .get(key, key) as { id: number } | undefined;
    if (country === undefined) return [];
    return this.listRegions({
      locale: options.locale,
      includeInactive: options.includeInactive,
      countryId: Number(country.id),
    });
  }

  /**
   * Returns the region with this exact slug, or `undefined`. Region slugs are
   * unique per country, so pass `countrySlug` / `countryCode` / `countryId`
   * to disambiguate; otherwise the first match in country sort order wins.
   */
  lookupRegionBySlug(
    slug: string,
    options: RegionLookupOptions = {},
  ): Region | undefined {
    const key = slugOf(slug);
    if (key === null) return undefined;
    const includeInactive = options.includeInactive === true;
    const clauses = ['r.slug = ?'];
    const params: SQLInputValue[] = [key];
    this.appendRegionFilters(clauses, params, {
      countryId: options.countryId,
      countryCode: options.countryCode,
      countrySlug: options.countrySlug,
    });
    const row = this.db
      .prepare(
        `${this.regionSelect(includeInactive)}
           AND ${clauses.join(' AND ')}
         ORDER BY c.sort_order ASC, c.name_en COLLATE NOCASE ASC,
                  r.sort_order ASC, r.name_en COLLATE NOCASE ASC, r.id ASC
         LIMIT 1`,
      )
      .get(...params) as RegionRow | undefined;
    return row === undefined ? undefined : rowToRegion(row, localeOf(options.locale));
  }

  /** Alias for {@link lookupRegionBySlug}. */
  getRegionBySlug(
    slug: string,
    options: RegionLookupOptions = {},
  ): Region | undefined {
    return this.lookupRegionBySlug(slug, options);
  }

  /* ---------------------------------------------------------------------- */
  /* Categories                                                             */
  /* ---------------------------------------------------------------------- */

  private categorySelect(includeInactive: boolean): string {
    const childFilter = includeInactive ? '' : ' AND ch.is_active = 1';
    return `
      SELECT c.*,
             p.slug AS parent_slug,
             (SELECT COUNT(*) FROM categories ch
               WHERE ch.parent_id = c.id${childFilter}) AS child_count,
             (SELECT COUNT(*) FROM recipes rc
               WHERE rc.category_id = c.id
                 AND rc.status = 'published'
                 AND rc.deleted_at IS NULL) AS recipe_count
        FROM categories c
        LEFT JOIN categories p ON p.id = c.parent_id`;
  }

  private buildCategoryFilters(
    options: CategoryListOptions,
  ): { where: string; params: SQLInputValue[] } {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (options.includeInactive !== true) clauses.push('c.is_active = 1');
    if (options.rootsOnly === true) {
      clauses.push('c.parent_id IS NULL');
    }
    if (options.parentId !== undefined) {
      if (options.parentId === null) {
        clauses.push('c.parent_id IS NULL');
      } else if (
        typeof options.parentId === 'number' &&
        Number.isFinite(options.parentId)
      ) {
        clauses.push('c.parent_id = ?');
        params.push(options.parentId);
      } else {
        clauses.push('1 = 0');
      }
    }
    if (options.parentSlug !== undefined) {
      // An unknown parent slug yields NULL, so the comparison matches nothing.
      clauses.push(
        'c.parent_id = (SELECT id FROM categories WHERE slug = ?)',
      );
      params.push(String(options.parentSlug));
    }
    const search = textSearch(options.search);
    if (search !== null) {
      const pattern = likePattern(search);
      clauses.push(
        `(c.name_en LIKE ? ESCAPE '\\' OR c.name_fa LIKE ? ESCAPE '\\' OR c.slug LIKE ? ESCAPE '\\' OR c.description_en LIKE ? ESCAPE '\\' OR c.description_fa LIKE ? ESCAPE '\\')`,
      );
      params.push(pattern, pattern, pattern, pattern, pattern);
    }
    return {
      where: clauses.length === 0 ? '' : `WHERE ${clauses.join(' AND ')}`,
      params,
    };
  }

  /**
   * Lists categories ordered by `sort_order`, then English name. Supports
   * filtering to root categories or the children of one parent.
   */
  listCategories(options: CategoryListOptions = {}): Category[] {
    const locale = localeOf(options.locale);
    const includeInactive = options.includeInactive === true;
    const { where, params } = this.buildCategoryFilters(options);
    const rows = this.db
      .prepare(
        `${this.categorySelect(includeInactive)}
         ${where}
         ORDER BY c.sort_order ASC, c.name_en COLLATE NOCASE ASC, c.id ASC`,
      )
      .all(...params) as unknown as CategoryRow[];
    return rows.map((row) => rowToCategory(row, locale));
  }

  /** Paginated category listing using the shared envelope. */
  paginateCategories(
    options: CategoryListOptions & PaginationOptions = {},
  ): PaginatedResult<Category> {
    const locale = localeOf(options.locale);
    const includeInactive = options.includeInactive === true;
    const page = normalizePage(options.page);
    const pageSize = normalizePageSize(options.pageSize);
    const { where, params } = this.buildCategoryFilters(options);
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS total FROM categories c ${where}`)
      .get(...params) as { total: number } | undefined;
    const total = totalRow === undefined ? 0 : Number(totalRow.total);
    const rows = this.db
      .prepare(
        `${this.categorySelect(includeInactive)}
         ${where}
         ORDER BY c.sort_order ASC, c.name_en COLLATE NOCASE ASC, c.id ASC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, pageSize, (page - 1) * pageSize) as unknown as CategoryRow[];
    return envelope(
      rows.map((row) => rowToCategory(row, locale)),
      total,
      page,
      pageSize,
    );
  }

  /** Alias for {@link paginateCategories}. */
  listCategoriesPaginated(
    options: CategoryListOptions & PaginationOptions = {},
  ): PaginatedResult<Category> {
    return this.paginateCategories(options);
  }

  /** Returns the category with this exact slug, or `undefined`. */
  lookupCategoryBySlug(
    slug: string,
    options: { locale?: string; includeInactive?: boolean } = {},
  ): Category | undefined {
    const key = slugOf(slug);
    if (key === null) return undefined;
    const includeInactive = options.includeInactive === true;
    const activeClause = includeInactive ? '' : 'AND c.is_active = 1';
    const row = this.db
      .prepare(
        `${this.categorySelect(includeInactive)}
         WHERE c.slug = ? ${activeClause}`,
      )
      .get(key) as CategoryRow | undefined;
    return row === undefined
      ? undefined
      : rowToCategory(row, localeOf(options.locale));
  }

  /** Alias for {@link lookupCategoryBySlug}. */
  getCategoryBySlug(
    slug: string,
    options: { locale?: string; includeInactive?: boolean } = {},
  ): Category | undefined {
    return this.lookupCategoryBySlug(slug, options);
  }

  /**
   * Lists the direct children of a category identified by numeric id or slug.
   * Unknown parents yield `[]`.
   */
  listSubcategories(
    parent: number | string,
    options: { locale?: string; includeInactive?: boolean } = {},
  ): Category[] {
    let parentId: number | null = null;
    if (typeof parent === 'number' && Number.isFinite(parent)) {
      parentId = parent;
    } else if (typeof parent === 'string') {
      const key = slugOf(parent);
      if (key === null) return [];
      const row = this.db
        .prepare('SELECT id FROM categories WHERE slug = ?')
        .get(key) as { id: number } | undefined;
      if (row === undefined) return [];
      parentId = Number(row.id);
    } else {
      return [];
    }
    return this.listCategories({
      locale: options.locale,
      includeInactive: options.includeInactive,
      parentId,
    });
  }

  /**
   * Builds the category hierarchy: one node per matching category, with its
   * direct children nested under `children` (in listing order). `recipeCount`
   * stays the direct count; `totalRecipeCount` includes every descendant.
   */
  listCategoryTree(options: CategoryListOptions = {}): CategoryNode[] {
    const flat = this.listCategories(options);
    const nodes = new Map<number, CategoryNode>();
    for (const category of flat) {
      nodes.set(category.id, {
        ...category,
        children: [],
        totalRecipeCount: category.recipeCount,
      });
    }
    const roots: CategoryNode[] = [];
    for (const category of flat) {
      const node = nodes.get(category.id);
      if (node === undefined) continue;
      const parent =
        category.parentId === null ? undefined : nodes.get(category.parentId);
      if (parent === undefined) {
        roots.push(node);
      } else {
        parent.children.push(node);
      }
    }
    const accumulate = (node: CategoryNode): number => {
      let total = node.recipeCount;
      for (const child of node.children) {
        total += accumulate(child);
      }
      node.totalRecipeCount = total;
      return total;
    };
    for (const root of roots) accumulate(root);
    return roots;
  }

  /**
   * Groups categories by parent for sub-grouping views: one entry per root
   * category (with its direct children) plus a trailing `parent: null`-free
   * structure. Categories whose parent was filtered out appear as roots.
   */
  groupCategories(
    options: CategoryListOptions = {},
  ): Array<{ parent: Category; children: Category[] }> {
    const tree = this.listCategoryTree(options);
    return tree.map((node) => {
      const { children, totalRecipeCount: _total, ...parent } = node;
      return {
        parent,
        children: children.map((child) => {
          const { children: _children, totalRecipeCount: _childTotal, ...rest } =
            child;
          return rest;
        }),
      };
    });
  }

  /* ---------------------------------------------------------------------- */
  /* Tags                                                                   */
  /* ---------------------------------------------------------------------- */

  private tagSelect(): string {
    return `
      SELECT t.*,
             (SELECT COUNT(*) FROM recipe_tags rt
                JOIN recipes rc ON rc.id = rt.recipe_id
               WHERE rt.tag_id = t.id
                 AND rc.status = 'published'
                 AND rc.deleted_at IS NULL) AS recipe_count
        FROM tags t`;
  }

  private buildTagFilters(
    options: TagListOptions,
  ): { where: string; params: SQLInputValue[]; valid: boolean } {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    let valid = true;
    if (options.kind !== undefined) {
      if (isTagKind(options.kind)) {
        clauses.push('t.kind = ?');
        params.push(options.kind);
      } else {
        valid = false;
      }
    }
    if (options.recipeId !== undefined) {
      if (
        typeof options.recipeId === 'number' &&
        Number.isFinite(options.recipeId)
      ) {
        clauses.push(
          'EXISTS (SELECT 1 FROM recipe_tags rt WHERE rt.tag_id = t.id AND rt.recipe_id = ?)',
        );
        params.push(options.recipeId);
      } else {
        valid = false;
      }
    }
    const search = textSearch(options.search);
    if (search !== null) {
      const pattern = likePattern(search);
      clauses.push(
        `(t.name_en LIKE ? ESCAPE '\\' OR t.name_fa LIKE ? ESCAPE '\\' OR t.slug LIKE ? ESCAPE '\\')`,
      );
      params.push(pattern, pattern, pattern);
    }
    return {
      where: clauses.length === 0 ? '' : `WHERE ${clauses.join(' AND ')}`,
      params,
      valid,
    };
  }

  private tagOrder(sort: TagListOptions['sort']): string {
    return sort === 'recipes'
      ? 'recipe_count DESC, t.name_en COLLATE NOCASE ASC, t.id ASC'
      : 't.name_en COLLATE NOCASE ASC, t.id ASC';
  }

  /** Lists tags with published recipe counts. Supports kind, recipe and text filters. */
  listTags(options: TagListOptions = {}): Tag[] {
    const locale = localeOf(options.locale);
    const { where, params, valid } = this.buildTagFilters(options);
    if (!valid) return [];
    const clauses: string[] = [where];
    const allParams = [...params];
    let limitClause = '';
    const hasLimit = options.limit !== undefined;
    if (hasLimit) {
      const limit = normalizeNonNegativeInt(options.limit, 0);
      const offset = normalizeNonNegativeInt(options.offset, 0);
      limitClause = 'LIMIT ? OFFSET ?';
      allParams.push(limit, offset);
    } else if (options.offset !== undefined) {
      limitClause = 'LIMIT -1 OFFSET ?';
      allParams.push(normalizeNonNegativeInt(options.offset, 0));
    }
    const rows = this.db
      .prepare(
        `${this.tagSelect()}
         ${clauses.join(' ')}
         ORDER BY ${this.tagOrder(options.sort)}
         ${limitClause}`,
      )
      .all(...allParams) as unknown as TagRow[];
    return rows.map((row) => rowToTag(row, locale));
  }

  /** Paginated tag listing using the shared envelope. */
  paginateTags(
    options: TagListOptions & PaginationOptions = {},
  ): PaginatedResult<Tag> {
    const locale = localeOf(options.locale);
    const page = normalizePage(options.page);
    const pageSize = normalizePageSize(options.pageSize);
    const { where, params, valid } = this.buildTagFilters(options);
    if (!valid) return envelope([], 0, page, pageSize);
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS total FROM tags t ${where}`)
      .get(...params) as { total: number } | undefined;
    const total = totalRow === undefined ? 0 : Number(totalRow.total);
    const rows = this.db
      .prepare(
        `${this.tagSelect()}
         ${where}
         ORDER BY ${this.tagOrder(options.sort)}
         LIMIT ? OFFSET ?`,
      )
      .all(...params, pageSize, (page - 1) * pageSize) as unknown as TagRow[];
    return envelope(
      rows.map((row) => rowToTag(row, locale)),
      total,
      page,
      pageSize,
    );
  }

  /** Returns the tag with this exact slug, or `undefined`. */
  lookupTagBySlug(
    slug: string,
    options: { locale?: string } = {},
  ): Tag | undefined {
    const key = slugOf(slug);
    if (key === null) return undefined;
    const row = this.db
      .prepare(`${this.tagSelect()} WHERE t.slug = ?`)
      .get(key) as TagRow | undefined;
    return row === undefined ? undefined : rowToTag(row, localeOf(options.locale));
  }

  /** Alias for {@link lookupTagBySlug}. */
  getTagBySlug(
    slug: string,
    options: { locale?: string } = {},
  ): Tag | undefined {
    return this.lookupTagBySlug(slug, options);
  }

  /** Lists the tags attached to one recipe, ordered by English name. */
  listTagsForRecipe(
    recipeId: number,
    options: { locale?: string } = {},
  ): Tag[] {
    return this.listTags({
      locale: options.locale,
      recipeId,
      sort: 'name',
    });
  }

  /** Lists the most-used tags (by published recipe count). */
  listPopularTags(limit = 10, options: { locale?: string } = {}): Tag[] {
    return this.listTags({
      locale: options.locale,
      sort: 'recipes',
      limit: normalizeNonNegativeInt(limit, 10),
    });
  }

  /* ---------------------------------------------------------------------- */
  /* Generic lookup                                                         */
  /* ---------------------------------------------------------------------- */

  /**
   * Localized lookup by slug across taxonomy resources. Returns `undefined`
   * for unknown slugs, unknown resources and non-string input; never throws.
   */
  lookupBySlug(
    resource: 'country' | 'countries',
    slug: string,
    options?: LookupOptions,
  ): Country | undefined;
  lookupBySlug(
    resource: 'region' | 'regions',
    slug: string,
    options?: LookupOptions,
  ): Region | undefined;
  lookupBySlug(
    resource: 'category' | 'categories',
    slug: string,
    options?: LookupOptions,
  ): Category | undefined;
  lookupBySlug(
    resource: 'tag' | 'tags',
    slug: string,
    options?: LookupOptions,
  ): Tag | undefined;
  lookupBySlug(
    resource: TaxonomyResource,
    slug: string,
    options?: LookupOptions,
  ): Country | Region | Category | Tag | undefined;
  lookupBySlug(
    resource: TaxonomyResource,
    slug: string,
    options: LookupOptions = {},
  ): Country | Region | Category | Tag | undefined {
    switch (resource) {
      case 'country':
      case 'countries':
        return this.lookupCountryBySlug(slug, {
          locale: options.locale,
          includeInactive: options.includeInactive,
        });
      case 'region':
      case 'regions':
        return this.lookupRegionBySlug(slug, {
          locale: options.locale,
          includeInactive: options.includeInactive,
          countryId: options.countryId,
          countryCode: options.countryCode,
          countrySlug: options.countrySlug,
        });
      case 'category':
      case 'categories':
        return this.lookupCategoryBySlug(slug, {
          locale: options.locale,
          includeInactive: options.includeInactive,
        });
      case 'tag':
      case 'tags':
        return this.lookupTagBySlug(slug, { locale: options.locale });
      default:
        return undefined;
    }
  }
}
