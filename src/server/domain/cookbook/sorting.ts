/**
 * Deterministic ordering for cookbook favourites and collection entries.
 *
 * Supported options:
 *  - `recently_added` (default): newest first;
 *  - `alphabetical`: title A→Z, case- and diacritic-insensitive;
 *  - `rating`: highest food rating first, unrated recipes last.
 *
 * Every comparison ends with the recipe id as a tiebreaker so equal keys never
 * depend on input order or engine sort stability. Text comparison uses a
 * locale-independent lowercase code-unit comparison rather than `localeCompare`
 * so results are identical on every machine and ICU build.
 */

export const COOKBOOK_SORT_OPTIONS = [
  'recently_added',
  'alphabetical',
  'rating',
] as const;

export type CookbookSortOption = (typeof COOKBOOK_SORT_OPTIONS)[number];

export const DEFAULT_COOKBOOK_SORT: CookbookSortOption = 'recently_added';

/** Returns true when `value` is a supported sort option. */
export function isCookbookSortOption(value: unknown): value is CookbookSortOption {
  return (
    typeof value === 'string' &&
    (COOKBOOK_SORT_OPTIONS as readonly string[]).includes(value)
  );
}

/**
 * Parses a user-supplied sort value. Unknown or absent values fall back to
 * `recently_added`; `title` and `name` are accepted as aliases of
 * `alphabetical` and `recent` / `newest` as aliases of `recently_added`.
 */
export function parseCookbookSort(
  value: unknown,
  fallback: CookbookSortOption = DEFAULT_COOKBOOK_SORT,
): CookbookSortOption {
  if (isCookbookSortOption(value)) return value;
  if (typeof value !== 'string') return fallback;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'title' || normalized === 'name' || normalized === 'a-z') {
    return 'alphabetical';
  }
  if (normalized === 'recent' || normalized === 'newest' || normalized === 'added') {
    return 'recently_added';
  }
  if (normalized === 'top' || normalized === 'highest_rated') return 'rating';
  return fallback;
}

/** Locale-independent, case- and diacritic-insensitive comparison key. */
function textKey(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

/** Deterministic ascending text comparison with a stable tiebreaker. */
export function compareTextDeterministic(a: string, b: string): number {
  const left = textKey(a);
  const right = textKey(b);
  if (left < right) return -1;
  if (left > right) return 1;
  // Folded keys are equal ("Apple" / "apple", "äpfel" / "apfel"); treat them
  // as tied and let the caller's id tiebreaker decide the final order.
  return 0;
}

/** Minimal entry shape needed for sorting. */
export interface SortableCookbookEntry {
  recipeId: string;
  /** Time the recipe was added to the cookbook (favourite/collection item). */
  addedAt: string;
  title: string;
  rating: number | null;
}

function timestampKey(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

function byRecipeId(a: SortableCookbookEntry, b: SortableCookbookEntry): number {
  if (a.recipeId < b.recipeId) return -1;
  if (a.recipeId > b.recipeId) return 1;
  return 0;
}

/**
 * Comparator for the requested sort option. It is a total order: for any two
 * distinct entries the result is non-zero, so output is fully deterministic.
 */
export function compareCookbookEntries(
  a: SortableCookbookEntry,
  b: SortableCookbookEntry,
  option: CookbookSortOption,
): number {
  if (option === 'alphabetical') {
    const byTitle = compareTextDeterministic(a.title, b.title);
    return byTitle !== 0 ? byTitle : byRecipeId(a, b);
  }
  if (option === 'rating') {
    const left = a.rating === null ? Number.NEGATIVE_INFINITY : a.rating;
    const right = b.rating === null ? Number.NEGATIVE_INFINITY : b.rating;
    if (left !== right) return right > left ? 1 : -1;
    const byTitle = compareTextDeterministic(a.title, b.title);
    return byTitle !== 0 ? byTitle : byRecipeId(a, b);
  }
  // recently_added: newest first; invalid timestamps sort last.
  const left = timestampKey(a.addedAt);
  const right = timestampKey(b.addedAt);
  if (left !== right) return right > left ? 1 : -1;
  return byRecipeId(a, b);
}

/** Returns a new, sorted array without mutating the input. */
export function sortCookbookEntries<T extends SortableCookbookEntry>(
  entries: readonly T[],
  option: CookbookSortOption = DEFAULT_COOKBOOK_SORT,
): T[] {
  const sortOption = isCookbookSortOption(option) ? option : DEFAULT_COOKBOOK_SORT;
  return [...entries].sort((a, b) => compareCookbookEntries(a, b, sortOption));
}
