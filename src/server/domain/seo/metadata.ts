/**
 * Per-locale SEO page metadata builder (PRD section 27).
 *
 * Pure, framework-agnostic domain module. It turns a page description
 * (content path, locale, title, description, image, optional pagination)
 * into everything a page needs for `<head>` and social sharing:
 *
 *   - cleaned, bounded title / description / keywords,
 *   - a self-referencing canonical URL for the requested locale,
 *   - `en`, `fa` and `x-default` hreflang alternates,
 *   - robots directives (`noindex` / `nofollow`),
 *   - Open Graph and Twitter Card metadata,
 *   - pagination canonical plus `prev` / `next` relations, where page 1
 *     canonicals never carry a `page` parameter and page N > 1 self-canonicals
 *     to `?page=N`,
 *   - a flat list of head tags (`renderHeadTags`).
 *
 * All URL building goes through the locale-aware helpers in
 * `src/server/i18n/locale.ts`, so locale prefixes are always replaced rather
 * than stacked and unknown locales fall back to English. Nothing here touches
 * the database, the clock, the network or randomness.
 */
import {
  DEFAULT_LOCALE,
  DEFAULT_SITE_URL,
  HREFLANG_X_DEFAULT,
  SUPPORTED_LOCALES,
  buildCanonicalUrl,
  getDirection,
  resolveLocaleCode,
  type LocaleCode,
  type QueryParams,
  type TextDirection,
} from '../../i18n/locale.ts';

/* -------------------------------------------------------------------------- */
/* Constants                                                                  */
/* -------------------------------------------------------------------------- */

/** Site name used when the caller does not supply one. */
export const SEO_SITE_NAME = 'Cookella';

/** Maximum length applied to meta descriptions unless disabled. */
export const SEO_DESCRIPTION_MAX_LENGTH = 160;

/** Open Graph `og:locale` values per supported locale. */
export const OPEN_GRAPH_LOCALES: Readonly<Record<LocaleCode, string>> = Object.freeze({
  en: 'en_US',
  fa: 'fa_IR',
});

/** Logical page types accepted by the metadata builder. */
export const SEO_PAGE_TYPES = ['website', 'article', 'recipe', 'profile'] as const;

export type SeoPageType = (typeof SEO_PAGE_TYPES)[number];

/* -------------------------------------------------------------------------- */
/* Types                                                                      */
/* -------------------------------------------------------------------------- */

/** One `<link rel="alternate" hreflang="...">` entry. */
export interface SeoHreflangEntry {
  readonly hreflang: LocaleCode | typeof HREFLANG_X_DEFAULT;
  readonly href: string;
}

/** Per-locale content path overrides, e.g. localized slugs. */
export interface SeoAlternatePaths {
  readonly en?: string;
  readonly fa?: string;
}

/** Query value accepted by the metadata builder. */
export type SeoQueryValue = string | number | boolean | null | undefined;

/** Extra query parameters kept on canonical and hreflang URLs. */
export type SeoQuery = Readonly<
  Record<string, SeoQueryValue | readonly SeoQueryValue[]>
>;

export interface SeoImageInput {
  readonly url?: string | null;
  readonly src?: string | null;
  readonly alt?: string | null;
  readonly width?: number | null;
  readonly height?: number | null;
  readonly type?: string | null;
}

/** Normalized, absolute social image. */
export interface SeoImage {
  readonly url: string;
  readonly alt: string | null;
  readonly width: number | null;
  readonly height: number | null;
  readonly type: string | null;
}

export interface SeoPaginationInput {
  readonly page?: number | null;
  readonly pageSize?: number | null;
  readonly totalItems?: number | null;
  readonly totalPages?: number | null;
}

export interface PagePaginationMetadata {
  readonly page: number;
  readonly pageSize: number | null;
  readonly totalItems: number | null;
  readonly totalPages: number | null;
  readonly isFirstPage: boolean;
  readonly isLastPage: boolean;
  readonly canonicalUrl: string;
  readonly prevUrl: string | null;
  readonly nextUrl: string | null;
}

export interface OpenGraphMetadata {
  readonly type: 'website' | 'article' | 'profile';
  readonly title: string;
  readonly description: string;
  readonly url: string;
  readonly siteName: string;
  readonly locale: string;
  readonly localeAlternates: readonly string[];
  readonly image: SeoImage | null;
  readonly images: readonly SeoImage[];
  readonly publishedTime: string | null;
  readonly modifiedTime: string | null;
  readonly authors: readonly string[];
}

export interface TwitterMetadata {
  readonly card: 'summary' | 'summary_large_image';
  readonly title: string;
  readonly description: string;
  readonly image: SeoImage | null;
  readonly imageAlt: string | null;
}

export interface SeoRobotsDirectives {
  readonly index: boolean;
  readonly follow: boolean;
  /** Serialized `<meta name="robots">` content. */
  readonly content: string;
}

export interface PageMetadata {
  readonly locale: LocaleCode;
  readonly lang: LocaleCode;
  readonly direction: TextDirection;
  readonly type: SeoPageType;
  readonly ogType: 'website' | 'article' | 'profile';
  readonly siteName: string;
  readonly title: string;
  readonly description: string;
  readonly keywords: readonly string[];
  readonly robots: SeoRobotsDirectives;
  readonly noindex: boolean;
  readonly nofollow: boolean;
  /** Self-referencing canonical URL (alias of `canonicalUrl`). */
  readonly canonical: string;
  readonly canonicalUrl: string;
  readonly hreflang: readonly SeoHreflangEntry[];
  readonly alternates: {
    readonly canonical: string;
    readonly languages: Readonly<Record<string, string>>;
  };
  readonly prev: string | null;
  readonly next: string | null;
  readonly prevUrl: string | null;
  readonly nextUrl: string | null;
  readonly pagination: PagePaginationMetadata | null;
  readonly openGraph: OpenGraphMetadata;
  readonly twitter: TwitterMetadata;
}

export interface BuildPageMetadataInput {
  /** Content path, with or without a locale prefix (e.g. `/recipes/soup`). */
  readonly path: string;
  /** `en` or `fa`; unknown values fall back to the default locale. */
  readonly locale: LocaleCode | string;
  readonly title: string;
  readonly description: string;
  readonly siteName?: string;
  readonly baseUrl?: string;
  readonly image?: string | SeoImageInput | readonly (string | SeoImageInput)[] | null;
  readonly type?: SeoPageType;
  readonly noindex?: boolean;
  readonly nofollow?: boolean;
  readonly keywords?: readonly string[];
  /** Extra query parameters kept on canonical and hreflang URLs. */
  readonly query?: SeoQuery;
  readonly pagination?: SeoPaginationInput | null;
  readonly alternatePaths?: SeoAlternatePaths;
  readonly publishedTime?: string | null;
  readonly modifiedTime?: string | null;
  readonly authors?: readonly string[];
  /** Set to `0` to keep descriptions at full length. */
  readonly maxDescriptionLength?: number;
  readonly twitterCard?: 'summary' | 'summary_large_image';
}

export interface SeoHeadTag {
  readonly tag: 'title' | 'meta' | 'link';
  readonly attrs: Readonly<Record<string, string>>;
  readonly text?: string;
}

/* -------------------------------------------------------------------------- */
/* Text helpers                                                               */
/* -------------------------------------------------------------------------- */

/**
 * Normalizes untrusted SEO text: strips control characters, collapses runs of
 * whitespace (including newlines) to single spaces and trims. Non-strings
 * become `''`.
 */
export function cleanSeoText(value: unknown): string {
  if (typeof value !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Truncates text to at most `maxLength` code points, appending an ellipsis.
 * Prefers breaking at a word boundary when one exists in the second half of
 * the budget. `maxLength <= 0` disables truncation.
 */
export function truncateSeoText(value: unknown, maxLength: number): string {
  const text = cleanSeoText(value);
  if (typeof maxLength !== 'number' || !Number.isFinite(maxLength) || maxLength <= 0) {
    return text;
  }
  const limit = Math.floor(maxLength);
  const chars = Array.from(text);
  if (chars.length <= limit) return text;
  if (limit === 1) return '…';

  const slice = chars.slice(0, limit - 1);
  const sliceText = slice.join('');
  const lastSpace = sliceText.lastIndexOf(' ');
  const kept =
    lastSpace >= Math.floor(limit / 2) ? sliceText.slice(0, lastSpace) : sliceText;
  const trimmed = kept.replace(/[\s,;:.\-–—]+$/u, '');
  return `${trimmed === '' ? sliceText : trimmed}…`;
}

/* -------------------------------------------------------------------------- */
/* URL / value helpers                                                        */
/* -------------------------------------------------------------------------- */

/**
 * Normalizes an origin (optionally with a base path) for absolute URL
 * building. Malformed or non-HTTP(S) input falls back to `DEFAULT_SITE_URL`.
 */
export function normalizeSiteBaseUrl(baseUrl: unknown): string {
  if (typeof baseUrl !== 'string' || baseUrl.trim() === '') {
    return DEFAULT_SITE_URL;
  }
  try {
    const url = new URL(baseUrl.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return DEFAULT_SITE_URL;
    }
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return DEFAULT_SITE_URL;
  }
}

function positiveInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const n = Math.floor(value);
  return n >= 1 ? n : null;
}

function nonNegativeInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const n = Math.floor(value);
  return n >= 0 ? n : null;
}

function normalizeIsoDate(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const date = new Date(value.trim());
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

/**
 * Resolves an image reference to an absolute HTTP(S) URL. Root-relative paths
 * are prefixed with the site base URL; protocol-relative, `data:`,
 * `javascript:` and malformed URLs are rejected (`null`).
 */
export function resolveSeoImageUrl(value: unknown, baseUrl?: string): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//') || trimmed.includes('..') || /\s/.test(trimmed)) {
      return null;
    }
    return `${normalizeSiteBaseUrl(baseUrl)}${trimmed}`;
  }
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.toString();
  } catch {
    return null;
  }
}

function normalizeImage(
  input: string | SeoImageInput,
  options: { baseUrl: string; fallbackAlt: string },
): SeoImage | null {
  if (typeof input === 'string') {
    const url = resolveSeoImageUrl(input, options.baseUrl);
    if (url === null) return null;
    return Object.freeze({
      url,
      alt: options.fallbackAlt === '' ? null : options.fallbackAlt,
      width: null,
      height: null,
      type: null,
    });
  }
  if (input === null || typeof input !== 'object') return null;
  const rawUrl =
    typeof input.url === 'string'
      ? input.url
      : typeof input.src === 'string'
        ? input.src
        : null;
  const url = resolveSeoImageUrl(rawUrl, options.baseUrl);
  if (url === null) return null;
  const altRaw = cleanSeoText(input.alt);
  const alt = altRaw !== '' ? altRaw : options.fallbackAlt === '' ? null : options.fallbackAlt;
  const width = positiveInt(input.width);
  const height = positiveInt(input.height);
  const type = cleanSeoText(input.type);
  return Object.freeze({
    url,
    alt,
    width,
    height,
    type: type === '' ? null : type,
  });
}

function normalizeImages(
  input: BuildPageMetadataInput['image'],
  options: { baseUrl: string; fallbackAlt: string },
): readonly SeoImage[] {
  if (input === null || input === undefined) return Object.freeze([]);
  const list = Array.isArray(input) ? input : [input];
  const images: SeoImage[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    if (typeof entry !== 'string' && (entry === null || typeof entry !== 'object')) {
      continue;
    }
    const image = normalizeImage(entry as string | SeoImageInput, options);
    if (image === null || seen.has(image.url)) continue;
    seen.add(image.url);
    images.push(image);
  }
  return Object.freeze(images);
}

function normalizeKeywords(keywords: readonly string[] | undefined): readonly string[] {
  if (!Array.isArray(keywords)) return Object.freeze([]);
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of keywords) {
    const cleaned = cleanSeoText(raw);
    if (cleaned === '' || seen.has(cleaned)) continue;
    seen.add(cleaned);
    result.push(cleaned);
  }
  return Object.freeze(result);
}

function normalizeAuthors(authors: readonly string[] | undefined): readonly string[] {
  if (!Array.isArray(authors)) return Object.freeze([]);
  const result: string[] = [];
  for (const raw of authors) {
    const cleaned = cleanSeoText(raw);
    if (cleaned !== '' && !result.includes(cleaned)) result.push(cleaned);
  }
  return Object.freeze(result);
}

function queryWithoutPage(query: SeoQuery | undefined): Record<string, SeoQueryValue | readonly SeoQueryValue[]> {
  const result: Record<string, SeoQueryValue | readonly SeoQueryValue[]> = {};
  if (query !== undefined && query !== null && typeof query === 'object') {
    for (const key of Object.keys(query)) {
      if (key === 'page') continue;
      const value = query[key];
      if (value === undefined || value === null) continue;
      result[key] = value;
    }
  }
  return result;
}

function queryForPage(
  baseQuery: Record<string, SeoQueryValue | readonly SeoQueryValue[]>,
  page: number,
): QueryParams | undefined {
  const result: Record<string, SeoQueryValue | readonly SeoQueryValue[]> = { ...baseQuery };
  if (page > 1) result.page = page;
  return Object.keys(result).length === 0 ? undefined : (result as QueryParams);
}

/* -------------------------------------------------------------------------- */
/* Hreflang and pagination builders                                           */
/* -------------------------------------------------------------------------- */

/**
 * Builds hreflang alternates (`en`, `fa`, then `x-default` -> default locale
 * URL) for one path or for per-locale path overrides. Each href is an
 * absolute, locale-prefixed canonical URL with the same options applied.
 */
export function buildHreflangAlternates(
  paths: string | SeoAlternatePaths,
  options: { baseUrl?: string; query?: SeoQuery } = {},
): readonly SeoHreflangEntry[] {
  const map: Record<LocaleCode, string> =
    typeof paths === 'string'
      ? { en: paths, fa: paths }
      : {
          en: paths.en ?? paths.fa ?? '/',
          fa: paths.fa ?? paths.en ?? '/',
        };
  const query = options.query as QueryParams | undefined;
  const entries: SeoHreflangEntry[] = SUPPORTED_LOCALES.map((code) => ({
    hreflang: code,
    href: buildCanonicalUrl(map[code], code, { baseUrl: options.baseUrl, query }),
  }));
  entries.push({
    hreflang: HREFLANG_X_DEFAULT,
    href: buildCanonicalUrl(map[DEFAULT_LOCALE], DEFAULT_LOCALE, {
      baseUrl: options.baseUrl,
      query,
    }),
  });
  return Object.freeze(entries);
}

interface PaginationResolution {
  readonly page: number;
  readonly pageSize: number | null;
  readonly totalItems: number | null;
  readonly totalPages: number | null;
  readonly isFirstPage: boolean;
  readonly isLastPage: boolean;
  readonly canonicalUrl: string;
  readonly prevUrl: string | null;
  readonly nextUrl: string | null;
}

function resolvePagination(
  input: SeoPaginationInput,
  ctx: { path: string; locale: LocaleCode; baseUrl: string; baseQuery: Record<string, SeoQueryValue | readonly SeoQueryValue[]> },
): PaginationResolution {
  const page = positiveInt(input.page) ?? 1;
  const pageSize = positiveInt(input.pageSize);
  const totalItems = nonNegativeInt(input.totalItems);
  let totalPages = positiveInt(input.totalPages);
  if (totalPages === null && totalItems !== null && pageSize !== null) {
    totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  }
  const isFirstPage = page === 1;
  const isLastPage = totalPages === null ? false : page >= totalPages;

  const urlFor = (target: number): string =>
    buildCanonicalUrl(ctx.path, ctx.locale, {
      baseUrl: ctx.baseUrl,
      query: queryForPage(ctx.baseQuery, target),
    });

  const canonicalUrl = urlFor(page);
  const prevUrl = page > 1 ? urlFor(page - 1) : null;
  const nextUrl = totalPages !== null && page < totalPages ? urlFor(page + 1) : null;

  return {
    page,
    pageSize,
    totalItems,
    totalPages,
    isFirstPage,
    isLastPage,
    canonicalUrl,
    prevUrl,
    nextUrl,
  };
}

/* -------------------------------------------------------------------------- */
/* Metadata builder                                                           */
/* -------------------------------------------------------------------------- */

function robotsContent(index: boolean, follow: boolean): string {
  return `${index ? 'index' : 'noindex'}, ${follow ? 'follow' : 'nofollow'}`;
}

function resolveOgType(type: SeoPageType): 'website' | 'article' | 'profile' {
  if (type === 'website') return 'website';
  if (type === 'profile') return 'profile';
  return 'article';
}

/**
 * Builds the complete SEO metadata for one page in one locale.
 *
 * `path` may include or omit a locale prefix; the prefix for the resolved
 * locale is always applied. When `alternatePaths` is supplied, each locale's
 * hreflang href uses that locale's path (useful for localized slugs).
 * Pagination keeps filter query parameters, emits a self-referencing
 * canonical (`?page=N` only for N > 1) and `prev`/`next` relations that point
 * at the neighbouring pages' canonical URLs.
 */
export function buildPageMetadata(input: BuildPageMetadataInput): PageMetadata {
  const locale = resolveLocaleCode(input.locale);
  const baseUrl = normalizeSiteBaseUrl(input.baseUrl);
  const siteName = cleanSeoText(input.siteName) || SEO_SITE_NAME;
  const title = cleanSeoText(input.title);
  const descriptionLimit =
    typeof input.maxDescriptionLength === 'number' &&
    Number.isFinite(input.maxDescriptionLength)
      ? input.maxDescriptionLength
      : SEO_DESCRIPTION_MAX_LENGTH;
  const description = truncateSeoText(input.description, descriptionLimit);
  const keywords = normalizeKeywords(input.keywords);
  const noindex = input.noindex === true;
  const nofollow = input.nofollow === true;
  const index = !noindex;
  const follow = !nofollow;
  const type: SeoPageType = (SEO_PAGE_TYPES as readonly string[]).includes(input.type ?? '')
    ? (input.type as SeoPageType)
    : 'website';
  const ogType = resolveOgType(type);
  const images = normalizeImages(input.image, { baseUrl, fallbackAlt: title });
  const primaryImage = images.length > 0 ? images[0]! : null;
  const baseQuery = queryWithoutPage(input.query);

  const alternatePaths: SeoAlternatePaths =
    input.alternatePaths === undefined || input.alternatePaths === null
      ? {}
      : input.alternatePaths;
  const pathFor = (target: LocaleCode): string => {
    const specific = target === 'en' ? alternatePaths.en : alternatePaths.fa;
    return typeof specific === 'string' && specific.trim() !== '' ? specific : input.path;
  };
  const currentPath = pathFor(locale);

  // Pagination resolution (includes canonical/prev/next for the current page).
  const pagination =
    input.pagination === undefined || input.pagination === null
      ? null
      : resolvePagination(input.pagination, {
          path: currentPath,
          locale,
          baseUrl,
          baseQuery,
        });
  const currentPage = pagination?.page ?? 1;
  const currentQuery = queryForPage(baseQuery, currentPage) as SeoQuery | undefined;

  const canonicalUrl =
    pagination !== null
      ? pagination.canonicalUrl
      : buildCanonicalUrl(currentPath, locale, {
          baseUrl,
          query: currentQuery as QueryParams | undefined,
        });

  const hreflang = buildHreflangAlternates(
    {
      en: pathFor('en'),
      fa: pathFor('fa'),
    },
    { baseUrl, query: currentQuery },
  );
  const languages: Record<string, string> = {};
  for (const entry of hreflang) languages[entry.hreflang] = entry.href;

  const prevUrl = pagination?.prevUrl ?? null;
  const nextUrl = pagination?.nextUrl ?? null;

  const publishedTime = normalizeIsoDate(input.publishedTime);
  const modifiedTime = normalizeIsoDate(input.modifiedTime);
  const authors = normalizeAuthors(input.authors);

  const openGraph: OpenGraphMetadata = Object.freeze({
    type: ogType,
    title,
    description,
    url: canonicalUrl,
    siteName,
    locale: OPEN_GRAPH_LOCALES[locale],
    localeAlternates: Object.freeze(
      SUPPORTED_LOCALES.filter((code) => code !== locale).map(
        (code) => OPEN_GRAPH_LOCALES[code],
      ),
    ),
    image: primaryImage,
    images,
    publishedTime: ogType === 'article' ? publishedTime : null,
    modifiedTime: ogType === 'article' ? modifiedTime : null,
    authors: ogType === 'article' ? authors : Object.freeze([]),
  });

  const twitterCard: 'summary' | 'summary_large_image' =
    input.twitterCard === 'summary' || input.twitterCard === 'summary_large_image'
      ? input.twitterCard
      : primaryImage !== null
        ? 'summary_large_image'
        : 'summary';

  const twitter: TwitterMetadata = Object.freeze({
    card: twitterCard,
    title,
    description,
    image: primaryImage,
    imageAlt: primaryImage?.alt ?? null,
  });

  const robots: SeoRobotsDirectives = Object.freeze({
    index,
    follow,
    content: robotsContent(index, follow),
  });

  return Object.freeze({
    locale,
    lang: locale,
    direction: getDirection(locale),
    type,
    ogType,
    siteName,
    title,
    description,
    keywords,
    robots,
    noindex,
    nofollow,
    canonical: canonicalUrl,
    canonicalUrl,
    hreflang,
    alternates: Object.freeze({
      canonical: canonicalUrl,
      languages: Object.freeze(languages),
    }),
    prev: prevUrl,
    next: nextUrl,
    prevUrl,
    nextUrl,
    pagination: pagination === null ? null : Object.freeze(pagination),
    openGraph,
    twitter,
  });
}

/* -------------------------------------------------------------------------- */
/* Head tag rendering                                                         */
/* -------------------------------------------------------------------------- */

function meta(name: string, content: string): SeoHeadTag {
  return Object.freeze({ tag: 'meta', attrs: Object.freeze({ name, content }) });
}

function property(key: string, content: string): SeoHeadTag {
  return Object.freeze({ tag: 'meta', attrs: Object.freeze({ property: key, content }) });
}

function link(attrs: Record<string, string>): SeoHeadTag {
  return Object.freeze({ tag: 'link', attrs: Object.freeze(attrs) });
}

/**
 * Flattens page metadata into an ordered list of `<title>`, `<meta>` and
 * `<link>` descriptors. Callers (React `<head>` renderers, tests) can render
 * these directly; the order is deterministic.
 */
export function renderHeadTags(metaInput: PageMetadata): SeoHeadTag[] {
  const tags: SeoHeadTag[] = [];
  tags.push(Object.freeze({ tag: 'title', attrs: Object.freeze({}), text: metaInput.title }));
  if (metaInput.description !== '') {
    tags.push(meta('description', metaInput.description));
  }
  tags.push(meta('robots', metaInput.robots.content));
  if (metaInput.keywords.length > 0) {
    tags.push(meta('keywords', metaInput.keywords.join(', ')));
  }
  tags.push(link({ rel: 'canonical', href: metaInput.canonicalUrl }));
  for (const entry of metaInput.hreflang) {
    tags.push(link({ rel: 'alternate', hreflang: entry.hreflang, href: entry.href }));
  }
  if (metaInput.prevUrl !== null) {
    tags.push(link({ rel: 'prev', href: metaInput.prevUrl }));
  }
  if (metaInput.nextUrl !== null) {
    tags.push(link({ rel: 'next', href: metaInput.nextUrl }));
  }

  const og = metaInput.openGraph;
  tags.push(property('og:type', og.type));
  tags.push(property('og:site_name', og.siteName));
  tags.push(property('og:title', og.title));
  if (og.description !== '') tags.push(property('og:description', og.description));
  tags.push(property('og:url', og.url));
  tags.push(property('og:locale', og.locale));
  for (const alternate of og.localeAlternates) {
    tags.push(property('og:locale:alternate', alternate));
  }
  for (const image of og.images) {
    tags.push(property('og:image', image.url));
    if (image.alt !== null) tags.push(property('og:image:alt', image.alt));
    if (image.width !== null) tags.push(property('og:image:width', String(image.width)));
    if (image.height !== null) tags.push(property('og:image:height', String(image.height)));
    if (image.type !== null) tags.push(property('og:image:type', image.type));
  }
  if (og.publishedTime !== null) {
    tags.push(property('article:published_time', og.publishedTime));
  }
  if (og.modifiedTime !== null) {
    tags.push(property('article:modified_time', og.modifiedTime));
  }
  for (const author of og.authors) {
    tags.push(property('article:author', author));
  }

  tags.push(meta('twitter:card', metaInput.twitter.card));
  tags.push(meta('twitter:title', metaInput.twitter.title));
  if (metaInput.twitter.description !== '') {
    tags.push(meta('twitter:description', metaInput.twitter.description));
  }
  if (metaInput.twitter.image !== null) {
    tags.push(meta('twitter:image', metaInput.twitter.image.url));
    if (metaInput.twitter.imageAlt !== null) {
      tags.push(meta('twitter:image:alt', metaInput.twitter.imageAlt));
    }
  }

  return tags;
}
