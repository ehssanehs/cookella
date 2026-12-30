/**
 * Pure locale negotiation for the root path (`/`).
 *
 * The root route must pick a locale without touching the database or any
 * repository: the only inputs are an optional stored locale preference
 * (cookie) and the request's `Accept-Language` header. Everything here is
 * deterministic, side-effect free and dependency-free apart from the pure
 * locale registry, so it can run in middleware, a server component or tests.
 *
 * Precedence:
 *   1. a supported locale stored in a preference cookie;
 *   2. the highest-weighted supported language from `Accept-Language`;
 *   3. the default locale (`en`).
 *
 * Unsupported, malformed or missing values are ignored at every step and
 * never throw.
 */
import {
  DEFAULT_LOCALE,
  SUPPORTED_LOCALES,
  isLocaleCode,
  parseLocale,
  resolveLocaleCode,
} from './locale.ts';
import type { LocaleCode } from './locale.ts';

/** Primary cookie that stores the visitor's locale preference. */
export const LOCALE_COOKIE_NAME = 'cookella_locale' as const;

/**
 * Cookie names checked for a stored preference, in priority order. The
 * primary name comes first; the shorter aliases keep negotiation compatible
 * with preferences written by older clients.
 */
export const LOCALE_COOKIE_NAMES = [
  LOCALE_COOKIE_NAME,
  'locale',
  'lang',
] as const;

/** HTTP status used when redirecting `/` to a localized root. */
export const ROOT_REDIRECT_STATUS = 307 as const;

/** A single parsed `Accept-Language` range before unsupported tags are dropped. */
export interface AcceptanceRange {
  /** Normalized language tag as written by the client, without parameters. */
  readonly tag: string;
  /** Quality weight in [0, 1] derived from the `q` parameter (default 1). */
  readonly quality: number;
}

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parseQuality(raw: string | undefined): number {
  if (raw === undefined) return 1;
  const trimmed = raw.trim();
  if (trimmed === '') return 0;
  // Strict decimal form only: RFC 7231 qvalue / common client variants.
  if (!/^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(trimmed)) return 0;
  const value = Number(trimmed);
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : 0;
}

/**
 * Parses an `Accept-Language` header into weighted ranges ordered by
 * descending quality. Ties preserve header order. Malformed entries and
 * wildcards are kept out of the supported-locale selection; ranges with
 * `q=0` or an invalid weight are dropped.
 */
export function parseAcceptLanguageRanges(header: unknown): AcceptanceRange[] {
  if (typeof header !== 'string') return [];

  const parsed: Array<AcceptanceRange & { readonly index: number }> = [];
  const parts = header.split(',');

  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (part === undefined) continue;

    const segments = part.split(';');
    const rawTag = segments[0]?.trim() ?? '';
    if (rawTag === '' || rawTag === '*') continue;
    // A language range must be a BCP 47-style token; reject garbage that
    // merely happens to start with a supported language.
    if (!/^[A-Za-z]{1,8}(?:[-_][A-Za-z0-9]{1,8})*$/.test(rawTag)) continue;

    let quality: number | undefined;
    for (let segmentIndex = 1; segmentIndex < segments.length; segmentIndex += 1) {
      const parameter = segments[segmentIndex]?.trim() ?? '';
      if (parameter === '') continue;
      const equals = parameter.indexOf('=');
      if (equals === -1) continue;
      const key = parameter.slice(0, equals).trim().toLowerCase();
      if (key !== 'q') continue;
      quality = parseQuality(parameter.slice(equals + 1));
    }

    const effectiveQuality = quality ?? 1;
    if (effectiveQuality <= 0) continue;
    parsed.push({ tag: rawTag, quality: effectiveQuality, index });
  }

  parsed.sort((a, b) =>
    b.quality === a.quality ? a.index - b.index : b.quality - a.quality,
  );

  return parsed.map(({ tag, quality }) => ({ tag, quality }));
}

/**
 * Returns the supported locales advertised by an `Accept-Language` header,
 * most-preferred first. Unsupported languages, wildcards, malformed tags and
 * `q=0` entries are ignored. Region subtags map to their primary language
 * (`fa-IR` -> `fa`, `en-US` -> `en`); duplicate languages keep the first
 * (highest-weighted) occurrence.
 */
export function parseAcceptLanguage(header: unknown): LocaleCode[] {
  const selected: LocaleCode[] = [];
  for (const range of parseAcceptLanguageRanges(header)) {
    const result = parseLocale(range.tag);
    if (!result.ok) continue;
    if (!selected.includes(result.locale)) selected.push(result.locale);
  }
  return selected;
}

/**
 * Extracts a supported stored locale from either a single cookie value
 * (`'fa'`, `'fa-IR'`, `'%D9%81...'`-free plain codes, possibly quoted) or a
 * raw `Cookie` header (`'theme=dark; cookella_locale=fa; locale=en'`).
 * Preference cookie names are checked in `LOCALE_COOKIE_NAMES` order and the
 * first supported value wins. Returns `null` when nothing usable is present.
 */
export function extractCookieLocale(value: unknown): LocaleCode | null {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (raw === '') return null;

  if (!raw.includes('=')) {
    const parsed = parseLocale(stripQuotes(safeDecode(raw)));
    return parsed.ok ? parsed.locale : null;
  }

  const byName = new Map<string, string>();
  for (const part of raw.split(';')) {
    const equals = part.indexOf('=');
    if (equals <= 0) continue;
    const name = part.slice(0, equals).trim().toLowerCase();
    const cookieValue = stripQuotes(safeDecode(part.slice(equals + 1)));
    if (name !== '' && !byName.has(name)) byName.set(name, cookieValue);
  }

  for (const name of LOCALE_COOKIE_NAMES) {
    const candidate = byName.get(name);
    if (candidate === undefined) continue;
    const parsed = parseLocale(candidate);
    if (parsed.ok) return parsed.locale;
  }

  return null;
}

/** Inputs accepted by `decideLocale`. */
export interface LocaleNegotiationInput {
  /** Stored preference from a single cookie value or a raw Cookie header. */
  readonly cookieLocale?: unknown;
  /** Alternative way to pass the raw `Cookie` header. */
  readonly cookieHeader?: unknown;
  /** Raw `Accept-Language` request header. */
  readonly acceptLanguage?: unknown;
  /** Override for the fallback locale; unsupported values use `en`. */
  readonly defaultLocale?: unknown;
}

function resolveDefaultLocale(input: unknown): LocaleCode {
  return isLocaleCode(input) ? input : resolveLocaleCode(input);
}

/**
 * Pure locale decision for `/`.
 *
 * Accepts either an options object or the positional form
 * `decideLocale(cookieLocale, acceptLanguage)`. A stored supported cookie
 * preference always wins (`'fa'` -> `'fa'`, `'en'` -> `'en'`). When no
 * supported cookie is present, the best supported `Accept-Language` match is
 * used. Unknown, malformed or missing inputs fall back to the default locale
 * (`en`). Never throws and never performs I/O.
 */
export function decideLocale(
  input?: LocaleNegotiationInput | unknown,
  acceptLanguage?: unknown,
): LocaleCode {
  let cookieSources: unknown[] = [];
  let acceptLanguageHeader: unknown;
  let defaultLocale: LocaleCode = DEFAULT_LOCALE;

  if (
    typeof input === 'object' &&
    input !== null &&
    !Array.isArray(input)
  ) {
    const options = input as LocaleNegotiationInput;
    cookieSources = [options.cookieLocale, options.cookieHeader];
    acceptLanguageHeader = options.acceptLanguage ?? acceptLanguage;
    defaultLocale = resolveDefaultLocale(options.defaultLocale);
  } else {
    cookieSources = [input];
    acceptLanguageHeader = acceptLanguage;
  }

  for (const source of cookieSources) {
    const stored = extractCookieLocale(source);
    if (stored !== null) return stored;
  }

  const accepted = parseAcceptLanguage(acceptLanguageHeader);
  const preferred = accepted[0];
  if (preferred !== undefined) return preferred;

  return defaultLocale;
}

/**
 * Builds the localized root path for a redirect target. The result is always
 * `/<supported-locale>`; unknown input resolves to the default locale so the
 * target can never leave the supported locale namespace.
 */
export function buildLocaleRedirectTarget(locale: unknown): string {
  return `/${resolveLocaleCode(locale)}`;
}

/**
 * Convenience wrapper returning the full redirect decision: negotiated
 * locale, locale-prefixed root target and HTTP status. The target always
 * starts with `/` followed by one of `SUPPORTED_LOCALES`.
 */
export function negotiateRootRedirect(
  input?: LocaleNegotiationInput | unknown,
  acceptLanguage?: unknown,
): {
  readonly locale: LocaleCode;
  readonly target: string;
  readonly status: typeof ROOT_REDIRECT_STATUS;
} {
  const locale = decideLocale(input, acceptLanguage);
  const target = buildLocaleRedirectTarget(locale);
  const prefix = target.split('/')[1];
  // Defensive invariant: never return a target outside the registry.
  if (!isLocaleCode(prefix)) {
    const safe = DEFAULT_LOCALE;
    return {
      locale: safe,
      target: `/${safe}`,
      status: ROOT_REDIRECT_STATUS,
    };
  }
  return { locale, target, status: ROOT_REDIRECT_STATUS };
}

/** Re-exported for consumers that only import this module. */
export { SUPPORTED_LOCALES, DEFAULT_LOCALE };
export type { LocaleCode };
