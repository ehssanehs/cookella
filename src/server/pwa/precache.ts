/**
 * Deterministic precache list for the Cookella service worker.
 *
 * The list is built only from same-origin, root-relative paths. External URLs,
 * protocol-relative URLs, query strings, fragments, backslashes and traversal
 * segments are rejected so that a generated service worker can never be made
 * to precache a third-party origin.
 *
 * Ordering is fully deterministic: paths are de-duplicated and sorted by
 * code point, so rebuilding the PWA with the same inputs always produces the
 * same precache list (and therefore the same cache version).
 */

/** Offline fallback document always included in the precache list. */
export const OFFLINE_PAGE_PATH = '/offline.html' as const;

/** App-shell routes and static documents required for an offline launch. */
export const APP_SHELL_PATHS: readonly string[] = Object.freeze([
  '/',
  '/en',
  '/fa',
  OFFLINE_PAGE_PATH,
  '/styles/pwa.css',
  '/scripts/cooking-mode.js',
]);

/** Assets used by the interactive cooking mode (cached for offline use). */
export const COOKING_MODE_ASSETS: readonly string[] = Object.freeze([
  '/styles/cooking-mode.css',
]);

/** Icons referenced by the web app manifest and precached with the shell. */
export const PWA_ICON_PATHS: readonly string[] = Object.freeze([
  '/icons/apple-touch-icon.png',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
]);

/** Web app manifests (default plus one per supported locale). */
export const MANIFEST_PATHS: readonly string[] = Object.freeze([
  '/manifest.webmanifest',
  '/manifest.en.webmanifest',
  '/manifest.fa.webmanifest',
]);

/** Complete default precache set. */
export const DEFAULT_PRECACHE_ENTRIES: readonly string[] = Object.freeze([
  ...APP_SHELL_PATHS,
  ...COOKING_MODE_ASSETS,
  ...PWA_ICON_PATHS,
  ...MANIFEST_PATHS,
]);

export type PrecacheErrorCode =
  | 'INVALID_PRECACHE_PATH'
  | 'EXTERNAL_PRECACHE_PATH';

/** Typed error raised when a precache entry is not a safe same-origin path. */
export class PrecacheError extends Error {
  readonly code: PrecacheErrorCode;

  constructor(code: PrecacheErrorCode, message: string) {
    super(message);
    this.name = 'PrecacheError';
    this.code = code;
  }
}

/** Type guard for errors raised intentionally by this module. */
export function isPrecacheError(value: unknown): value is PrecacheError {
  return value instanceof PrecacheError;
}

const SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
// eslint-disable-next-line no-control-regex
const CONTROL_PATTERN = /[\u0000-\u001f\u007f]/;

/**
 * True when `value` is an acceptable same-origin, root-relative precache path.
 * Never throws.
 */
export function isSameOriginPrecachePath(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    normalizePrecachePath(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Validates and normalizes one precache path.
 *
 * Accepted input is a root-relative path such as `/en` or `/icons/icon-192.png`.
 * A trailing slash is removed (except for the root `/`). Everything else —
 * absolute URLs, protocol-relative URLs, scheme-like prefixes, query strings,
 * fragments, backslashes, control characters, empty segments and `.`/`..`
 * segments — raises a typed `PrecacheError`.
 */
export function normalizePrecachePath(input: unknown): string {
  if (typeof input !== 'string') {
    throw new PrecacheError(
      'INVALID_PRECACHE_PATH',
      'Precache path must be a string.',
    );
  }
  const value = input.trim();
  if (value === '') {
    throw new PrecacheError(
      'INVALID_PRECACHE_PATH',
      'Precache path must not be empty.',
    );
  }
  if (CONTROL_PATTERN.test(value)) {
    throw new PrecacheError(
      'INVALID_PRECACHE_PATH',
      'Precache path must not contain control characters.',
    );
  }
  if (SCHEME_PATTERN.test(value)) {
    throw new PrecacheError(
      'EXTERNAL_PRECACHE_PATH',
      `Precache path must be same-origin, got "${value}".`,
    );
  }
  if (value.startsWith('//')) {
    throw new PrecacheError(
      'EXTERNAL_PRECACHE_PATH',
      `Precache path must not be protocol-relative, got "${value}".`,
    );
  }
  if (value.includes('\\')) {
    throw new PrecacheError(
      'INVALID_PRECACHE_PATH',
      'Precache path must not contain backslashes.',
    );
  }
  if (value.includes('?') || value.includes('#')) {
    throw new PrecacheError(
      'INVALID_PRECACHE_PATH',
      'Precache path must not contain a query string or fragment.',
    );
  }
  if (!value.startsWith('/')) {
    throw new PrecacheError(
      'INVALID_PRECACHE_PATH',
      `Precache path must start with "/", got "${value}".`,
    );
  }

  if (value === '/') return '/';

  const segments = value.split('/').slice(1);
  // A single trailing slash is allowed for non-root paths and removed.
  if (segments.length > 1 && segments[segments.length - 1] === '') {
    segments.pop();
  }
  for (const segment of segments) {
    if (segment === '') {
      throw new PrecacheError(
        'INVALID_PRECACHE_PATH',
        'Precache path must not contain empty segments.',
      );
    }
    if (segment === '.' || segment === '..') {
      throw new PrecacheError(
        'INVALID_PRECACHE_PATH',
        'Precache path must not contain traversal segments.',
      );
    }
  }

  return `/${segments.join('/')}`;
}

function comparePaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Builds the deterministic precache list: every entry is validated as a
 * same-origin path, duplicates are removed and the result is sorted by code
 * point. Returns a frozen array.
 */
export function buildPrecacheList(
  entries: readonly string[] = DEFAULT_PRECACHE_ENTRIES,
): readonly string[] {
  if (!Array.isArray(entries)) {
    throw new PrecacheError(
      'INVALID_PRECACHE_PATH',
      'Precache entries must be an array of paths.',
    );
  }
  const unique = new Set<string>();
  for (const entry of entries) {
    unique.add(normalizePrecachePath(entry));
  }
  return Object.freeze(Array.from(unique).sort(comparePaths));
}

/**
 * Returns true only when every entry in `entries` is a same-origin precache
 * path and the array contains no duplicates. Useful as a defensive check on
 * generated build output.
 */
export function isDeterministicPrecacheList(entries: unknown): boolean {
  if (!Array.isArray(entries)) return false;
  const seen = new Set<string>();
  let previous: string | null = null;
  for (const entry of entries) {
    if (!isSameOriginPrecachePath(entry)) return false;
    if (seen.has(entry)) return false;
    seen.add(entry);
    if (previous !== null && comparePaths(previous, entry) >= 0) return false;
    previous = entry;
  }
  return true;
}
