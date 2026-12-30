/**
 * Share payload builder for recipes and other shareable pages (PRD sections
 * 18 and 24).
 *
 * Pure, framework-agnostic module. It composes the SEO metadata builder with
 * per-channel share links so every surface (web share sheet, Open Graph
 * scrapers, messaging apps) receives the same canonical, locale-prefixed URL
 * and the same title/description/image.
 *
 * The locale is never derived from the user's country: the caller passes the
 * locale explicitly and the canonical URL always carries that locale prefix
 * (`/en/...` or `/fa/...`). Unknown locales fall back to English.
 */
import {
  buildCanonicalUrl,
  getDirection,
  resolveLocaleCode,
  type LocaleCode,
  type TextDirection,
} from '../../i18n/locale.ts';
import {
  buildPageMetadata,
  normalizeSiteBaseUrl,
  renderHeadTags,
  type OpenGraphMetadata,
  type PageMetadata,
  type SeoHeadTag,
  type SeoImageInput,
  type SeoPageType,
  type SeoQuery,
  type TwitterMetadata,
} from '../seo/metadata.ts';

/* -------------------------------------------------------------------------- */
/* Types                                                                      */
/* -------------------------------------------------------------------------- */

export interface SharePayloadInput {
  /** Content path with or without locale prefix, e.g. `/recipes/khoresh`. */
  readonly path: string;
  /** Locale used for the canonical URL and metadata (`en` or `fa`). */
  readonly locale: LocaleCode | string;
  readonly title: string;
  readonly description: string;
  readonly image?: string | SeoImageInput | readonly (string | SeoImageInput)[] | null;
  readonly baseUrl?: string;
  readonly siteName?: string;
  readonly type?: SeoPageType;
  readonly keywords?: readonly string[];
  readonly query?: SeoQuery;
  readonly publishedTime?: string | null;
  readonly modifiedTime?: string | null;
  readonly authors?: readonly string[];
}

export interface ShareChannelLinks {
  /** Share intent URL for X/Twitter. */
  readonly x: string;
  readonly facebook: string;
  readonly telegram: string;
  readonly whatsapp: string;
  readonly linkedin: string;
  readonly email: string;
  readonly pinterest: string;
}

export interface SharePayload {
  readonly locale: LocaleCode;
  readonly lang: LocaleCode;
  readonly direction: TextDirection;
  readonly title: string;
  readonly description: string;
  /** Canonical, absolute, locale-prefixed URL of the shared page. */
  readonly canonicalUrl: string;
  /** Alias of `canonicalUrl` for consumers that expect a `url` field. */
  readonly url: string;
  readonly imageUrl: string | null;
  readonly openGraph: OpenGraphMetadata;
  readonly twitter: TwitterMetadata;
  /** `<meta property="og:...">` and related head tags, ready to render. */
  readonly metaTags: readonly SeoHeadTag[];
  readonly channels: ShareChannelLinks;
}

export interface RecipeShareSubject {
  readonly slug: string;
  readonly title: string;
  readonly description: string;
  readonly image?: string | SeoImageInput | null;
}

export interface RecipeShareOptions {
  readonly baseUrl?: string;
  readonly siteName?: string;
  readonly locale?: LocaleCode | string;
}

export const SHARE_HASHTAGS = 'Cookella,cooking,recipe' as const;

/* -------------------------------------------------------------------------- */
/* Channel links                                                              */
/* -------------------------------------------------------------------------- */

function encode(value: string): string {
  return encodeURIComponent(value);
}

/**
 * Builds per-channel share intent links from an already-canonical URL and
 * title. Pure string construction: no network calls and no tracking ids.
 */
export function buildShareChannels(
  url: string,
  title: string,
  description = '',
): ShareChannelLinks {
  const encodedUrl = encode(url);
  const encodedTitle = encode(title);
  const encodedText = encode(
    description.trim() === '' ? `${title} — Cookella` : `${title} — ${description}`,
  );
  return Object.freeze({
    x: `https://twitter.com/intent/tweet?url=${encodedUrl}&text=${encodedTitle}&hashtags=${encode(
      SHARE_HASHTAGS,
    )}`,
    facebook: `https://www.facebook.com/sharer/sharer.php?u=${encodedUrl}`,
    telegram: `https://t.me/share/url?url=${encodedUrl}&text=${encodedTitle}`,
    whatsapp: `https://wa.me/?text=${encode(`${title} ${url}`)}`,
    linkedin: `https://www.linkedin.com/sharing/share-offsite/?url=${encodedUrl}`,
    email: `mailto:?subject=${encodedTitle}&body=${encodedText}%20${encodedUrl}`,
    pinterest: `https://pinterest.com/pin/create/button/?url=${encodedUrl}&description=${encodedTitle}`,
  });
}

/* -------------------------------------------------------------------------- */
/* Share payload                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Builds the complete share payload for one page in one locale: canonical
 * locale-prefixed URL, Open Graph and Twitter fields, head tags and share
 * intent links.
 */
export function buildSharePayload(input: SharePayloadInput): SharePayload {
  if (input === null || typeof input !== 'object') {
    throw new TypeError('Share payload input must be an object.');
  }
  const metadata: PageMetadata = buildPageMetadata({
    path: input.path,
    locale: input.locale,
    title: input.title,
    description: input.description,
    ...(input.image !== undefined ? { image: input.image } : {}),
    ...(input.baseUrl !== undefined ? { baseUrl: input.baseUrl } : {}),
    ...(input.siteName !== undefined ? { siteName: input.siteName } : {}),
    type: input.type ?? 'recipe',
    ...(input.keywords !== undefined ? { keywords: input.keywords } : {}),
    ...(input.query !== undefined ? { query: input.query } : {}),
    ...(input.publishedTime !== undefined
      ? { publishedTime: input.publishedTime }
      : {}),
    ...(input.modifiedTime !== undefined
      ? { modifiedTime: input.modifiedTime }
      : {}),
    ...(input.authors !== undefined ? { authors: input.authors } : {}),
  });

  const canonicalUrl = metadata.canonicalUrl;
  const metaTags = renderHeadTags(metadata).filter(
    (tag) =>
      tag.tag === 'link' ||
      tag.attrs.property?.startsWith('og:') === true ||
      tag.attrs.name?.startsWith('twitter:') === true,
  );

  return Object.freeze({
    locale: metadata.locale,
    lang: metadata.lang,
    direction: getDirection(metadata.locale),
    title: metadata.title,
    description: metadata.description,
    canonicalUrl,
    url: canonicalUrl,
    imageUrl: metadata.openGraph.image?.url ?? null,
    openGraph: metadata.openGraph,
    twitter: metadata.twitter,
    metaTags: Object.freeze(metaTags),
    channels: buildShareChannels(canonicalUrl, metadata.title, metadata.description),
  });
}

/**
 * Convenience helper for recipe pages: derives `/recipes/<slug>` and fills
 * the canonical URL from the requested locale.
 */
export function buildRecipeSharePayload(
  recipe: RecipeShareSubject,
  locale: LocaleCode | string,
  options: RecipeShareOptions = {},
): SharePayload {
  if (recipe === null || typeof recipe !== 'object') {
    throw new TypeError('Recipe share subject must be an object.');
  }
  const slug =
    typeof recipe.slug === 'string' ? recipe.slug.trim().replace(/^\/+|\/+$/g, '') : '';
  if (slug === '') {
    throw new TypeError('Recipe slug must be a non-empty string.');
  }
  const resolvedLocale = resolveLocaleCode(locale);
  const path = /^recipes\//.test(slug) ? `/${slug}` : `/recipes/${slug}`;
  const baseUrl =
    options.baseUrl === undefined ? undefined : normalizeSiteBaseUrl(options.baseUrl);
  return buildSharePayload({
    path,
    locale: resolvedLocale,
    title: recipe.title,
    description: recipe.description,
    image: recipe.image ?? null,
    type: 'recipe',
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(options.siteName !== undefined ? { siteName: options.siteName } : {}),
  });
}

/**
 * Rebuilds the canonical URL for the same content in another locale, so a
 * share UI can offer "share in English / share in Persian" without losing the
 * canonical path.
 */
export function buildLocalizedShareUrl(
  path: string,
  locale: LocaleCode | string,
  options: { baseUrl?: string } = {},
): string {
  return buildCanonicalUrl(path, resolveLocaleCode(locale), {
    ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
  });
}
