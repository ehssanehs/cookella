/**
 * Page data-loading service for the food category discovery pages
 * (PRD section 3.3, plus 3.4, 11 and 22.3-22.4).
 *
 * App Router pages call these functions and never touch repositories or SQL
 * directly. Each loader composes the read repositories:
 *
 *   - `TaxonomyRepository` for localized categories, their descriptions,
 *     published recipe counts, parent/child relations and active countries;
 *   - `RecipeDiscoveryRepository` for the sortable, paginated recipe cards and
 *     the country cross-links shown on a category page.
 *
 * Unknown or inactive slugs return a `{ status: 'not-found' }` signal (see
 * `isCategoryNotFound`) so the page calls Next's `notFound()` instead of
 * rendering an empty shell. A valid category with no published recipes is
 * still a page: its recipe list is empty and it carries a localized
 * `emptyState` payload instead of throwing.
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
  normalizeCategorySort,
  type CategoryCountryLink,
  type CategoryRecipeSort,
  type DiscoveryRecipeCard,
  type PaginatedResult as RecipePage,
} from '../../repositories/recipe-discovery.repository.ts';
import {
  TaxonomyRepository,
  type Category,
  type PaginatedResult as TaxonomyPage,
} from '../../repositories/taxonomy.repository.ts';
import {
  tDiscovery,
  type DiscoveryMessageKey,
} from './dictionary.ts';
import {
  buildEmptyState,
  type EmptyStateModel,
} from './empty-state.ts';

/* -------------------------------------------------------------------------- */
/* Result types                                                               */
/* -------------------------------------------------------------------------- */

/** Returned for an unknown or inactive category slug instead of an empty page. */
export interface CategoryNotFound {
  readonly status: 'not-found';
  readonly resource: 'category';
  readonly slug: string;
}

/** Pagination metadata with computed previous/next links. */
export interface PaginationLinks {
  readonly page: number;
  readonly pageSize: number;
  readonly total: number;
  readonly totalPages: number;
  readonly hasPreviousPage: boolean;
  readonly hasNextPage: boolean;
  /** Previous-page href, or `null` on the first page / empty results. */
  readonly previousHref: string | null;
  /** Next-page href, or `null` on the last page / empty results. */
  readonly nextHref: string | null;
}

/** One selectable sort option rendered as a link on the category page. */
export interface CategorySortOption {
  readonly value: CategoryRecipeSort;
  readonly label: string;
  readonly href: string;
  readonly active: boolean;
}

/** How a related category is connected to the current category. */
export type RelatedCategoryRelation = 'parent' | 'child' | 'sibling';

/** Localized related-category cross-link. */
export interface RelatedCategoryLink {
  readonly id: number;
  readonly slug: string;
  readonly name: string;
  readonly description: string | null;
  readonly icon: string | null;
  readonly recipeCount: number;
  readonly relation: RelatedCategoryRelation;
  readonly relationLabel: string;
  readonly href: string;
}

/** Localized country cross-link with the matching recipe count. */
export interface RelatedCountryLink extends CategoryCountryLink {
  readonly href: string;
}

/** Payload for `/[locale]/categories`. */
export interface CategoriesIndexData {
  readonly status: 'ok';
  readonly kind: 'categories';
  readonly locale: LocaleCode;
  readonly direction: TextDirection;
  readonly categories: TaxonomyPage<Category>;
  readonly totalCategories: number;
  readonly totalRecipes: number;
  readonly pagination: PaginationLinks;
}

/** Payload for `/[locale]/categories/[slug]`. */
export interface CategoryPageData {
  readonly status: 'ok';
  readonly kind: 'category';
  readonly locale: LocaleCode;
  readonly direction: TextDirection;
  readonly category: Category;
  /** Localized category description, `null` when none is stored. */
  readonly description: string | null;
  /** Active sort order applied to `recipes`. */
  readonly sort: CategoryRecipeSort;
  /** Sort options with localized labels and page-1 hrefs. */
  readonly sortOptions: readonly CategorySortOption[];
  /** Paginated published recipes in this category. */
  readonly recipes: RecipePage<DiscoveryRecipeCard>;
  /** Pagination metadata with previous/next links preserving the sort. */
  readonly pagination: PaginationLinks;
  /** Localized empty-state payload when the category has no recipes. */
  readonly emptyState: EmptyStateModel | null;
  /** Parent, child and sibling category cross-links (localized). */
  readonly relatedCategories: readonly RelatedCategoryLink[];
  /** Active countries with published recipes in this category. */
  readonly relatedCountries: readonly RelatedCountryLink[];
}

export type CategoriesIndexResult = CategoriesIndexData;
export type CategoryPageResult = CategoryPageData | CategoryNotFound;

/* -------------------------------------------------------------------------- */
/* Options and constants                                                      */
/* -------------------------------------------------------------------------- */

export interface CategoryListPageOptions {
  /** Locale for names, descriptions and recipe cards (unknown -> `en`). */
  readonly locale?: string;
  /** 1-based page number for the category listing or its recipes. */
  readonly page?: number;
  /** Items per page, clamped by the repository. */
  readonly pageSize?: number;
}

export interface CategoryPageOptions extends CategoryListPageOptions {
  /** `newest`, `rating` or `time`; unknown values fall back to `newest`. */
  readonly sort?: string;
}

/** Maximum number of related-category links shown on a detail page. */
export const RELATED_CATEGORIES_LIMIT = 8;

/** Maximum number of country cross-links shown on a detail page. */
export const RELATED_COUNTRIES_LIMIT = 6;

const SORT_LABEL_KEYS: Readonly<Record<CategoryRecipeSort, DiscoveryMessageKey>> =
  Object.freeze({
    newest: 'category.sort.newest',
    rating: 'category.sort.rating',
    time: 'category.sort.time',
  });

const RELATION_LABEL_KEYS: Readonly<
  Record<RelatedCategoryRelation, DiscoveryMessageKey>
> = Object.freeze({
  parent: 'category.relation.parent',
  child: 'category.relation.child',
  sibling: 'category.relation.sibling',
});

/** Search-param value shapes accepted from Next.js `searchParams`. */
export type QueryParamValue = string | string[] | undefined;

/* -------------------------------------------------------------------------- */
/* Query parsing and href builders                                            */
/* -------------------------------------------------------------------------- */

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
 * Parses a `?sort=` query value. Only `newest`, `rating` and `time` are
 * accepted; everything else (including missing input) resolves to `newest`.
 */
export function parseCategorySort(value: QueryParamValue): CategoryRecipeSort {
  const raw = Array.isArray(value) ? value[0] : value;
  if (typeof raw !== 'string') return normalizeCategorySort(undefined);
  return normalizeCategorySort(raw.trim().toLowerCase());
}

/** Builds the href for a page of `/[locale]/categories` (page 1 has no query). */
export function buildCategoriesIndexHref(
  locale: LocaleCode,
  page: number,
): string {
  const base = `/${locale}/categories`;
  const safe = Number.isFinite(page) && page > 1 ? Math.floor(page) : 1;
  return safe === 1 ? base : `${base}?page=${safe}`;
}

/**
 * Builds the href for `/[locale]/categories/[slug]` with an optional sort and
 * page. The default sort (`newest`) and page 1 are omitted so canonical links
 * stay clean; parameters are always emitted in `sort` then `page` order.
 */
export function buildCategoryHref(
  locale: LocaleCode,
  slug: string,
  options: { sort?: string; page?: number } = {},
): string {
  const base = `/${locale}/categories/${encodeURIComponent(slug)}`;
  const params: string[] = [];
  const sort = normalizeCategorySort(
    typeof options.sort === 'string' ? options.sort.trim().toLowerCase() : undefined,
  );
  if (sort !== 'newest') params.push(`sort=${sort}`);
  const page =
    typeof options.page === 'number' && Number.isFinite(options.page)
      ? Math.floor(options.page)
      : 1;
  if (page > 1) params.push(`page=${page}`);
  return params.length === 0 ? base : `${base}?${params.join('&')}`;
}

function paginationLinks<T>(
  result: RecipePage<T> | TaxonomyPage<T>,
  hrefForPage: (page: number) => string,
): PaginationLinks {
  return {
    page: result.page,
    pageSize: result.pageSize,
    total: result.total,
    totalPages: result.totalPages,
    hasPreviousPage: result.hasPreviousPage,
    hasNextPage: result.hasNextPage,
    previousHref: result.hasPreviousPage
      ? hrefForPage(result.page - 1)
      : null,
    nextHref: result.hasNextPage ? hrefForPage(result.page + 1) : null,
  };
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

/** True when a loader result is the not-found signal. */
export function isCategoryNotFound<T extends { status: string }>(
  result: T | CategoryNotFound,
): result is CategoryNotFound {
  return result.status === 'not-found';
}

function categoryNotFound(slug: unknown): CategoryNotFound {
  return {
    status: 'not-found',
    resource: 'category',
    slug: typeof slug === 'string' ? slug.trim() : '',
  };
}

function normalizeSlug(slug: unknown): string {
  return typeof slug === 'string' ? slug.trim() : '';
}

function descriptionOf(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function meta(locale: LocaleCode): {
  locale: LocaleCode;
  direction: TextDirection;
} {
  return { locale, direction: getDirection(locale) };
}

function buildRelatedCategories(
  taxonomy: TaxonomyRepository,
  category: Category,
  locale: LocaleCode,
): RelatedCategoryLink[] {
  const all = taxonomy.listCategories({ locale });
  const parent =
    category.parentId === null
      ? undefined
      : all.find((candidate) => candidate.id === category.parentId);
  const children = all.filter(
    (candidate) => candidate.parentId === category.id,
  );
  const siblings = all.filter(
    (candidate) =>
      candidate.id !== category.id &&
      candidate.parentId === category.parentId &&
      (parent === undefined || candidate.id !== parent.id),
  );

  const ordered: Array<{
    category: Category;
    relation: RelatedCategoryRelation;
  }> = [];
  if (parent !== undefined) ordered.push({ category: parent, relation: 'parent' });
  for (const child of children) ordered.push({ category: child, relation: 'child' });
  for (const sibling of siblings) {
    ordered.push({ category: sibling, relation: 'sibling' });
  }

  return ordered.slice(0, RELATED_CATEGORIES_LIMIT).map(({ category: item, relation }) => ({
    id: item.id,
    slug: item.slug,
    name: item.name,
    description: descriptionOf(item.description),
    icon: item.icon,
    recipeCount: item.recipeCount,
    relation,
    relationLabel: tDiscovery(locale, RELATION_LABEL_KEYS[relation]),
    href: `/${locale}/categories/${encodeURIComponent(item.slug)}`,
  }));
}

/* -------------------------------------------------------------------------- */
/* Loaders                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Data for `/[locale]/categories`: paginated active categories with localized
 * names, descriptions and published recipe counts.
 */
export function loadCategoriesPageData(
  db: DatabaseSync,
  options: CategoryListPageOptions = {},
): CategoriesIndexData {
  const locale = resolveLocaleCode(options.locale);
  const taxonomy = new TaxonomyRepository(db);
  const paginated = taxonomy.paginateCategories({
    locale,
    page: options.page,
    pageSize: options.pageSize,
  });
  const allCategories = taxonomy.listCategories({ locale });
  const pagination = paginationLinks(paginated, (page) =>
    buildCategoriesIndexHref(locale, page),
  );
  return {
    status: 'ok',
    kind: 'categories',
    ...meta(locale),
    categories: paginated,
    totalCategories: paginated.total,
    totalRecipes: allCategories.reduce(
      (sum, category) => sum + category.recipeCount,
      0,
    ),
    pagination,
  };
}

/**
 * Data for `/[locale]/categories/[slug]`. Returns a not-found signal for an
 * unknown, blank or inactive category slug. A category with zero published
 * recipes returns `status: 'ok'` with an empty recipe list and a localized
 * `emptyState` payload.
 */
export function loadCategoryPageData(
  db: DatabaseSync,
  slug: string,
  options: CategoryPageOptions = {},
): CategoryPageResult {
  const key = normalizeSlug(slug);
  if (key === '') return categoryNotFound(slug);

  const locale = resolveLocaleCode(options.locale);
  const taxonomy = new TaxonomyRepository(db);
  const recipesRepo = new RecipeDiscoveryRepository(db);

  const category = taxonomy.lookupCategoryBySlug(key, { locale });
  if (category === undefined) return categoryNotFound(slug);

  const sort = parseCategorySort(options.sort);
  const recipes = recipesRepo.listByCategory(category.id, {
    locale,
    page: options.page,
    pageSize: options.pageSize,
    sort,
  });
  const pagination = paginationLinks(recipes, (page) =>
    buildCategoryHref(locale, category.slug, { sort, page }),
  );
  const relatedCategories = buildRelatedCategories(taxonomy, category, locale);
  const relatedCountries = recipesRepo
    .listCountriesByCategory(category.id, {
      locale,
      limit: RELATED_COUNTRIES_LIMIT,
    })
    .map((country) => ({
      ...country,
      href: `/${locale}/countries/${encodeURIComponent(country.slug)}`,
    }));

  return {
    status: 'ok',
    kind: 'category',
    ...meta(locale),
    category,
    description: descriptionOf(category.description),
    sort,
    sortOptions: (Object.keys(SORT_LABEL_KEYS) as CategoryRecipeSort[]).map(
      (value) => ({
        value,
        label: tDiscovery(locale, SORT_LABEL_KEYS[value]),
        href: buildCategoryHref(locale, category.slug, { sort: value, page: 1 }),
        active: value === sort,
      }),
    ),
    recipes,
    pagination,
    emptyState:
      recipes.total === 0
        ? buildEmptyState(locale, 'category.recipesEmpty')
        : null,
    relatedCategories,
    relatedCountries,
  };
}
