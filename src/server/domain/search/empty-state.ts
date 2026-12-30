/**
 * Empty-result payload for the search page (PRD 3.4, 25).
 *
 * A search that matches nothing is a normal outcome, not an error: it returns
 * the same `EmptyStateModel` shape the discovery pages use, with a different
 * localised message depending on whether filters were applied (so the user is
 * told to widen their filters rather than to try different keywords).
 */
import {
  buildEmptyState,
  type EmptyStateModel,
} from '../discovery/empty-state.ts';
import {
  hasActiveSearchFilters,
  type SearchFilters,
} from './query-state.ts';

/** Dictionary key used when the search ran with no active filters. */
export const SEARCH_EMPTY_KEY = 'search.empty' as const;
/** Dictionary key used when at least one filter or keyword was applied. */
export const SEARCH_EMPTY_FILTERED_KEY = 'search.emptyFiltered' as const;

/** True when the payload was produced for a filtered search. */
export interface SearchEmptyStateModel extends EmptyStateModel {
  readonly filtered: boolean;
}

/**
 * Builds the localized empty-state payload for a search state. `total === 0`
 * is assumed by the caller; the payload itself depends only on the locale and
 * whether any filter is active.
 */
export function buildSearchEmptyState(
  locale: unknown,
  filters: Partial<SearchFilters> | Readonly<Record<string, unknown>> | null | undefined,
): SearchEmptyStateModel {
  const filtered = hasActiveSearchFilters(filters);
  const base = buildEmptyState(
    locale,
    filtered ? SEARCH_EMPTY_FILTERED_KEY : SEARCH_EMPTY_KEY,
  );
  return { ...base, filtered };
}
