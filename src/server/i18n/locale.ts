/**
 * Locale registry, locale-aware URL helpers and Intl-based formatting.
 *
 * This module is deliberately dependency-free: all localized date, time,
 * number, currency, unit, list and relative-time output comes from the
 * built-in `Intl` APIs shipped with Node.js / the JavaScript runtime. It has
 * no imports at all, so it can be used from server code, route handlers and
 * tests without pulling in a formatting library.
 *
 * Public helpers never throw on untrusted input. Locale inputs of the wrong
 * type, unsupported tags, invalid dates and invalid `Intl` option payloads
 * are either reported as a typed `{ ok: false, error }` result or fall back
 * to English (`DEFAULT_LOCALE`) with an empty string for unformattable
 * values.
 */

/** Locale codes supported by the registry, in display order. */
export const SUPPORTED_LOCALES = ['en', 'fa'] as const;

/** A locale code that the platform knows about. */
export type LocaleCode = (typeof SUPPORTED_LOCALES)[number];

/** Text direction of a locale. */
export type TextDirection = 'ltr' | 'rtl';

/** Locale used when no supported locale is supplied. */
export const DEFAULT_LOCALE: LocaleCode = 'en';

/** Origin used by canonical / hreflang URL builders when none is provided. */
export const DEFAULT_SITE_URL = 'https://cookella.example';

/** The hreflang value that points at the default-locale URL. */
export const HREFLANG_X_DEFAULT = 'x-default' as const;

/** Static metadata for a supported locale. */
export interface LocaleDefinition {
  /** Short locale code used in routes, e.g. `/en` and `/fa`. */
  readonly code: LocaleCode;
  /** BCP 47 language tag passed to `Intl` constructors. */
  readonly languageTag: string;
  /** English display name. */
  readonly name: string;
  /** Endonym shown in language switchers. */
  readonly nativeName: string;
  /** Direction applied to `<html dir>`. */
  readonly direction: TextDirection;
  /** Default calendar used by `Intl.DateTimeFormat` for this locale. */
  readonly calendar: string;
  /** Default numbering system used by `Intl.NumberFormat` for this locale. */
  readonly numberingSystem: string;
  /** Currency used by `formatCurrency` when none is supplied. */
  readonly defaultCurrency: string;
}

/** The locale registry. Keys are the supported route locale codes. */
export const LOCALES: Readonly<Record<LocaleCode, LocaleDefinition>> =
  Object.freeze({
    en: Object.freeze({
      code: 'en',
      languageTag: 'en',
      name: 'English',
      nativeName: 'English',
      direction: 'ltr',
      calendar: 'gregory',
      numberingSystem: 'latn',
      defaultCurrency: 'USD',
    }),
    fa: Object.freeze({
      code: 'fa',
      languageTag: 'fa',
      name: 'Persian',
      nativeName: 'فارسی',
      direction: 'rtl',
      calendar: 'persian',
      numberingSystem: 'arabext',
      defaultCurrency: 'IRR',
    }),
  });

/** Registry entries in `SUPPORTED_LOCALES` order. */
export const LOCALE_LIST: readonly LocaleDefinition[] = Object.freeze(
  SUPPORTED_LOCALES.map((code) => LOCALES[code]),
);

/** Typed error returned when a locale value is not supported. */
export interface InvalidLocaleError {
  readonly code: 'INVALID_LOCALE';
  readonly message: string;
  readonly input: unknown;
  readonly supportedLocales: readonly LocaleCode[];
}

/**
 * Discriminated result for locale validation / parsing. Callers narrow with
 * `result.ok`; unsupported input never throws.
 */
export type LocaleValidationResult =
  | {
      readonly ok: true;
      readonly locale: LocaleCode;
      readonly definition: LocaleDefinition;
    }
  | {
      readonly ok: false;
      readonly error: InvalidLocaleError;
    };

/** Narrowing guard: true only for the exact registry locale codes. */
export function isLocaleCode(value: unknown): value is LocaleCode {
  return (
    typeof value === 'string' &&
    (SUPPORTED_LOCALES as readonly string[]).includes(value)
  );
}

function describeInput(input: unknown): string {
  if (typeof input === 'string') return JSON.stringify(input);
  if (input === null) return 'null';
  if (
    typeof input === 'number' ||
    typeof input === 'boolean' ||
    typeof input === 'bigint'
  ) {
    return String(input);
  }
  if (typeof input === 'symbol') return input.toString();
  if (Array.isArray(input)) return 'an array';
  if (typeof input === 'object') return 'an object';
  return typeof input;
}

function invalidLocale(input: unknown): LocaleValidationResult {
  return {
    ok: false,
    error: {
      code: 'INVALID_LOCALE',
      message:
        `Unsupported locale ${describeInput(input)}. ` +
        `Supported locales: ${SUPPORTED_LOCALES.join(', ')}.`,
      input,
      supportedLocales: SUPPORTED_LOCALES,
    },
  };
}

function validLocale(code: LocaleCode): LocaleValidationResult {
  return { ok: true, locale: code, definition: LOCALES[code] };
}

/**
 * Strict validation against the registry. Accepts exactly `'en'` or `'fa'`
 * and returns a typed `INVALID_LOCALE` result for every other value
 * (including non-strings, wrong casing and BCP 47 tags such as `'fa-IR'`).
 * Use `parseLocale` for lenient input.
 */
export function validateLocale(input: unknown): LocaleValidationResult {
  return isLocaleCode(input) ? validLocale(input) : invalidLocale(input);
}

function primaryLocaleFromCandidate(candidate: string): LocaleCode | null {
  const trimmed = candidate.trim();
  if (trimmed === '') return null;

  // Accept a path, tag or full URL. Only the first meaningful segment or
  // primary subtag is considered; the full tag (`fa-IR`, `fa_IR`) maps to
  // its primary language.
  let value = trimmed;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value)) {
    try {
      value = new URL(value).pathname;
    } catch {
      return null;
    }
  }

  value = value.replace(/[?#].*$/, '');
  const segments = value.split('/').filter((segment) => segment !== '');
  const first = segments.length > 0 ? segments[0] : value;

  const primary = first.split(/[-_]/)[0]?.toLowerCase() ?? '';
  return isLocaleCode(primary) ? primary : null;
}

/**
 * Lenient locale parsing for untrusted input such as route parameters,
 * `Accept-Language` tags, stored profile values or full URLs. Recognizes
 * `'en'`, `'fa'`, case-insensitive and `-`/`_` region variants (`'fa-IR'`,
 * `'en_US'`), and a leading path segment (`'/fa/recipes'`). Returns a typed
 * invalid result instead of throwing for anything unsupported.
 */
export function parseLocale(input: unknown): LocaleValidationResult {
  if (typeof input !== 'string') return invalidLocale(input);
  const code = primaryLocaleFromCandidate(input);
  return code === null ? invalidLocale(input) : validLocale(code);
}

/**
 * Resolves any locale input to a registry code, falling back to
 * `DEFAULT_LOCALE` for unknown values. Never throws.
 */
export function resolveLocaleCode(input: unknown): LocaleCode {
  const parsed = parseLocale(input);
  return parsed.ok ? parsed.locale : DEFAULT_LOCALE;
}

/**
 * Resolves any locale input to its registry definition, falling back to the
 * default locale definition for unknown values. Never throws.
 */
export function resolveLocale(input: unknown): LocaleDefinition {
  return LOCALES[resolveLocaleCode(input)];
}

/**
 * Returns the text direction for a locale. `'fa'` is `'rtl'`; `'en'` and
 * every unknown input fall back to `'ltr'`. Never throws.
 */
export function getDirection(locale: unknown): TextDirection {
  return resolveLocale(locale).direction;
}

/** True when the resolved locale is written right-to-left. */
export function isRtl(locale: unknown): boolean {
  return getDirection(locale) === 'rtl';
}

/** Attributes for the root `<html>` element. */
export interface HtmlAttributes {
  readonly lang: LocaleCode;
  readonly dir: TextDirection;
}

/**
 * Returns `{ lang, dir }` for the document root. Unknown locales resolve to
 * the default English attributes.
 */
export function getHtmlAttributes(locale: unknown): HtmlAttributes {
  const definition = resolveLocale(locale);
  return { lang: definition.code, dir: definition.direction };
}

/**
 * Extracts the locale prefix from a pathname such as `/fa/recipes/pasta`.
 * Only the first path segment is inspected; returns `null` when no supported
 * locale prefix is present (or the input is not a usable string). Never
 * throws.
 */
export function localeFromPathname(pathname: unknown): LocaleCode | null {
  if (typeof pathname !== 'string') return null;
  let raw = pathname.trim();
  if (raw === '') return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) {
    try {
      raw = new URL(raw).pathname;
    } catch {
      return null;
    }
  }
  raw = raw.replace(/[?#].*$/, '');
  const first = raw.split('/').find((segment) => segment !== '');
  if (first === undefined) return null;
  const lower = first.toLowerCase();
  return isLocaleCode(lower) ? lower : null;
}

/**
 * Normalizes a path for URL building: strips any origin, query string, hash,
 * backslashes and control characters, resolves `.`/`..` segments, collapses
 * duplicate slashes and removes a leading locale prefix. The result is
 * always an origin-relative path beginning with `/`; the root is `/`.
 */
export function normalizePath(input: unknown): string {
  let raw = typeof input === 'string' ? input.trim() : '';
  if (raw === '') return '/';

  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) {
    try {
      raw = new URL(raw).pathname;
    } catch {
      raw = '/';
    }
  }

  raw = raw.replace(/[?#].*$/, '');
  raw = raw.replace(/\\/g, '/');
  // eslint-disable-next-line no-control-regex
  raw = raw.replace(/[\u0000-\u001f\u007f]/g, '');

  const segments: string[] = [];
  for (const segment of raw.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }

  if (segments.length > 0 && isLocaleCode(segments[0]?.toLowerCase())) {
    segments.shift();
  }

  return segments.length === 0 ? '/' : `/${segments.join('/')}`;
}

/** Options accepted by `buildLocalizedPath`. */
export interface LocalizedPathOptions {
  /** Append a trailing slash to the locale-prefixed path. Defaults to false. */
  readonly trailingSlash?: boolean;
}

/**
 * Builds a locale-prefixed, origin-relative path for a content path.
 * Any existing supported locale prefix on `path` is replaced, so
 * `buildLocalizedPath('/fa/recipes/pasta', 'en')` yields `/en/recipes/pasta`.
 * Unknown locale input falls back to the default locale; never throws.
 */
export function buildLocalizedPath(
  path: unknown,
  locale: unknown,
  options: LocalizedPathOptions = {},
): string {
  const code = resolveLocaleCode(locale);
  const normalized = normalizePath(path);
  const base = normalized === '/' ? `/${code}` : `/${code}${normalized}`;
  return options.trailingSlash === true ? `${base}/` : base;
}

/** Query values accepted by `buildCanonicalUrl`. */
export type QueryValue = string | number | boolean | null | undefined;

/** Query parameters accepted by `buildCanonicalUrl`. */
export type QueryParams =
  | Readonly<Record<string, QueryValue | readonly QueryValue[]>>
  | URLSearchParams;

/** Options accepted by canonical URL and hreflang builders. */
export interface CanonicalUrlOptions {
  /** Absolute origin (optionally with a base path) for generated URLs. */
  readonly baseUrl?: string;
  /** Query parameters appended in deterministic key order. */
  readonly query?: QueryParams;
  /** Append a trailing slash to the locale-prefixed path. Defaults to false. */
  readonly trailingSlash?: boolean;
}

function normalizeBaseUrl(baseUrl: unknown): string {
  if (typeof baseUrl !== 'string') return DEFAULT_SITE_URL;
  const trimmed = baseUrl.trim();
  if (trimmed === '') return DEFAULT_SITE_URL;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return DEFAULT_SITE_URL;
    }
    const pathname = url.pathname.replace(/\/+$/, '');
    return `${url.origin}${pathname}`;
  } catch {
    return DEFAULT_SITE_URL;
  }
}

function buildQueryString(query: QueryParams | undefined): string {
  if (query === undefined) return '';
  const params = new URLSearchParams();

  const append = (key: string, value: QueryValue): void => {
    if (value === undefined || value === null) return;
    params.append(key, String(value));
  };

  if (query instanceof URLSearchParams) {
    const entries = Array.from(query.entries()).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    for (const [key, value] of entries) params.append(key, value);
  } else {
    const keys = Object.keys(query).sort();
    for (const key of keys) {
      const value = query[key];
      if (Array.isArray(value)) {
        for (const item of value) append(key, item as QueryValue);
      } else {
        append(key, value as QueryValue);
      }
    }
  }

  const serialized = params.toString();
  return serialized === '' ? '' : `?${serialized}`;
}

/**
 * Builds an absolute, locale-prefixed canonical URL.
 *
 * - The path is normalized (query/hash stripped, dots resolved, duplicate
 *   slashes collapsed) and any existing supported locale prefix is replaced
 *   with the requested locale.
 * - `baseUrl` defaults to `DEFAULT_SITE_URL`; non-HTTP(S) or malformed base
 *   values also fall back to it.
 * - Unknown locale input falls back to the default locale; never throws.
 */
export function buildCanonicalUrl(
  path: unknown,
  locale: unknown,
  options: CanonicalUrlOptions = {},
): string {
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const localizedPath = buildLocalizedPath(path, locale, {
    trailingSlash: options.trailingSlash === true,
  });
  return `${baseUrl}${localizedPath}${buildQueryString(options.query)}`;
}

/** One `<link rel="alternate" hreflang="...">` style entry. */
export interface HreflangAlternate {
  readonly hreflang: LocaleCode | typeof HREFLANG_X_DEFAULT;
  readonly href: string;
}

/**
 * Builds hreflang alternates for a content path: one absolute canonical URL
 * per supported locale (`en`, `fa`) plus an `x-default` entry pointing at the
 * default-locale URL. Options (base URL, query, trailing slash) are shared by
 * every entry.
 */
export function buildHreflangAlternates(
  path: unknown,
  options: CanonicalUrlOptions = {},
): readonly HreflangAlternate[] {
  const alternates: HreflangAlternate[] = SUPPORTED_LOCALES.map((code) => ({
    hreflang: code,
    href: buildCanonicalUrl(path, code, options),
  }));
  alternates.push({
    hreflang: HREFLANG_X_DEFAULT,
    href: buildCanonicalUrl(path, DEFAULT_LOCALE, options),
  });
  return Object.freeze(alternates);
}

/* -------------------------------------------------------------------------- */
/* Intl-based formatting                                                      */
/* -------------------------------------------------------------------------- */

/** Values accepted for date/time formatting. */
export type DateInput = Date | number | string;

function toValidDate(value: unknown): Date | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  if (typeof value === 'number' || typeof value === 'string') {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  return null;
}

function tryDateTimeFormat(
  languageTag: string,
  options: Intl.DateTimeFormatOptions,
  date: Date,
): string | null {
  try {
    const merged: Intl.DateTimeFormatOptions = { ...options };
    if (merged.timeZone === undefined) merged.timeZone = 'UTC';
    return new Intl.DateTimeFormat(languageTag, merged).format(date);
  } catch {
    return null;
  }
}

function formatWithDefaults(
  value: unknown,
  locale: unknown,
  options: Intl.DateTimeFormatOptions | undefined,
  defaults: Intl.DateTimeFormatOptions,
): string {
  const date = toValidDate(value);
  if (date === null) return '';

  const definition = resolveLocale(locale);
  const merged: Intl.DateTimeFormatOptions = { ...defaults, ...(options ?? {}) };
  const primary = tryDateTimeFormat(definition.languageTag, merged, date);
  if (primary !== null) return primary;
  // An invalid option payload should not surface as an exception; retry with
  // the safe defaults in the default locale.
  const fallback = tryDateTimeFormat(DEFAULT_LOCALE, { ...defaults }, date);
  return fallback ?? '';
}

const DATE_DEFAULTS: Intl.DateTimeFormatOptions = {
  year: 'numeric',
  month: 'long',
  day: 'numeric',
  timeZone: 'UTC',
};

const DATE_TIME_DEFAULTS: Intl.DateTimeFormatOptions = {
  year: 'numeric',
  month: 'long',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  timeZone: 'UTC',
};

const TIME_DEFAULTS: Intl.DateTimeFormatOptions = {
  hour: 'numeric',
  minute: '2-digit',
  timeZone: 'UTC',
};

/**
 * Formats a date for the locale using `Intl.DateTimeFormat` (defaults:
 * year/month/day, long month, UTC timezone so output is deterministic).
 * Returns `''` for invalid dates; unknown locales fall back to English.
 */
export function formatDate(
  value: DateInput,
  locale: unknown,
  options?: Intl.DateTimeFormatOptions,
): string {
  return formatWithDefaults(value, locale, options, DATE_DEFAULTS);
}

/**
 * Formats a date and time for the locale (defaults include numeric hour and
 * 2-digit minute, UTC timezone). Returns `''` for invalid dates.
 */
export function formatDateTime(
  value: DateInput,
  locale: unknown,
  options?: Intl.DateTimeFormatOptions,
): string {
  return formatWithDefaults(value, locale, options, DATE_TIME_DEFAULTS);
}

/**
 * Formats a clock time for the locale (defaults: numeric hour and 2-digit
 * minute, UTC timezone). Returns `''` for invalid dates.
 */
export function formatTime(
  value: DateInput,
  locale: unknown,
  options?: Intl.DateTimeFormatOptions,
): string {
  return formatWithDefaults(value, locale, options, TIME_DEFAULTS);
}

function tryNumberFormat(
  languageTag: string,
  options: Intl.NumberFormatOptions | undefined,
  value: number,
): string | null {
  try {
    return new Intl.NumberFormat(languageTag, options).format(value);
  } catch {
    return null;
  }
}

function formatNumberWithFallback(
  value: unknown,
  locale: unknown,
  options: Intl.NumberFormatOptions | undefined,
  defaults?: Intl.NumberFormatOptions,
): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '';
  const definition = resolveLocale(locale);
  const merged =
    defaults === undefined ? options : { ...defaults, ...(options ?? {}) };
  const primary = tryNumberFormat(definition.languageTag, merged, value);
  if (primary !== null) return primary;
  const defaultLocaleAttempt = tryNumberFormat(DEFAULT_LOCALE, merged, value);
  if (defaultLocaleAttempt !== null) return defaultLocaleAttempt;
  return tryNumberFormat(DEFAULT_LOCALE, undefined, value) ?? '';
}

/**
 * Formats a finite number for the locale using `Intl.NumberFormat`.
 * Non-numeric or non-finite values return `''`. Unknown locale input falls
 * back to English; invalid option payloads fall back to plain number output.
 */
export function formatNumber(
  value: number,
  locale: unknown,
  options?: Intl.NumberFormatOptions,
): string {
  return formatNumberWithFallback(value, locale, options);
}

/** Formats a ratio (0.25 -> 25%) with `Intl.NumberFormat` percent style. */
export function formatPercent(
  value: number,
  locale: unknown,
  options?: Intl.NumberFormatOptions,
): string {
  return formatNumberWithFallback(value, locale, options, {
    style: 'percent',
    maximumFractionDigits: 1,
  });
}

/**
 * Formats a monetary amount with `Intl.NumberFormat` currency style.
 * When `currency` is omitted or not a three-letter code, the locale's
 * `defaultCurrency` is used. Non-finite amounts return `''`; if Intl rejects
 * a well-formed but unknown currency code the output degrades to plain
 * number formatting instead of throwing.
 */
export function formatCurrency(
  value: number,
  locale: unknown,
  currency?: string,
  options?: Intl.NumberFormatOptions,
): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '';
  const definition = resolveLocale(locale);
  const candidate =
    typeof currency === 'string' && /^[A-Za-z]{3}$/.test(currency.trim())
      ? currency.trim().toUpperCase()
      : definition.defaultCurrency;

  const merged: Intl.NumberFormatOptions = {
    ...(options ?? {}),
    style: 'currency',
    currency: candidate,
    currencyDisplay: options?.currencyDisplay ?? 'symbol',
  };

  const primary = tryNumberFormat(definition.languageTag, merged, value);
  if (primary !== null) return primary;

  const fallback = tryNumberFormat(DEFAULT_LOCALE, merged, value);
  if (fallback !== null) return fallback;

  return formatNumber(value, locale, undefined);
}

const UNIT_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  kg: 'kilogram',
  kgs: 'kilogram',
  g: 'gram',
  mg: 'milligram',
  l: 'liter',
  ml: 'milliliter',
  tbsp: 'tablespoon',
  tsp: 'teaspoon',
  'fl-oz': 'fluid-ounce',
  'fl oz': 'fluid-ounce',
  hr: 'hour',
  hrs: 'hour',
  h: 'hour',
  min: 'minute',
  mins: 'minute',
  sec: 'second',
  s: 'second',
  c: 'celsius',
  '°c': 'celsius',
  '°f': 'fahrenheit',
});

function resolveUnitIdentifier(unit: unknown): string | null {
  if (typeof unit !== 'string') return null;
  const trimmed = unit.trim();
  if (trimmed === '') return null;
  const alias = UNIT_ALIASES[trimmed.toLowerCase()];
  return alias ?? trimmed;
}

/**
 * Formats a measurement with `Intl.NumberFormat` unit style, e.g.
 * `formatUnit(2, 'en', 'kilogram')` -> `'2 kilograms'` and the Persian
 * equivalent `'۲ کیلوگرم'`. Common cooking abbreviations (`kg`, `g`, `ml`,
 * `tbsp`, `tsp`, `min`, `hr`, ...) are mapped to Intl unit identifiers. An
 * unrecognized unit degrades to plain number formatting rather than throwing.
 */
export function formatUnit(
  value: number,
  locale: unknown,
  unit: string,
  options?: Intl.NumberFormatOptions,
): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '';
  const definition = resolveLocale(locale);
  const resolvedUnit = resolveUnitIdentifier(unit);
  if (resolvedUnit === null) return formatNumber(value, locale, undefined);

  const merged: Intl.NumberFormatOptions = {
    ...(options ?? {}),
    style: 'unit',
    unit: resolvedUnit,
    unitDisplay: options?.unitDisplay ?? 'long',
  };

  const primary = tryNumberFormat(definition.languageTag, merged, value);
  if (primary !== null) return primary;

  const fallback = tryNumberFormat(DEFAULT_LOCALE, merged, value);
  if (fallback !== null) return fallback;

  return formatNumber(value, locale, undefined);
}

/**
 * Formats a list of strings with `Intl.ListFormat`, e.g.
 * `['bread', 'cheese']` -> `'bread and cheese'`. Non-array input or an empty
 * list returns `''`; unknown locales fall back to English.
 */
export function formatList(
  items: readonly string[],
  locale: unknown,
  options?: Intl.ListFormatOptions,
): string {
  if (!Array.isArray(items)) return '';
  const cleaned: string[] = [];
  for (const item of items) {
    if (typeof item === 'string' && item !== '') cleaned.push(item);
  }
  if (cleaned.length === 0) return '';

  const definition = resolveLocale(locale);
  const merged: Intl.ListFormatOptions = {
    type: 'conjunction',
    style: 'long',
    ...(options ?? {}),
  };

  try {
    return new Intl.ListFormat(definition.languageTag, merged).format(cleaned);
  } catch {
    try {
      return new Intl.ListFormat(DEFAULT_LOCALE, merged).format(cleaned);
    } catch {
      return cleaned.join(', ');
    }
  }
}

const RELATIVE_TIME_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  sec: 'second',
  s: 'second',
  min: 'minute',
  hr: 'hour',
  h: 'hour',
  day: 'day',
  week: 'week',
  month: 'month',
  year: 'year',
});

/**
 * Formats a relative time (e.g. `-2, 'day'` -> `'2 days ago'`) with
 * `Intl.RelativeTimeFormat`. Invalid numeric input returns `''`; unknown
 * locales fall back to English; never throws.
 */
export function formatRelativeTime(
  value: number,
  unit: string,
  locale: unknown,
  options?: Intl.RelativeTimeFormatOptions,
): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '';
  const definition = resolveLocale(locale);
  const resolvedUnit =
    typeof unit === 'string'
      ? (RELATIVE_TIME_ALIASES[unit.trim().toLowerCase()] ?? unit.trim())
      : '';
  if (resolvedUnit === '') return '';

  const merged: Intl.RelativeTimeFormatOptions = {
    numeric: 'auto',
    ...(options ?? {}),
  };

  try {
    return new Intl.RelativeTimeFormat(definition.languageTag, merged).format(
      value,
      resolvedUnit as Intl.RelativeTimeFormatUnit,
    );
  } catch {
    try {
      return new Intl.RelativeTimeFormat(DEFAULT_LOCALE, merged).format(
        value,
        resolvedUnit as Intl.RelativeTimeFormatUnit,
      );
    } catch {
      return '';
    }
  }
}
