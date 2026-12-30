/**
 * Advanced recipe search queries for the shareable `/[locale]/search` page
 * (PRD sections 3.4, 4, 11, 12).
 *
 * Only published, non-deleted recipes are ever returned. Every condition is
 * parameterized — user input never reaches SQL text; sort orders come from a
 * fixed map and list values are bound individually through `json_each` over
 * the recipe's `dietary_flags` / `allergens` JSON arrays.
 *
 * Multilingual matching is built in: free-text and ingredient terms are
 * matched against both the English and Persian columns, so a query typed in
 * either language finds the same recipes regardless of the active locale.
 */
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

import { resolveLocaleCode } from '../i18n/locale.ts';
import { normalizeSearchFilters, type SearchFilters, type SearchSort } from '../domain/search/query-state.ts';
import {
  CARD_COLUMNS,
  READABLE_FROM,
  envelope,
  rowToCard,
  type DiscoveryRecipeCard,
  type PaginatedResult,
  type RecipeCardRow,
} from './recipe-discovery.repository.ts';

/** Fixed ORDER BY clauses per sort option (selected by key, never interpolated). */
const SEARCH_ORDER_BY: Readonly<Record<SearchSort, string>> = Object.freeze({
  relevance:
    'rc.is_featured DESC, rc.popularity_score DESC, rc.food_rating_avg DESC, rc.food_rating_count DESC, rc.id ASC',
  newest: 'rc.published_at DESC, rc.id ASC',
  rating:
    'rc.food_rating_avg DESC, rc.food_rating_count DESC, rc.id ASC',
  time: 'rc.total_minutes ASC, rc.id ASC',
  popularity: 'rc.popularity_score DESC, rc.id ASC',
});

/** Escapes `%`, `_` and `\` so free text is matched literally in LIKE. */
export function escapeLikeTerm(term: string): string {
  return term.replace(/[\\%_]/g, (char) => `\\${char}`);
}

interface WhereParts {
  readonly conditions: readonly string[];
  readonly params: readonly SQLInputValue[];
}

/**
 * Translates canonical filters into parameterized SQL conditions against the
 * `READABLE_FROM` aliases (`rc`, `c`, `cat`). Exported for direct unit tests
 * of the condition builder; the returned SQL never contains user values.
 */
export function buildSearchWhere(filters: SearchFilters): WhereParts {
  const conditions: string[] = [];
  const params: SQLInputValue[] = [];

  if (filters.q !== '') {
    const pattern = `%${escapeLikeTerm(filters.q)}%`;
    conditions.push(
      `(rc.name_en LIKE ? ESCAPE '\\' OR rc.name_fa LIKE ? ESCAPE '\\'` +
        ` OR rc.description_en LIKE ? ESCAPE '\\' OR rc.description_fa LIKE ? ESCAPE '\\')`,
    );
    params.push(pattern, pattern, pattern, pattern);
  }

  if (filters.ingredient !== '') {
    const pattern = `%${escapeLikeTerm(filters.ingredient)}%`;
    conditions.push(
      `EXISTS (SELECT 1 FROM ingredients i WHERE i.recipe_id = rc.id` +
        ` AND (i.name_en LIKE ? ESCAPE '\\' OR i.name_fa LIKE ? ESCAPE '\\'))`,
    );
    params.push(pattern, pattern);
  }

  if (filters.country !== '') {
    conditions.push('c.slug = ?');
    params.push(filters.country);
  }

  if (filters.category !== '') {
    conditions.push('cat.slug = ?');
    params.push(filters.category);
  }

  if (filters.difficulty !== '') {
    conditions.push('rc.difficulty = ?');
    params.push(filters.difficulty);
  }

  for (const flag of filters.diet) {
    conditions.push(
      `EXISTS (SELECT 1 FROM json_each(rc.dietary_flags) WHERE lower(value) = ?)`,
    );
    params.push(flag);
  }

  for (const allergen of filters.exclude) {
    conditions.push(
      `NOT EXISTS (SELECT 1 FROM json_each(rc.allergens) WHERE lower(value) = ?)`,
    );
    params.push(allergen);
  }

  const bounds: ReadonlyArray<[string, number | null]> = [
    ['rc.prep_minutes >= ?', filters.minPrep],
    ['rc.prep_minutes <= ?', filters.maxPrep],
    ['rc.cook_minutes >= ?', filters.minCook],
    ['rc.cook_minutes <= ?', filters.maxCook],
    ['rc.total_minutes >= ?', filters.minTime],
    ['rc.total_minutes <= ?', filters.maxTime],
    ['rc.servings >= ?', filters.minServings],
    ['rc.servings <= ?', filters.maxServings],
    ['rc.food_rating_avg >= ?', filters.minRating],
    ['rc.popularity_score >= ?', filters.minPopularity],
  ];
  for (const [clause, value] of bounds) {
    if (value !== null) {
      conditions.push(clause);
      params.push(value);
    }
  }

  if (filters.premium === 'free') conditions.push('rc.is_premium = 0');
  if (filters.premium === 'premium') conditions.push('rc.is_premium = 1');

  return { conditions, params };
}

/**
 * Read-only recipe search over published recipes. Returns the shared
 * pagination envelope with localized recipe cards.
 */
export class RecipeSearchRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /**
   * Runs the advanced search. `filters` may be a partial filter object; it is
   * canonicalised through `normalizeSearchFilters` so direct callers get the
   * same safety as the URL parser.
   */
  search(
    filters: Partial<SearchFilters> | Readonly<Record<string, unknown>> | null | undefined,
    options: { locale?: string } = {},
  ): PaginatedResult<DiscoveryRecipeCard> {
    const locale = resolveLocaleCode(options.locale);
    const canonical = normalizeSearchFilters(filters);
    const page = canonical.page;
    const pageSize = canonical.pageSize;
    const { conditions, params } = buildSearchWhere(canonical);
    const whereSql =
      conditions.length === 0 ? '' : ` AND ${conditions.join(' AND ')}`;
    const orderBy = SEARCH_ORDER_BY[canonical.sort];

    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS total ${READABLE_FROM} ${whereSql}`)
      .get(...params) as { total: number } | undefined;
    const total = totalRow === undefined ? 0 : Number(totalRow.total);

    const rows = this.db
      .prepare(
        `SELECT ${CARD_COLUMNS} ${READABLE_FROM} ${whereSql}
         ORDER BY ${orderBy}
         LIMIT ? OFFSET ?`,
      )
      .all(...params, pageSize, (page - 1) * pageSize) as unknown as RecipeCardRow[];

    return envelope(
      rows.map((row) => rowToCard(row, locale)),
      total,
      page,
      pageSize,
    );
  }

  /** Distinct dietary flags present on published recipes, sorted. */
  listDietaryFlags(): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT lower(value) AS value
           FROM recipes rc, json_each(rc.dietary_flags)
          WHERE rc.status = 'published' AND rc.deleted_at IS NULL
          ORDER BY value ASC`,
      )
      .all() as unknown as Array<{ value: string }>;
    return rows.map((row) => String(row.value));
  }

  /** Distinct allergens present on published recipes, sorted. */
  listAllergens(): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT lower(value) AS value
           FROM recipes rc, json_each(rc.allergens)
          WHERE rc.status = 'published' AND rc.deleted_at IS NULL
          ORDER BY value ASC`,
      )
      .all() as unknown as Array<{ value: string }>;
    return rows.map((row) => String(row.value));
  }
}
