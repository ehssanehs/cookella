/**
 * Pure pagination and result-count payload builders for the search page
 * (PRD 3.4, 22.3-22.4).
 *
 * `buildPaginationModel` is the framework-free pagination control model:
 * clamped current page, total pages, previous/next page numbers, a windowed
 * list of page numbers with ellipses, and the visible result range.
 * `buildSearchPagination` attaches locale-prefixed hrefs that preserve the
 * full filter state. `buildTotalCountPayload` produces the localised
 * "N recipes found" / "Showing X to Y of Z" display payload asserted by tests
 * without rendering React.
 */
import {
  getDirection,
  resolveLocaleCode,
  type LocaleCode,
  type TextDirection,
} from '../../i18n/locale.ts';
import {
  tDiscovery,
} from '../discovery/dictionary.ts';
import {
  DEFAULT_SEARCH_PAGE_SIZE,
  MAX_SEARCH_PAGE_SIZE,
  buildSearchHref,
  normalizeSearchFilters,
  type SearchFilters,
} from './query-state.ts';

/** Default number of numeric page links shown in the window. */
export const DEFAULT_MAX_PAGE_LINKS = 7;

export interface PaginationModelInput {
  /** Requested 1-based page; sanitised and clamped to the last page. */
  readonly page?: number;
  /** Items per page (sanitised to 1..48). */
  readonly pageSize?: number;
  /** Total number of matching rows. */
  readonly total?: number;
  /** Maximum numeric links in the window (odd, 3..9, default 7). */
  readonly maxLinks?: number;
}

/** One numeric page link in the control window. */
export interface PaginationPageItem {
  readonly type: 'page';
  readonly page: number;
  readonly label: string;
  readonly current: boolean;
}

/** Placeholder for skipped pages between window edges. */
export interface PaginationEllipsisItem {
  readonly type: 'ellipsis';
}

export type PaginationItem = PaginationPageItem | PaginationEllipsisItem;

/** Numeric pagination control model (no hrefs yet). */
export interface PaginationModel {
  readonly kind: 'pagination';
  /** Control page after clamping to `1..totalPages` (1 when empty). */
  readonly page: number;
  /** Sanitised page requested by the URL, before clamping. */
  readonly requestedPage: number;
  readonly pageSize: number;
  readonly total: number;
  /** `0` when there are no results. */
  readonly totalPages: number;
  readonly hasPreviousPage: boolean;
  readonly hasNextPage: boolean;
  readonly previousPage: number | null;
  readonly nextPage: number | null;
  /** Numeric page numbers rendered in the window, ascending. */
  readonly pages: readonly number[];
  /** Window items with ellipses for skipped ranges. */
  readonly items: readonly PaginationItem[];
  /** 1-based inclusive range of rows on the current page (0..0 when empty). */
  readonly range: { readonly from: number; readonly to: number };
}

function toSafeInt(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const floored = Math.floor(value);
  if (!Number.isSafeInteger(floored)) return fallback;
  return floored;
}

function normalizeMaxLinks(value: unknown): number {
  const raw = toSafeInt(value, DEFAULT_MAX_PAGE_LINKS);
  let links = raw < 3 ? 3 : raw > 9 ? 9 : raw;
  if (links % 2 === 0) links -= 1;
  return links;
}

function buildWindow(
  current: number,
  totalPages: number,
  maxLinks: number,
): PaginationItem[] {
  if (totalPages <= 0) return [];
  if (totalPages <= maxLinks) {
    const all: PaginationItem[] = [];
    for (let page = 1; page <= totalPages; page += 1) {
      all.push({
        type: 'page',
        page,
        label: String(page),
        current: page === current,
      });
    }
    return all;
  }

  // Show at most `maxLinks` numeric links in total: the first page, the last
  // page, and a window of `maxLinks - 2` pages around the current page. When
  // the window touches an edge, it slides inward instead of duplicating it.
  const inner = maxLinks - 2;
  const start = Math.max(2, current - Math.floor(inner / 2));
  let startPage = start;
  let endPage = startPage + inner - 1;
  if (endPage >= totalPages) {
    endPage = totalPages - 1;
    startPage = Math.max(2, endPage - inner + 1);
  }

  const items: PaginationItem[] = [];
  const pushPage = (page: number) => {
    items.push({
      type: 'page',
      page,
      label: String(page),
      current: page === current,
    });
  };

  pushPage(1);
  if (startPage > 2) items.push({ type: 'ellipsis' });
  for (let page = startPage; page <= endPage; page += 1) pushPage(page);
  if (endPage < totalPages - 1) items.push({ type: 'ellipsis' });
  pushPage(totalPages);
  return items;
}

/**
 * Builds the pagination control model from a requested page, page size and
 * total row count. Out-of-range pages are clamped for the controls (while
 * `requestedPage` keeps the raw request), and an empty result set yields a
 * single disabled control with no page links.
 */
export function buildPaginationModel(
  input: PaginationModelInput = {},
): PaginationModel {
  const requestedRaw = toSafeInt(input.page, 1);
  const requestedPage = requestedRaw < 1 ? 1 : requestedRaw;

  const sizeRaw = toSafeInt(input.pageSize, DEFAULT_SEARCH_PAGE_SIZE);
  const pageSize =
    sizeRaw < 1
      ? DEFAULT_SEARCH_PAGE_SIZE
      : sizeRaw > MAX_SEARCH_PAGE_SIZE
        ? MAX_SEARCH_PAGE_SIZE
        : sizeRaw;

  const totalRaw = toSafeInt(input.total, 0);
  const total = totalRaw < 0 ? 0 : totalRaw;

  const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize);
  const page = totalPages === 0 ? 1 : Math.min(requestedPage, totalPages);

  const hasPreviousPage = totalPages > 0 && page > 1;
  const hasNextPage = totalPages > 0 && page < totalPages;
  const previousPage = hasPreviousPage ? page - 1 : null;
  const nextPage = hasNextPage ? page + 1 : null;

  const items = buildWindow(page, totalPages, normalizeMaxLinks(input.maxLinks));
  const pages = items
    .filter((item): item is PaginationPageItem => item.type === 'page')
    .map((item) => item.page);

  const from = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const to = total === 0 ? 0 : Math.min(total, page * pageSize);

  return {
    kind: 'pagination',
    page,
    requestedPage,
    pageSize,
    total,
    totalPages,
    hasPreviousPage,
    hasNextPage,
    previousPage,
    nextPage,
    pages,
    items,
    range: { from, to },
  };
}

/* -------------------------------------------------------------------------- */
/* Search-specific pagination with hrefs                                      */
/* -------------------------------------------------------------------------- */

export interface SearchPaginationPageItem {
  readonly type: 'page';
  readonly page: number;
  readonly label: string;
  readonly current: boolean;
  readonly href: string;
}

export interface SearchPaginationEllipsisItem {
  readonly type: 'ellipsis';
}

export type SearchPaginationItem =
  | SearchPaginationPageItem
  | SearchPaginationEllipsisItem;

/** Pagination control model with locale-prefixed, filter-preserving hrefs. */
export interface SearchPaginationModel {
  readonly kind: 'pagination';
  readonly locale: LocaleCode;
  readonly direction: TextDirection;
  readonly page: number;
  readonly requestedPage: number;
  readonly pageSize: number;
  readonly total: number;
  readonly totalPages: number;
  readonly hasPreviousPage: boolean;
  readonly hasNextPage: boolean;
  readonly previousPage: number | null;
  readonly nextPage: number | null;
  readonly previousHref: string | null;
  readonly nextHref: string | null;
  readonly pages: readonly number[];
  readonly items: readonly SearchPaginationItem[];
  readonly range: { readonly from: number; readonly to: number };
}

/**
 * Builds pagination for a search state. Every href keeps all active filters
 * and changes only `page`; page 1 omits the `page` parameter.
 */
export function buildSearchPagination(
  locale: unknown,
  filters: Partial<SearchFilters> | Readonly<Record<string, unknown>> | null | undefined,
  total: number,
  options: { maxLinks?: number } = {},
): SearchPaginationModel {
  const code = resolveLocaleCode(locale);
  const canonical = normalizeSearchFilters(filters);
  const base = buildPaginationModel({
    page: canonical.page,
    pageSize: canonical.pageSize,
    total,
    maxLinks: options.maxLinks,
  });
  const hrefFor = (page: number) => buildSearchHref(code, { ...canonical, page });
  const items: SearchPaginationItem[] = base.items.map((item) =>
    item.type === 'page'
      ? { ...item, href: hrefFor(item.page) }
      : { type: 'ellipsis' },
  );
  return {
    kind: 'pagination',
    locale: code,
    direction: getDirection(code),
    page: base.page,
    requestedPage: base.requestedPage,
    pageSize: base.pageSize,
    total: base.total,
    totalPages: base.totalPages,
    hasPreviousPage: base.hasPreviousPage,
    hasNextPage: base.hasNextPage,
    previousPage: base.previousPage,
    nextPage: base.nextPage,
    previousHref:
      base.previousPage === null ? null : hrefFor(base.previousPage),
    nextHref: base.nextPage === null ? null : hrefFor(base.nextPage),
    pages: base.pages,
    items,
    range: base.range,
  };
}

/* -------------------------------------------------------------------------- */
/* Total-count display payload                                                */
/* -------------------------------------------------------------------------- */

/** Localised result-count display strings for the search page. */
export interface TotalCountPayload {
  readonly kind: 'result-count';
  readonly locale: LocaleCode;
  readonly direction: TextDirection;
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
  readonly totalPages: number;
  readonly from: number;
  readonly to: number;
  readonly hasResults: boolean;
  /** Dictionary key of the primary count sentence. */
  readonly key: 'search.resultsCount' | 'search.resultsCountOne';
  /** Localised primary sentence, e.g. "12 recipes found". */
  readonly text: string;
  /** Dictionary key of the range sentence. */
  readonly rangeKey: 'search.resultsRange';
  /** Localised range sentence, or `''` when there are no results. */
  readonly rangeText: string;
}

/**
 * Builds the display payload for the result count and visible range. The
 * primary sentence always reflects the TOTAL number of matches (not the rows
 * on the current page); the range sentence is empty for zero results.
 */
export function buildTotalCountPayload(
  locale: unknown,
  input: PaginationModelInput = {},
): TotalCountPayload {
  const code = resolveLocaleCode(locale);
  const base = buildPaginationModel(input);
  const hasResults = base.total > 0;
  const countKey =
    base.total === 1 ? 'search.resultsCountOne' : 'search.resultsCount';
  return {
    kind: 'result-count',
    locale: code,
    direction: getDirection(code),
    total: base.total,
    page: base.page,
    pageSize: base.pageSize,
    totalPages: base.totalPages,
    from: base.range.from,
    to: base.range.to,
    hasResults,
    key: countKey,
    text: tDiscovery(code, countKey, { count: base.total }),
    rangeKey: 'search.resultsRange',
    rangeText: hasResults
      ? tDiscovery(code, 'search.resultsRange', {
          from: base.range.from,
          to: base.range.to,
          total: base.total,
        })
      : '',
  };
}

/** Total-count payload for a search state (uses its page and pageSize). */
export function buildSearchTotalCountPayload(
  locale: unknown,
  filters: Partial<SearchFilters> | Readonly<Record<string, unknown>> | null | undefined,
  total: number,
): TotalCountPayload {
  const canonical = normalizeSearchFilters(filters);
  return buildTotalCountPayload(locale, {
    page: canonical.page,
    pageSize: canonical.pageSize,
    total,
  });
}
