/**
 * Deterministic `/sitemap.xml` construction (PRD section 27).
 *
 * `buildSitemapEntries` enumerates every locale-prefixed public URL for the
 * static discovery routes (`/`, `/recipes`, `/categories`, `/countries`,
 * `/regions`) plus any supplied dynamic content (recipes, categories,
 * countries, regions, tags, public collections and extra paths). Each URL is
 * emitted once per supported locale with `en`, `fa` and `x-default` hreflang
 * alternates, a normalized `lastmod` (`YYYY-MM-DD`) and a default
 * `changefreq` / `priority`.
 *
 * Ordering is fully deterministic and independent of input order: static
 * routes follow `PUBLIC_STATIC_ROUTES`, dynamic groups follow
 * `DYNAMIC_ROUTE_GROUPS`, items inside a group are sorted by slug/path and
 * locales follow `SUPPORTED_LOCALES`. Duplicate URLs are removed.
 *
 * `renderSitemapXml` serializes entries to sitemaps.org XML with the xhtml
 * namespace for alternates. No database, clock, randomness or network access
 * is used; callers pass `lastmod` values explicitly (for example from the
 * seeded content) so repeated builds are byte-identical.
 */
import {
  SUPPORTED_LOCALES,
  buildCanonicalUrl,
  buildLocalizedPath,
  type LocaleCode,
} from '../../i18n/locale.ts';
import {
  buildHreflangAlternates,
  normalizeSiteBaseUrl,
  type SeoAlternatePaths,
  type SeoHreflangEntry,
} from './metadata.ts';

/* -------------------------------------------------------------------------- */
/* Constants                                                                  */
/* -------------------------------------------------------------------------- */

export const SITEMAP_FILE_NAME = 'sitemap.xml';
export const SITEMAP_NAMESPACE = 'http://www.sitemaps.org/schemas/sitemap/0.9';
export const SITEMAP_XHTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';

export const SITEMAP_CHANGEFREQS = [
  'always',
  'hourly',
  'daily',
  'weekly',
  'monthly',
  'yearly',
  'never',
] as const;

export type SitemapChangeFreq = (typeof SITEMAP_CHANGEFREQS)[number];

export interface PublicStaticRoute {
  readonly path: string;
  readonly changefreq: SitemapChangeFreq;
  readonly priority: number;
}

/** Public static routes that exist for every locale, in sitemap order. */
export const PUBLIC_STATIC_ROUTES: readonly PublicStaticRoute[] = Object.freeze([
  Object.freeze({ path: '/', changefreq: 'daily', priority: 1 }),
  Object.freeze({ path: '/recipes', changefreq: 'daily', priority: 0.9 }),
  Object.freeze({ path: '/categories', changefreq: 'weekly', priority: 0.8 }),
  Object.freeze({ path: '/countries', changefreq: 'weekly', priority: 0.8 }),
  Object.freeze({ path: '/regions', changefreq: 'weekly', priority: 0.7 }),
]);

export type DynamicRouteGroupKind =
  | 'recipes'
  | 'categories'
  | 'countries'
  | 'regions'
  | 'tags'
  | 'collections';

export interface DynamicRouteGroup {
  readonly kind: DynamicRouteGroupKind;
  readonly prefix: string;
  readonly changefreq: SitemapChangeFreq;
  readonly priority: number;
}

/** Dynamic public route groups in sitemap order. */
export const DYNAMIC_ROUTE_GROUPS: readonly DynamicRouteGroup[] = Object.freeze([
  Object.freeze({ kind: 'recipes', prefix: '/recipes/', changefreq: 'weekly', priority: 0.8 }),
  Object.freeze({ kind: 'categories', prefix: '/categories/', changefreq: 'weekly', priority: 0.7 }),
  Object.freeze({ kind: 'countries', prefix: '/countries/', changefreq: 'weekly', priority: 0.7 }),
  Object.freeze({ kind: 'regions', prefix: '/regions/', changefreq: 'weekly', priority: 0.6 }),
  Object.freeze({ kind: 'tags', prefix: '/tags/', changefreq: 'monthly', priority: 0.4 }),
  Object.freeze({ kind: 'collections', prefix: '/collections/', changefreq: 'weekly', priority: 0.5 }),
]);

/* -------------------------------------------------------------------------- */
/* Input / output types                                                       */
/* -------------------------------------------------------------------------- */

export interface SitemapSlugInput {
  readonly slug: string;
  readonly lastmod?: string | null;
  /** Optional localized slug overrides per locale. */
  readonly alternates?: SeoAlternatePaths;
  readonly changefreq?: SitemapChangeFreq | null;
  readonly priority?: number | null;
}

export type SitemapRecipeInput = SitemapSlugInput;
export type SitemapCountryInput = SitemapSlugInput;
export type SitemapCategoryInput = SitemapSlugInput;
export type SitemapCollectionInput = SitemapSlugInput;

export interface SitemapRegionInput extends SitemapSlugInput {
  /** Informational: region slugs are scoped to a country in the catalogue. */
  readonly countrySlug?: string | null;
}

export interface SitemapTagInput extends SitemapSlugInput {}

export interface SitemapExtraInput {
  /** Locale-neutral content path, e.g. `/about`. */
  readonly path: string;
  readonly lastmod?: string | null;
  readonly alternates?: SeoAlternatePaths;
  readonly changefreq?: SitemapChangeFreq | null;
  readonly priority?: number | null;
}

export interface SitemapContent {
  readonly recipes?: readonly SitemapRecipeInput[];
  readonly categories?: readonly SitemapCategoryInput[];
  readonly countries?: readonly SitemapCountryInput[];
  readonly regions?: readonly SitemapRegionInput[];
  readonly tags?: readonly SitemapTagInput[];
  readonly collections?: readonly SitemapCollectionInput[];
  readonly extra?: readonly SitemapExtraInput[];
}

export interface SitemapOptions {
  readonly baseUrl?: string;
}

export interface SitemapEntry {
  /** Locale-prefixed, origin-relative path, e.g. `/en/recipes/soup`. */
  readonly path: string;
  readonly locale: LocaleCode;
  /** Absolute URL listed in `<loc>`. */
  readonly loc: string;
  readonly alternates: readonly SeoHreflangEntry[];
  /** `YYYY-MM-DD`, or `null` when unknown. */
  readonly lastmod: string | null;
  readonly changefreq: SitemapChangeFreq | null;
  readonly priority: number | null;
}

/* -------------------------------------------------------------------------- */
/* Normalization                                                              */
/* -------------------------------------------------------------------------- */

function isValidChangeFreq(value: unknown): value is SitemapChangeFreq {
  return (
    typeof value === 'string' &&
    (SITEMAP_CHANGEFREQS as readonly string[]).includes(value)
  );
}

/**
 * Normalizes a `lastmod` value to `YYYY-MM-DD` (UTC). Accepts ISO dates and
 * timestamps; unparseable values become `null`.
 */
export function normalizeSitemapLastmod(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const date = new Date(value.trim());
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString().slice(0, 10);
}

/**
 * Clamps a sitemap priority to the sitemap.org range 0.0–1.0 and rounds it to
 * two decimals. Non-numeric input yields `fallback`.
 */
export function normalizeSitemapPriority(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const clamped = Math.min(1, Math.max(0, value));
  return Math.round(clamped * 100) / 100;
}

function normalizeSlug(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (trimmed.includes('/') || trimmed.includes('..') || /[\s?#\\]/.test(trimmed)) {
    return null;
  }
  return encodeURIComponent(trimmed);
}

function normalizeExtraPath(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return null;
  if (trimmed.includes('..') || /[\s?#\\]/.test(trimmed)) return null;
  return trimmed;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/* -------------------------------------------------------------------------- */
/* Entry construction                                                         */
/* -------------------------------------------------------------------------- */

interface RouteSpec {
  readonly path: string;
  readonly alternatePaths?: SeoAlternatePaths;
  readonly lastmod: string | null;
  readonly changefreq: SitemapChangeFreq;
  readonly priority: number;
}

interface BuildContext {
  readonly baseUrl: string;
  readonly entries: SitemapEntry[];
  readonly seen: Set<string>;
}

function appendRoute(
  ctx: BuildContext,
  spec: RouteSpec,
): void {
  const alternatePaths: SeoAlternatePaths = spec.alternatePaths ?? { en: spec.path, fa: spec.path };
  const enPath = alternatePaths.en ?? spec.path;
  const faPath = alternatePaths.fa ?? spec.path;
  const alternates = buildHreflangAlternates(
    { en: enPath, fa: faPath },
    { baseUrl: ctx.baseUrl },
  );
  for (const locale of SUPPORTED_LOCALES) {
    const localizedPath = buildLocalizedPath(locale === 'en' ? enPath : faPath, locale);
    const loc = buildCanonicalUrl(locale === 'en' ? enPath : faPath, locale, {
      baseUrl: ctx.baseUrl,
    });
    if (ctx.seen.has(loc)) continue;
    ctx.seen.add(loc);
    ctx.entries.push(
      Object.freeze({
        path: localizedPath,
        locale,
        loc,
        alternates,
        lastmod: spec.lastmod,
        changefreq: spec.changefreq,
        priority: spec.priority,
      }),
    );
  }
}

function resolveAlternateSlug(
  item: SitemapSlugInput,
  locale: LocaleCode,
  fallback: string,
): string {
  const override = locale === 'en' ? item.alternates?.en : item.alternates?.fa;
  if (typeof override === 'string') {
    const normalized = normalizeSlug(override);
    if (normalized !== null) return normalized;
  }
  return fallback;
}

function slugsForGroup(
  kind: DynamicRouteGroupKind,
  content: SitemapContent,
): readonly SitemapSlugInput[] {
  switch (kind) {
    case 'recipes':
      return content.recipes ?? [];
    case 'categories':
      return content.categories ?? [];
    case 'countries':
      return content.countries ?? [];
    case 'regions':
      return content.regions ?? [];
    case 'tags':
      return content.tags ?? [];
    case 'collections':
      return content.collections ?? [];
    default:
      return [];
  }
}

/**
 * Builds the ordered sitemap entries for all locales.
 *
 * Static public routes come first, then dynamic groups in
 * `DYNAMIC_ROUTE_GROUPS` order. Within a group, invalid or duplicate slugs
 * are skipped and items are sorted by normalized slug so the output does not
 * depend on the caller's array order.
 */
export function buildSitemapEntries(
  content: SitemapContent = {},
  options: SitemapOptions = {},
): readonly SitemapEntry[] {
  const baseUrl = normalizeSiteBaseUrl(options.baseUrl);
  const ctx: BuildContext = { baseUrl, entries: [], seen: new Set<string>() };

  for (const route of PUBLIC_STATIC_ROUTES) {
    appendRoute(ctx, {
      path: route.path,
      lastmod: null,
      changefreq: route.changefreq,
      priority: route.priority,
    });
  }

  for (const group of DYNAMIC_ROUTE_GROUPS) {
    const items = slugsForGroup(group.kind, content);
    if (!Array.isArray(items) || items.length === 0) continue;

    const candidates: {
      readonly sortKey: string;
      readonly en: string;
      readonly fa: string;
      readonly lastmod: string | null;
      readonly item: SitemapSlugInput;
    }[] = [];
    for (const item of items) {
      if (item === null || item === undefined || typeof item !== 'object') continue;
      const slug = normalizeSlug(item.slug);
      if (slug === null) continue;
      candidates.push({
        sortKey: slug,
        en: resolveAlternateSlug(item, 'en', slug),
        fa: resolveAlternateSlug(item, 'fa', slug),
        lastmod: normalizeSitemapLastmod(item.lastmod),
        item,
      });
    }
    // Order by slug, then prefer the duplicate with a lastmod (latest first),
    // then by localized slug, so duplicate inputs never depend on array order.
    candidates.sort((a, b) => {
      const bySlug = compareStrings(a.sortKey, b.sortKey);
      if (bySlug !== 0) return bySlug;
      if (a.lastmod !== b.lastmod) {
        if (a.lastmod === null) return 1;
        if (b.lastmod === null) return -1;
        return compareStrings(b.lastmod, a.lastmod);
      }
      const byEn = compareStrings(a.en, b.en);
      if (byEn !== 0) return byEn;
      return compareStrings(a.fa, b.fa);
    });
    const seenSlug = new Set<string>();
    const prepared = candidates.filter((candidate) => {
      if (seenSlug.has(candidate.sortKey)) return false;
      seenSlug.add(candidate.sortKey);
      return true;
    });

    for (const entry of prepared) {
      const groupDefaults = {
        path: `${group.prefix}${entry.en}`,
        alternatePaths: {
          en: `${group.prefix}${entry.en}`,
          fa: `${group.prefix}${entry.fa}`,
        },
        lastmod: entry.lastmod,
        changefreq: isValidChangeFreq(entry.item.changefreq)
          ? entry.item.changefreq
          : group.changefreq,
        priority: normalizeSitemapPriority(entry.item.priority, group.priority),
      };
      appendRoute(ctx, groupDefaults);
    }
  }

  const extras: {
    readonly sortKey: string;
    readonly spec: RouteSpec;
  }[] = [];
  for (const item of content.extra ?? []) {
    if (item === null || item === undefined || typeof item !== 'object') continue;
    const path = normalizeExtraPath(item.path);
    if (path === null) continue;
    const en = item.alternates?.en !== undefined ? normalizeExtraPath(item.alternates.en) : path;
    const fa = item.alternates?.fa !== undefined ? normalizeExtraPath(item.alternates.fa) : path;
    extras.push({
      sortKey: path,
      spec: {
        path,
        alternatePaths: { en: en ?? path, fa: fa ?? path },
        lastmod: normalizeSitemapLastmod(item.lastmod),
        changefreq: isValidChangeFreq(item.changefreq) ? item.changefreq : 'monthly',
        priority: normalizeSitemapPriority(item.priority, 0.5),
      },
    });
  }
  extras.sort((a, b) => compareStrings(a.sortKey, b.sortKey));
  for (const extra of extras) appendRoute(ctx, extra.spec);

  return Object.freeze(ctx.entries);
}

/* -------------------------------------------------------------------------- */
/* XML serialization                                                          */
/* -------------------------------------------------------------------------- */

/** Escapes text for use in XML element content and attribute values. */
export function escapeXml(value: unknown): string {
  return String(value).replace(/[&<>"']/g, (char) => {
    switch (char) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      case "'":
        return '&apos;';
      default:
        return char;
    }
  });
}

function isHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Serializes sitemap entries to sitemaps.org XML. Entries with a non-HTTP(S)
 * `loc` are skipped. Output is deterministic: two spaces of indentation, one
 * `<url>` block per entry, alternates before `lastmod`, and a trailing
 * newline.
 */
export function renderSitemapXml(entries: readonly SitemapEntry[]): string {
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<urlset xmlns="${SITEMAP_NAMESPACE}" xmlns:xhtml="${SITEMAP_XHTML_NAMESPACE}">`,
  ];
  for (const entry of entries) {
    if (entry === null || entry === undefined || typeof entry !== 'object') continue;
    if (!isHttpUrl(entry.loc)) continue;
    lines.push('  <url>');
    lines.push(`    <loc>${escapeXml(entry.loc)}</loc>`);
    for (const alternate of entry.alternates ?? []) {
      if (!isHttpUrl(alternate.href)) continue;
      lines.push(
        `    <xhtml:link rel="alternate" hreflang="${escapeXml(alternate.hreflang)}" href="${escapeXml(alternate.href)}"/>`,
      );
    }
    if (typeof entry.lastmod === 'string' && entry.lastmod !== '') {
      lines.push(`    <lastmod>${escapeXml(entry.lastmod)}</lastmod>`);
    }
    if (typeof entry.changefreq === 'string' && (entry.changefreq as string) !== '') {
      lines.push(`    <changefreq>${escapeXml(entry.changefreq)}</changefreq>`);
    }
    if (typeof entry.priority === 'number' && Number.isFinite(entry.priority)) {
      lines.push(`    <priority>${escapeXml(entry.priority)}</priority>`);
    }
    lines.push('  </url>');
  }
  lines.push('</urlset>');
  return `${lines.join('\n')}\n`;
}

/** Convenience: builds entries and renders the complete sitemap XML. */
export function buildSitemapXml(
  content: SitemapContent = {},
  options: SitemapOptions = {},
): string {
  return renderSitemapXml(buildSitemapEntries(content, options));
}

/** Absolute URL of the sitemap for a site base URL. */
export function buildSitemapUrl(baseUrl?: string, sitemapPath: string = `/${SITEMAP_FILE_NAME}`): string {
  const base = normalizeSiteBaseUrl(baseUrl);
  const path = sitemapPath.startsWith('/') ? sitemapPath : `/${sitemapPath}`;
  return `${base}${path}`;
}
