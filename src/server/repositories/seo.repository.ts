/**
 * Per-page-type, per-locale SEO metadata management (PRD sections 23, 27).
 *
 * Storage is the `seo_metadata` table from migration 0008. A page-type default
 * for a locale is the row with `entity_id = 0` and `entity_type` equal to the
 * page type (homepage, recipe, country, region, category, collection, static,
 * tag). The column mapping is:
 *
 *   title          -> title template, e.g. "{title} Recipe | {site}"
 *   description    -> meta description template
 *   canonical_path -> locale-relative canonical path template
 *                     (e.g. "/recipes/{slug}"); the locale prefix is added
 *   og_image       -> social sharing image (relative or absolute URL)
 *   og_title / og_description / keywords / noindex -> social + robots controls
 *
 * On construction, missing page-type defaults are inserted with
 * `INSERT OR IGNORE`, so seeded rows (for example the bilingual homepage
 * metadata) are preserved. Every admin edit is permission-checked
 * (`seo.write`), validated, stored together with an audit entry, and visible
 * on the next read.
 *
 * `resolveMetadata` renders a stored template for a concrete page and builds
 * the canonical URL, social metadata and hreflang alternates from the two
 * per-locale templates, so editing the canonical template for one locale
 * immediately changes the hreflang entries emitted for the other locale too.
 */
import type { DatabaseSync } from 'node:sqlite';

import type { AdminActor } from '../domain/admin/permissions.ts';
import { assertAdminPermission } from '../domain/admin/permissions.ts';
import {
  DEFAULT_LOCALE,
  DEFAULT_SITE_URL,
  HREFLANG_X_DEFAULT,
  SUPPORTED_LOCALES,
  buildCanonicalUrl,
  isLocaleCode,
  resolveLocaleCode,
  type LocaleCode,
} from '../i18n/locale.ts';
import { appendAuditLog, ensureAuditLogTable } from './audit.repository.ts';
import { isoNow, withSavepoint } from './sql-utils.ts';

/* -------------------------------------------------------------------------- */
/* Schema                                                                     */
/* -------------------------------------------------------------------------- */

export const SEO_METADATA_TABLE = 'seo_metadata';

/** Idempotent DDL matching migration 0008. */
export const SEO_DDL = `
CREATE TABLE IF NOT EXISTS ${SEO_METADATA_TABLE} (
  id INTEGER PRIMARY KEY,
  entity_type TEXT NOT NULL
    CHECK (entity_type IN ('recipe', 'country', 'region', 'category', 'collection',
                           'homepage', 'static', 'tag')),
  entity_id INTEGER NOT NULL DEFAULT 0,
  locale TEXT NOT NULL CHECK (locale IN ('en', 'fa')),
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  canonical_path TEXT NOT NULL,
  keywords TEXT NOT NULL DEFAULT '[]',
  og_title TEXT,
  og_description TEXT,
  og_image TEXT,
  noindex INTEGER NOT NULL DEFAULT 0 CHECK (noindex IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (entity_type, entity_id, locale)
);
CREATE INDEX IF NOT EXISTS idx_seo_metadata_locale ON ${SEO_METADATA_TABLE} (locale);
`;

/* -------------------------------------------------------------------------- */
/* Page types and defaults                                                    */
/* -------------------------------------------------------------------------- */

/** Page types that support per-locale SEO metadata. */
export const SEO_PAGE_TYPES = [
  'homepage',
  'recipe',
  'country',
  'region',
  'category',
  'collection',
  'static',
  'tag',
] as const;

export type SeoPageType = (typeof SEO_PAGE_TYPES)[number];

export function isSeoPageType(value: unknown): value is SeoPageType {
  return (
    typeof value === 'string' &&
    (SEO_PAGE_TYPES as readonly string[]).includes(value)
  );
}

export interface SeoMetadataDefaults {
  readonly titleTemplate: string;
  readonly description: string;
  readonly canonicalPath: string;
  readonly socialImage: string | null;
}

/** Bilingual defaults inserted when a page-type/locale row is missing. */
export const DEFAULT_SEO_METADATA: Readonly<
  Record<SeoPageType, Readonly<Record<LocaleCode, SeoMetadataDefaults>>>
> = Object.freeze({
  homepage: Object.freeze({
    en: Object.freeze({
      titleTemplate:
        'Cookella — Recipes and cooking tutorials from around the world',
      description:
        'Discover recipes by country, cuisine and ingredient, follow step-by-step tutorials and shop with smart lists.',
      canonicalPath: '/',
      socialImage: null,
    }),
    fa: Object.freeze({
      titleTemplate: 'کوکلا — دستورپخت و آموزش آشپزی از سراسر جهان',
      description:
        'دستورپخت‌ها را بر پایه کشور، آشپزی و مواد اولیه بیابید، آموزش‌های گام‌به‌گام را دنبال کنید و با فهرست هوشمند خرید کنید.',
      canonicalPath: '/',
      socialImage: null,
    }),
  }),
  recipe: Object.freeze({
    en: Object.freeze({
      titleTemplate: '{title} Recipe | {site}',
      description:
        'Step-by-step {title} recipe with ingredients, cooking tips and nutrition.',
      canonicalPath: '/recipes/{slug}',
      socialImage: null,
    }),
    fa: Object.freeze({
      titleTemplate: '{title} | دستورپخت {site}',
      description:
        'دستورپخت گام‌به‌گام {title} همراه با مواد اولیه، نکته‌های آشپزی و ارزش غذایی.',
      canonicalPath: '/recipes/{slug}',
      socialImage: null,
    }),
  }),
  country: Object.freeze({
    en: Object.freeze({
      titleTemplate: '{country} Recipes and Cuisine | {site}',
      description:
        'Explore authentic {country} recipes, regional dishes and cooking guides.',
      canonicalPath: '/countries/{slug}',
      socialImage: null,
    }),
    fa: Object.freeze({
      titleTemplate: 'غذاهای {country} | {site}',
      description:
        'دستورپخت‌های اصیل {country}، غذاهای منطقه‌ای و راهنمای آشپزی را کشف کنید.',
      canonicalPath: '/countries/{slug}',
      socialImage: null,
    }),
  }),
  region: Object.freeze({
    en: Object.freeze({
      titleTemplate: '{region} Recipes | {site}',
      description:
        'Discover recipes and food traditions from {region}.',
      canonicalPath: '/countries/{country}/regions/{slug}',
      socialImage: null,
    }),
    fa: Object.freeze({
      titleTemplate: 'غذاهای {region} | {site}',
      description: 'دستورپخت‌ها و سنت‌های غذایی {region} را کشف کنید.',
      canonicalPath: '/countries/{country}/regions/{slug}',
      socialImage: null,
    }),
  }),
  category: Object.freeze({
    en: Object.freeze({
      titleTemplate: '{category} Recipes | {site}',
      description:
        'Browse {category} recipes with ingredients, tutorials and tips.',
      canonicalPath: '/categories/{slug}',
      socialImage: null,
    }),
    fa: Object.freeze({
      titleTemplate: 'دستورپخت‌های {category} | {site}',
      description:
        'دستورپخت‌های {category} را همراه با مواد اولیه، آموزش و نکته‌ها مرور کنید.',
      canonicalPath: '/categories/{slug}',
      socialImage: null,
    }),
  }),
  collection: Object.freeze({
    en: Object.freeze({
      titleTemplate: '{title} Recipe Collection | {site}',
      description: 'A curated collection of recipes on {site}.',
      canonicalPath: '/collections/{slug}',
      socialImage: null,
    }),
    fa: Object.freeze({
      titleTemplate: 'مجموعه دستورپخت {title} | {site}',
      description: 'مجموعه‌ای گزیده از دستورپخت‌ها در {site}.',
      canonicalPath: '/collections/{slug}',
      socialImage: null,
    }),
  }),
  static: Object.freeze({
    en: Object.freeze({
      titleTemplate: '{title} | {site}',
      description: '{title} on {site}.',
      canonicalPath: '/{slug}',
      socialImage: null,
    }),
    fa: Object.freeze({
      titleTemplate: '{title} | {site}',
      description: '{title} در {site}.',
      canonicalPath: '/{slug}',
      socialImage: null,
    }),
  }),
  tag: Object.freeze({
    en: Object.freeze({
      titleTemplate: '{tag} Recipes | {site}',
      description: 'Recipes tagged {tag} on {site}.',
      canonicalPath: '/tags/{slug}',
      socialImage: null,
    }),
    fa: Object.freeze({
      titleTemplate: 'دستورپخت‌های {tag} | {site}',
      description: 'دستورپخت‌های برچسب‌خورده با {tag} در {site}.',
      canonicalPath: '/tags/{slug}',
      socialImage: null,
    }),
  }),
});

/* -------------------------------------------------------------------------- */
/* Errors                                                                     */
/* -------------------------------------------------------------------------- */

export type SeoErrorCode =
  | 'INVALID_PAGE_TYPE'
  | 'INVALID_LOCALE'
  | 'INVALID_TITLE'
  | 'INVALID_DESCRIPTION'
  | 'INVALID_CANONICAL'
  | 'INVALID_SOCIAL_IMAGE'
  | 'INVALID_KEYWORDS'
  | 'INVALID_NOINDEX'
  | 'METADATA_NOT_FOUND';

export class SeoError extends Error {
  readonly code: SeoErrorCode;

  constructor(code: SeoErrorCode, message: string) {
    super(message);
    this.name = 'SeoError';
    this.code = code;
  }
}

export function isSeoError(error: unknown): error is SeoError {
  return error instanceof SeoError;
}

/* -------------------------------------------------------------------------- */
/* Public types                                                               */
/* -------------------------------------------------------------------------- */

export interface SeoPageMetadata {
  readonly pageType: SeoPageType;
  readonly locale: LocaleCode;
  readonly titleTemplate: string;
  readonly description: string;
  /** Locale-relative canonical path or path template, e.g. `/recipes/{slug}`. */
  readonly canonicalPath: string;
  readonly socialImage: string | null;
  readonly ogTitle: string | null;
  readonly ogDescription: string | null;
  readonly keywords: readonly string[];
  readonly noindex: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface UpdateSeoMetadataInput {
  readonly titleTemplate?: string;
  readonly description?: string;
  readonly canonicalPath?: string;
  readonly socialImage?: string | null;
  readonly ogTitle?: string | null;
  readonly ogDescription?: string | null;
  readonly keywords?: readonly string[];
  readonly noindex?: boolean;
}

export interface SeoListOptions {
  readonly pageType?: SeoPageType;
  readonly locale?: LocaleCode;
}

export interface SeoResolveInput {
  readonly pageType: SeoPageType;
  readonly locale: LocaleCode | string;
  /** Template variables such as `{ title, slug, country, category }`. */
  readonly variables?: Readonly<Record<string, string | number | null | undefined>>;
  readonly siteName?: string;
  readonly baseUrl?: string;
}

export interface SeoHreflangEntry {
  readonly hreflang: LocaleCode | typeof HREFLANG_X_DEFAULT;
  readonly href: string;
}

export interface ResolvedSeoMetadata {
  readonly pageType: SeoPageType;
  readonly locale: LocaleCode;
  readonly titleTemplate: string;
  readonly title: string;
  readonly description: string;
  readonly canonicalPath: string;
  readonly canonicalUrl: string;
  readonly canonical: string;
  readonly socialImage: string | null;
  readonly ogTitle: string;
  readonly ogDescription: string;
  readonly keywords: readonly string[];
  readonly noindex: boolean;
  readonly robots: string;
  readonly hreflang: readonly SeoHreflangEntry[];
  readonly openGraph: {
    readonly title: string;
    readonly description: string;
    readonly image: string | null;
    readonly url: string;
    readonly locale: LocaleCode;
    readonly siteName: string;
  };
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

interface SeoRow {
  id: number;
  entity_type: string;
  entity_id: number;
  locale: string;
  title: string;
  description: string;
  canonical_path: string;
  keywords: string;
  og_title: string | null;
  og_description: string | null;
  og_image: string | null;
  noindex: number;
  created_at: string;
  updated_at: string;
}

const MAX_TITLE_TEMPLATE = 300;
const MAX_DESCRIPTION = 1000;
const MAX_CANONICAL = 300;
const MAX_IMAGE_URL = 500;
const MAX_KEYWORDS = 50;
const MAX_KEYWORD_LENGTH = 60;

function parseKeywords(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  } catch {
    return [];
  }
}

function rowToMetadata(row: SeoRow): SeoPageMetadata {
  return {
    pageType: row.entity_type as SeoPageType,
    locale: row.locale as LocaleCode,
    titleTemplate: String(row.title),
    description: String(row.description),
    canonicalPath: String(row.canonical_path),
    socialImage: row.og_image === null ? null : String(row.og_image),
    ogTitle: row.og_title === null ? null : String(row.og_title),
    ogDescription:
      row.og_description === null ? null : String(row.og_description),
    keywords: Object.freeze(parseKeywords(String(row.keywords))),
    noindex: Number(row.noindex) === 1,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function validateTitleTemplate(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.trim() === '' ||
    value.trim().length > MAX_TITLE_TEMPLATE
  ) {
    throw new SeoError(
      'INVALID_TITLE',
      `titleTemplate must be a non-empty string of at most ${MAX_TITLE_TEMPLATE} characters.`,
    );
  }
  return value.trim();
}

function validateDescription(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length > MAX_DESCRIPTION) {
    throw new SeoError(
      'INVALID_DESCRIPTION',
      `description must be a string of at most ${MAX_DESCRIPTION} characters.`,
    );
  }
  return value.trim();
}

function validateCanonicalPath(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.trim() === '' ||
    value.trim().length > MAX_CANONICAL ||
    !value.trim().startsWith('/') ||
    value.trim().startsWith('//') ||
    /\s/.test(value) ||
    value.includes('..') ||
    value.includes('://')
  ) {
    throw new SeoError(
      'INVALID_CANONICAL',
      'canonicalPath must be a root-relative path template starting with "/" and without whitespace, ".." or "//".',
    );
  }
  return value.trim();
}

function validateSocialImage(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (
    typeof value !== 'string' ||
    value.trim() === '' ||
    value.trim().length > MAX_IMAGE_URL
  ) {
    throw new SeoError(
      'INVALID_SOCIAL_IMAGE',
      `socialImage must be null or a non-empty URL of at most ${MAX_IMAGE_URL} characters.`,
    );
  }
  const trimmed = value.trim();
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//') || trimmed.includes('..') || /\s/.test(trimmed)) {
      throw new SeoError(
        'INVALID_SOCIAL_IMAGE',
        'Relative socialImage paths must be root-relative and cannot contain "//", ".." or whitespace.',
      );
    }
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('protocol');
    }
  } catch {
    throw new SeoError(
      'INVALID_SOCIAL_IMAGE',
      'socialImage must be a root-relative path or an http(s) URL.',
    );
  }
  return trimmed;
}

function validateOptionalText(
  value: unknown,
  field: string,
  max: number,
): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || value.trim().length > max) {
    throw new SeoError(
      'INVALID_DESCRIPTION',
      `${field} must be null or a string of at most ${max} characters.`,
    );
  }
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function validateKeywords(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > MAX_KEYWORDS) {
    throw new SeoError(
      'INVALID_KEYWORDS',
      `keywords must be an array of at most ${MAX_KEYWORDS} strings.`,
    );
  }
  const result: string[] = [];
  for (const entry of value) {
    if (
      typeof entry !== 'string' ||
      entry.trim() === '' ||
      entry.trim().length > MAX_KEYWORD_LENGTH
    ) {
      throw new SeoError(
        'INVALID_KEYWORDS',
        `Each keyword must be a non-empty string of at most ${MAX_KEYWORD_LENGTH} characters.`,
      );
    }
    const trimmed = entry.trim();
    if (!result.includes(trimmed)) result.push(trimmed);
  }
  return result;
}

/** Replaces `{placeholder}` tokens; unknown or null placeholders become ''. */
export function renderSeoTemplate(
  template: string,
  variables: Readonly<Record<string, string | number | null | undefined>> = {},
): string {
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (_match, name: string) => {
    const value = variables[name];
    return value === undefined || value === null ? '' : String(value);
  });
}

function normalizeBaseUrl(baseUrl: unknown): string {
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

/* -------------------------------------------------------------------------- */
/* Repository                                                                 */
/* -------------------------------------------------------------------------- */

export interface SeoRepositoryOptions {
  readonly now?: () => Date;
}

export class SeoRepository {
  private readonly db: DatabaseSync;
  private readonly now: () => Date;

  constructor(db: DatabaseSync, options: SeoRepositoryOptions = {}) {
    this.db = db;
    this.now = options.now ?? (() => new Date());
    this.db.exec(SEO_DDL);
    ensureAuditLogTable(this.db);
    this.ensureDefaults();
  }

  /** Inserts page-type defaults that are missing; never overwrites rows. */
  private ensureDefaults(): void {
    const timestamp = isoNow(this.now);
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO ${SEO_METADATA_TABLE}
         (entity_type, entity_id, locale, title, description, canonical_path,
          keywords, og_title, og_description, og_image, noindex,
          created_at, updated_at)
       VALUES (?, 0, ?, ?, ?, ?, '[]', NULL, NULL, ?, 0, ?, ?)`,
    );
    for (const pageType of SEO_PAGE_TYPES) {
      for (const locale of SUPPORTED_LOCALES) {
        const defaults = DEFAULT_SEO_METADATA[pageType][locale];
        insert.run(
          pageType,
          locale,
          defaults.titleTemplate,
          defaults.description,
          defaults.canonicalPath,
          defaults.socialImage,
          timestamp,
          timestamp,
        );
      }
    }
  }

  /* ------------------------------- Reads --------------------------------- */

  /** Lists page-type defaults, optionally filtered by page type or locale. */
  listPageMetadata(options: SeoListOptions = {}): SeoPageMetadata[] {
    const clauses = ['entity_id = 0'];
    const params: string[] = [];
    if (options.pageType !== undefined) {
      if (!isSeoPageType(options.pageType)) {
        throw new SeoError(
          'INVALID_PAGE_TYPE',
          `Unknown SEO page type "${String(options.pageType)}".`,
        );
      }
      clauses.push('entity_type = ?');
      params.push(options.pageType);
    }
    if (options.locale !== undefined) {
      if (!isLocaleCode(options.locale)) {
        throw new SeoError(
          'INVALID_LOCALE',
          `Unsupported locale "${String(options.locale)}".`,
        );
      }
      clauses.push('locale = ?');
      params.push(options.locale);
    }
    const rows = this.db
      .prepare(
        `SELECT id, entity_type, entity_id, locale, title, description,
                canonical_path, keywords, og_title, og_description, og_image,
                noindex, created_at, updated_at
           FROM ${SEO_METADATA_TABLE}
          WHERE ${clauses.join(' AND ')}
          ORDER BY entity_type ASC, locale ASC`,
      )
      .all(...params) as unknown as SeoRow[];
    return rows.map(rowToMetadata);
  }

  /** Returns the page-type metadata for one locale, or `undefined`. */
  getPageMetadata(
    pageType: SeoPageType,
    locale: LocaleCode,
  ): SeoPageMetadata | undefined {
    if (!isSeoPageType(pageType) || !isLocaleCode(locale)) return undefined;
    const row = this.db
      .prepare(
        `SELECT id, entity_type, entity_id, locale, title, description,
                canonical_path, keywords, og_title, og_description, og_image,
                noindex, created_at, updated_at
           FROM ${SEO_METADATA_TABLE}
          WHERE entity_type = ? AND entity_id = 0 AND locale = ?`,
      )
      .get(pageType, locale) as unknown as SeoRow | undefined;
    return row === undefined ? undefined : rowToMetadata(row);
  }

  /* ------------------------------ Writes --------------------------------- */

  /**
   * Creates or updates the SEO metadata for one page type and locale.
   * Requires `seo.write`. Unspecified fields keep their current values.
   */
  updatePageMetadata(
    actor: AdminActor,
    pageType: SeoPageType,
    locale: LocaleCode,
    patch: UpdateSeoMetadataInput,
  ): SeoPageMetadata {
    assertAdminPermission(actor, 'seo.write');
    if (!isSeoPageType(pageType)) {
      throw new SeoError(
        'INVALID_PAGE_TYPE',
        `Unknown SEO page type "${String(pageType)}".`,
      );
    }
    if (!isLocaleCode(locale)) {
      throw new SeoError(
        'INVALID_LOCALE',
        `Unsupported locale "${String(locale)}".`,
      );
    }
    if (patch === null || typeof patch !== 'object') {
      throw new SeoError('INVALID_TITLE', 'SEO metadata patch must be an object.');
    }

    return withSavepoint(this.db, () => {
      const existing = this.getPageMetadata(pageType, locale);
      if (existing === undefined) {
        throw new SeoError(
          'METADATA_NOT_FOUND',
          `SEO metadata for ${pageType}/${locale} was not initialised.`,
        );
      }
      const titleTemplate =
        patch.titleTemplate === undefined
          ? existing.titleTemplate
          : validateTitleTemplate(patch.titleTemplate);
      const description =
        patch.description === undefined
          ? existing.description
          : validateDescription(patch.description);
      const canonicalPath =
        patch.canonicalPath === undefined
          ? existing.canonicalPath
          : validateCanonicalPath(patch.canonicalPath);
      const socialImage =
        patch.socialImage === undefined
          ? existing.socialImage
          : validateSocialImage(patch.socialImage);
      const ogTitle =
        patch.ogTitle === undefined
          ? existing.ogTitle
          : validateOptionalText(patch.ogTitle, 'ogTitle', MAX_TITLE_TEMPLATE);
      const ogDescription =
        patch.ogDescription === undefined
          ? existing.ogDescription
          : validateOptionalText(
              patch.ogDescription,
              'ogDescription',
              MAX_DESCRIPTION,
            );
      const keywords =
        patch.keywords === undefined
          ? [...existing.keywords]
          : validateKeywords(patch.keywords);
      const noindex = patch.noindex === undefined ? existing.noindex : patch.noindex;
      if (typeof noindex !== 'boolean') {
        throw new SeoError('INVALID_NOINDEX', 'noindex must be a boolean.');
      }

      const timestamp = isoNow(this.now);
      this.db
        .prepare(
          `UPDATE ${SEO_METADATA_TABLE}
              SET title = ?, description = ?, canonical_path = ?, keywords = ?,
                  og_title = ?, og_description = ?, og_image = ?, noindex = ?,
                  updated_at = ?
            WHERE entity_type = ? AND entity_id = 0 AND locale = ?`,
        )
        .run(
          titleTemplate,
          description,
          canonicalPath,
          JSON.stringify(keywords),
          ogTitle,
          ogDescription,
          socialImage,
          noindex ? 1 : 0,
          timestamp,
          pageType,
          locale,
        );

      const saved = this.getPageMetadata(pageType, locale);
      if (saved === undefined) {
        throw new SeoError(
          'METADATA_NOT_FOUND',
          `SEO metadata for ${pageType}/${locale} was not stored.`,
        );
      }
      appendAuditLog(
        this.db,
        {
          actorId: actor.id,
          action: 'seo.update',
          entityType: 'seo_metadata',
          entityId: `${pageType}:${locale}`,
          beforeState: existing,
          afterState: saved,
          createdAt: timestamp,
        },
        this.now,
      );
      return saved;
    });
  }

  /* ----------------------------- Resolution ------------------------------ */

  /**
   * Renders stored metadata for a concrete page: title template, description,
   * canonical URL, social image, Open Graph fields and hreflang alternates
   * built from each locale's canonical template.
   */
  resolveMetadata(input: SeoResolveInput): ResolvedSeoMetadata {
    if (!isSeoPageType(input.pageType)) {
      throw new SeoError(
        'INVALID_PAGE_TYPE',
        `Unknown SEO page type "${String(input.pageType)}".`,
      );
    }
    const locale = resolveLocaleCode(input.locale);
    const baseUrl = normalizeBaseUrl(input.baseUrl);
    const siteName =
      typeof input.siteName === 'string' && input.siteName.trim() !== ''
        ? input.siteName.trim()
        : 'Cookella';
    const variables: Record<string, string | number | null | undefined> = {
      site: siteName,
      ...(input.variables ?? {}),
    };

    const metadataFor = (target: LocaleCode): SeoPageMetadata =>
      this.getPageMetadata(input.pageType, target) ??
      ({
        pageType: input.pageType,
        locale: target,
        ...DEFAULT_SEO_METADATA[input.pageType][target],
        ogTitle: null,
        ogDescription: null,
        keywords: [],
        noindex: false,
        createdAt: '',
        updatedAt: '',
      } satisfies SeoPageMetadata);

    const current = metadataFor(locale);
    const title = renderSeoTemplate(current.titleTemplate, variables);
    const description = renderSeoTemplate(current.description, variables).trim();
    const canonicalPath = renderSeoTemplate(current.canonicalPath, variables);
    const canonicalUrl = buildCanonicalUrl(canonicalPath, locale, { baseUrl });
    const socialImageTemplate =
      current.socialImage === null
        ? null
        : renderSeoTemplate(current.socialImage, variables);
    const socialImage =
      socialImageTemplate === null
        ? null
        : socialImageTemplate === ''
          ? null
          : socialImageTemplate.startsWith('/')
            ? `${baseUrl}${socialImageTemplate}`
            : socialImageTemplate;
    const ogTitle = renderSeoTemplate(
      current.ogTitle ?? current.titleTemplate,
      variables,
    );
    const ogDescription = renderSeoTemplate(
      current.ogDescription ?? current.description,
      variables,
    ).trim();

    const alternates: SeoHreflangEntry[] = SUPPORTED_LOCALES.map((target) => {
      const localized = metadataFor(target);
      const path = renderSeoTemplate(localized.canonicalPath, variables);
      return {
        hreflang: target,
        href: buildCanonicalUrl(path, target, { baseUrl }),
      };
    });
    const defaultPath = renderSeoTemplate(
      metadataFor(DEFAULT_LOCALE).canonicalPath,
      variables,
    );
    const hreflang: SeoHreflangEntry[] = [
      ...alternates,
      {
        hreflang: HREFLANG_X_DEFAULT,
        href: buildCanonicalUrl(defaultPath, DEFAULT_LOCALE, { baseUrl }),
      },
    ];

    return {
      pageType: input.pageType,
      locale,
      titleTemplate: current.titleTemplate,
      title,
      description,
      canonicalPath,
      canonicalUrl,
      canonical: canonicalUrl,
      socialImage,
      ogTitle,
      ogDescription,
      keywords: Object.freeze([...current.keywords]),
      noindex: current.noindex,
      robots: current.noindex ? 'noindex, nofollow' : 'index, follow',
      hreflang: Object.freeze(hreflang),
      openGraph: {
        title: ogTitle,
        description: ogDescription,
        image: socialImage,
        url: canonicalUrl,
        locale,
        siteName,
      },
    };
  }
}
