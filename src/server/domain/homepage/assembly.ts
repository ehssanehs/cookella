/**
 * Public homepage assembly (PRD sections 3, 23, 27).
 *
 * `assembleHomepage` produces the data a public homepage renderer needs for
 * one locale. It reads the admin-edited `homepage_modules` table ordered by
 * `position`, keeps only modules that are active at `now` (honouring optional
 * `starts_at`/`ends_at` windows), localizes titles/subtitles and resolves the
 * module's items:
 *
 *  - If the module has editorial featured overrides in
 *    `homepage_module_items`, those items are resolved in their configured
 *    order and replace the computed default selection (`source: 'override'`).
 *  - Otherwise a default selection is computed per kind: featured/popular/new/
 *    seasonal recipes, featured cuisines, or public collections
 *    (`source: 'default'`).
 *
 * The assembly also resolves the homepage SEO metadata for the locale, so a
 * single call gives the page renderer everything it needs. Nothing is cached:
 * reordering modules, toggling one off or changing featured items in admin is
 * reflected by the very next `assembleHomepage` call.
 */
import type { DatabaseSync } from 'node:sqlite';

import type { LocaleCode } from '../../i18n/locale.ts';
import { getDirection, resolveLocaleCode } from '../../i18n/locale.ts';
import { AdminConfigRepository } from '../../repositories/admin-config.repository.ts';
import type {
  HomepageModule,
  HomepageModuleKind,
  FeaturedEntityType,
} from '../../repositories/homepage.repository.ts';
import { HomepageRepository } from '../../repositories/homepage.repository.ts';
import type { ResolvedSeoMetadata } from '../../repositories/seo.repository.ts';
import { SeoRepository } from '../../repositories/seo.repository.ts';

/* -------------------------------------------------------------------------- */
/* Output types                                                               */
/* -------------------------------------------------------------------------- */

export interface HomepageRecipeCard {
  readonly type: 'recipe';
  readonly id: number;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly country: {
    readonly code: string;
    readonly slug: string;
    readonly name: string;
  } | null;
  readonly category: {
    readonly slug: string;
    readonly name: string;
  } | null;
  readonly totalMinutes: number;
  readonly difficulty: string;
  readonly servings: number;
  readonly isPremium: boolean;
  readonly foodRating: number;
  readonly tutorialRating: number;
  readonly popularityScore: number;
  readonly imageUrl: string | null;
}

export interface HomepageCountryCard {
  readonly type: 'country';
  readonly id: number;
  readonly code: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly flagEmoji: string | null;
  readonly recipeCount: number;
}

export interface HomepageCategoryCard {
  readonly type: 'category';
  readonly id: number;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly icon: string | null;
  readonly recipeCount: number;
}

export interface HomepageCollectionCard {
  readonly type: 'collection';
  readonly id: number;
  readonly slug: string;
  readonly name: string;
  readonly description: string | null;
}

export type HomepageItem =
  | HomepageRecipeCard
  | HomepageCountryCard
  | HomepageCategoryCard
  | HomepageCollectionCard;

export interface HomepageModuleView {
  readonly key: string;
  readonly kind: HomepageModuleKind;
  readonly position: number;
  readonly title: string;
  readonly subtitle: string | null;
  readonly source: 'override' | 'default' | 'empty';
  readonly items: readonly HomepageItem[];
}

export interface HomepageAssembly {
  readonly locale: LocaleCode;
  readonly direction: 'ltr' | 'rtl';
  readonly siteName: string;
  readonly generatedAt: string;
  readonly modules: readonly HomepageModuleView[];
  readonly seo: ResolvedSeoMetadata;
}

export interface AssembleHomepageOptions {
  readonly locale?: string;
  readonly now?: Date;
  readonly baseUrl?: string;
  readonly siteName?: string;
  readonly homepageRepository?: HomepageRepository;
  readonly seoRepository?: SeoRepository;
  readonly configRepository?: AdminConfigRepository;
}

/* -------------------------------------------------------------------------- */
/* Row shapes                                                                 */
/* -------------------------------------------------------------------------- */

interface RecipeRow {
  id: number;
  slug: string;
  name_en: string;
  name_fa: string;
  description_en: string;
  description_fa: string;
  total_minutes: number;
  difficulty: string;
  servings: number;
  is_premium: number;
  food_rating_avg: number;
  tutorial_rating_avg: number;
  popularity_score: number;
  image_url: string | null;
  country_code: string | null;
  country_slug: string | null;
  country_name_en: string | null;
  country_name_fa: string | null;
  category_slug: string | null;
  category_name_en: string | null;
  category_name_fa: string | null;
}

interface CountryRow {
  id: number;
  code: string;
  slug: string;
  name_en: string;
  name_fa: string;
  description_en: string | null;
  description_fa: string | null;
  flag_emoji: string | null;
  recipe_count: number;
}

interface CategoryRow {
  id: number;
  slug: string;
  name_en: string;
  name_fa: string;
  description_en: string | null;
  description_fa: string | null;
  icon: string | null;
  recipe_count: number;
}

interface CollectionRow {
  id: number;
  slug: string;
  name: string;
  description: string | null;
}

/* -------------------------------------------------------------------------- */
/* SQL fragments                                                              */
/* -------------------------------------------------------------------------- */

const RECIPE_SELECT = `
  SELECT r.id, r.slug, r.name_en, r.name_fa, r.description_en, r.description_fa,
         r.total_minutes, r.difficulty, r.servings, r.is_premium,
         r.food_rating_avg, r.tutorial_rating_avg, r.popularity_score,
         r.image_url,
         c.code AS country_code, c.slug AS country_slug,
         c.name_en AS country_name_en, c.name_fa AS country_name_fa,
         cat.slug AS category_slug,
         cat.name_en AS category_name_en, cat.name_fa AS category_name_fa
    FROM recipes r
    LEFT JOIN countries c ON c.id = r.country_id
    LEFT JOIN categories cat ON cat.id = r.category_id
`;

const RECIPE_PUBLISHED = `r.status = 'published' AND r.deleted_at IS NULL`;

const ORDER_BY_KIND: Partial<Record<HomepageModuleKind, string>> = {
  hero: 'ORDER BY r.popularity_score DESC, r.food_rating_avg DESC, r.id ASC',
  trending: 'ORDER BY r.popularity_score DESC, r.food_rating_avg DESC, r.id ASC',
  new: 'ORDER BY CASE WHEN r.published_at IS NULL THEN 1 ELSE 0 END, r.published_at DESC, r.id DESC',
  seasonal:
    'ORDER BY CASE WHEN r.published_at IS NULL THEN 1 ELSE 0 END, r.published_at DESC, r.popularity_score DESC, r.id ASC',
};

const DEFAULT_LIMITS: Partial<Record<HomepageModuleKind, number>> = {
  hero: 4,
  featured_cuisines: 6,
  trending: 6,
  new: 6,
  seasonal: 6,
  collections: 6,
};

const MAX_MODULE_ITEMS = 24;

/* -------------------------------------------------------------------------- */
/* Mapping helpers                                                            */
/* -------------------------------------------------------------------------- */

function localized(locale: LocaleCode, en: string, fa: string): string {
  return locale === 'fa' ? fa : en;
}

function localizedOptional(
  locale: LocaleCode,
  en: string | null,
  fa: string | null,
): string {
  if (locale === 'fa') return (fa ?? en ?? '').trim();
  return (en ?? fa ?? '').trim();
}

function rowToRecipeCard(row: RecipeRow, locale: LocaleCode): HomepageRecipeCard {
  const name = localized(locale, String(row.name_en), String(row.name_fa));
  const description = localized(
    locale,
    String(row.description_en ?? ''),
    String(row.description_fa ?? ''),
  );
  const country =
    row.country_code !== null && row.country_slug !== null
      ? {
          code: String(row.country_code),
          slug: String(row.country_slug),
          name: localized(
            locale,
            String(row.country_name_en ?? ''),
            String(row.country_name_fa ?? ''),
          ),
        }
      : null;
  const category =
    row.category_slug !== null
      ? {
          slug: String(row.category_slug),
          name: localized(
            locale,
            String(row.category_name_en ?? ''),
            String(row.category_name_fa ?? ''),
          ),
        }
      : null;
  return {
    type: 'recipe',
    id: Number(row.id),
    slug: String(row.slug),
    name,
    description,
    country,
    category,
    totalMinutes: Number(row.total_minutes),
    difficulty: String(row.difficulty),
    servings: Number(row.servings),
    isPremium: Number(row.is_premium) === 1,
    foodRating: Number(row.food_rating_avg),
    tutorialRating: Number(row.tutorial_rating_avg),
    popularityScore: Number(row.popularity_score),
    imageUrl: row.image_url === null ? null : String(row.image_url),
  };
}

function rowToCountryCard(row: CountryRow, locale: LocaleCode): HomepageCountryCard {
  return {
    type: 'country',
    id: Number(row.id),
    code: String(row.code),
    slug: String(row.slug),
    name: localized(locale, String(row.name_en), String(row.name_fa)),
    description: localizedOptional(
      locale,
      row.description_en,
      row.description_fa,
    ),
    flagEmoji: row.flag_emoji === null ? null : String(row.flag_emoji),
    recipeCount: Number(row.recipe_count),
  };
}

function rowToCategoryCard(
  row: CategoryRow,
  locale: LocaleCode,
): HomepageCategoryCard {
  return {
    type: 'category',
    id: Number(row.id),
    slug: String(row.slug),
    name: localized(locale, String(row.name_en), String(row.name_fa)),
    description: localizedOptional(
      locale,
      row.description_en,
      row.description_fa,
    ),
    icon: row.icon === null ? null : String(row.icon),
    recipeCount: Number(row.recipe_count),
  };
}

function rowToCollectionCard(row: CollectionRow): HomepageCollectionCard {
  return {
    type: 'collection',
    id: Number(row.id),
    slug: String(row.slug),
    name: String(row.name),
    description: row.description === null ? null : String(row.description),
  };
}

/* -------------------------------------------------------------------------- */
/* Item resolution                                                            */
/* -------------------------------------------------------------------------- */

function moduleLimit(module: HomepageModule): number {
  const raw = module.config.limit;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_LIMITS[module.kind] ?? 6;
  }
  return Math.min(Math.max(Math.floor(raw), 1), MAX_MODULE_ITEMS);
}

function findRecipeBySlug(
  db: DatabaseSync,
  slug: string,
  locale: LocaleCode,
): HomepageRecipeCard | undefined {
  const row = db
    .prepare(
      `${RECIPE_SELECT} WHERE ${RECIPE_PUBLISHED} AND r.slug = ? LIMIT 1`,
    )
    .get(slug) as unknown as RecipeRow | undefined;
  return row === undefined ? undefined : rowToRecipeCard(row, locale);
}

function findCountryByRef(
  db: DatabaseSync,
  ref: string,
  locale: LocaleCode,
): HomepageCountryCard | undefined {
  const row = db
    .prepare(
      `SELECT c.id, c.code, c.slug, c.name_en, c.name_fa,
              c.description_en, c.description_fa, c.flag_emoji,
              (SELECT COUNT(*) FROM recipes r
                WHERE r.country_id = c.id AND ${RECIPE_PUBLISHED}) AS recipe_count
         FROM countries c
        WHERE c.is_active = 1 AND (c.slug = ? OR upper(c.code) = upper(?))
        ORDER BY c.sort_order ASC, c.id ASC
        LIMIT 1`,
    )
    .get(ref, ref) as unknown as CountryRow | undefined;
  return row === undefined ? undefined : rowToCountryCard(row, locale);
}

function findCategoryByRef(
  db: DatabaseSync,
  ref: string,
  locale: LocaleCode,
): HomepageCategoryCard | undefined {
  const row = db
    .prepare(
      `SELECT cat.id, cat.slug, cat.name_en, cat.name_fa,
              cat.description_en, cat.description_fa, cat.icon,
              (SELECT COUNT(*) FROM recipes r
                WHERE r.category_id = cat.id AND ${RECIPE_PUBLISHED}) AS recipe_count
         FROM categories cat
        WHERE cat.is_active = 1 AND cat.slug = ?
        LIMIT 1`,
    )
    .get(ref) as unknown as CategoryRow | undefined;
  return row === undefined ? undefined : rowToCategoryCard(row, locale);
}

function findCollectionByRef(
  db: DatabaseSync,
  ref: string,
): HomepageCollectionCard | undefined {
  const row = db
    .prepare(
      `SELECT id, slug, name, description
         FROM collections
        WHERE is_public = 1 AND slug = ?
        ORDER BY id ASC
        LIMIT 1`,
    )
    .get(ref) as unknown as CollectionRow | undefined;
  return row === undefined ? undefined : rowToCollectionCard(row);
}

function resolveOverrideItem(
  db: DatabaseSync,
  entityType: FeaturedEntityType,
  entityRef: string,
  locale: LocaleCode,
): HomepageItem | undefined {
  switch (entityType) {
    case 'recipe':
      return findRecipeBySlug(db, entityRef, locale);
    case 'country':
      return findCountryByRef(db, entityRef, locale);
    case 'category':
      return findCategoryByRef(db, entityRef, locale);
    case 'collection':
      return findCollectionByRef(db, entityRef);
  }
}

function defaultRecipeCards(
  db: DatabaseSync,
  kind: HomepageModuleKind,
  limit: number,
  locale: LocaleCode,
): HomepageRecipeCard[] {
  const order = ORDER_BY_KIND[kind];
  if (order === undefined) return [];
  const extraWhere =
    kind === 'hero'
      ? ' AND r.is_featured = 1'
      : kind === 'seasonal'
        ? ' AND r.is_seasonal = 1'
        : '';
  const rows = db
    .prepare(
      `${RECIPE_SELECT} WHERE ${RECIPE_PUBLISHED}${extraWhere} ${order} LIMIT ?`,
    )
    .all(limit) as unknown as RecipeRow[];
  return rows.map((row) => rowToRecipeCard(row, locale));
}

function defaultCountryCards(
  db: DatabaseSync,
  limit: number,
  locale: LocaleCode,
): HomepageCountryCard[] {
  const rows = db
    .prepare(
      `SELECT c.id, c.code, c.slug, c.name_en, c.name_fa,
              c.description_en, c.description_fa, c.flag_emoji,
              (SELECT COUNT(*) FROM recipes r
                WHERE r.country_id = c.id AND ${RECIPE_PUBLISHED}) AS recipe_count
         FROM countries c
        WHERE c.is_active = 1
        ORDER BY c.sort_order ASC, recipe_count DESC, c.id ASC
        LIMIT ?`,
    )
    .all(limit) as unknown as CountryRow[];
  return rows.map((row) => rowToCountryCard(row, locale));
}

function defaultCollectionCards(
  db: DatabaseSync,
  limit: number,
): HomepageCollectionCard[] {
  const rows = db
    .prepare(
      `SELECT id, slug, name, description
         FROM collections
        WHERE is_public = 1
        ORDER BY created_at DESC, id DESC
        LIMIT ?`,
    )
    .all(limit) as unknown as CollectionRow[];
  return rows.map(rowToCollectionCard);
}

function buildModuleView(
  db: DatabaseSync,
  module: HomepageModule,
  locale: LocaleCode,
): HomepageModuleView {
  const limit = moduleLimit(module);
  const title = localized(locale, module.titleEn, module.titleFa).trim();
  const subtitleRaw = localizedOptional(
    locale,
    module.subtitleEn ?? '',
    module.subtitleFa ?? '',
  );
  const subtitle = subtitleRaw === '' ? null : subtitleRaw;

  if (module.items.length > 0) {
    const items: HomepageItem[] = [];
    for (const override of module.items) {
      const item = resolveOverrideItem(
        db,
        override.entityType,
        override.entityRef,
        locale,
      );
      if (item !== undefined) items.push(item);
    }
    return {
      key: module.key,
      kind: module.kind,
      position: module.position,
      title,
      subtitle,
      source: 'override',
      items: Object.freeze(items),
    };
  }

  let items: HomepageItem[];
  switch (module.kind) {
    case 'hero':
    case 'trending':
    case 'new':
    case 'seasonal':
      items = defaultRecipeCards(db, module.kind, limit, locale);
      break;
    case 'featured_cuisines':
      items = defaultCountryCards(db, limit, locale);
      break;
    case 'collections':
      items = defaultCollectionCards(db, limit);
      break;
    case 'search_prompt':
    case 'custom':
      items = [];
      break;
  }
  return {
    key: module.key,
    kind: module.kind,
    position: module.position,
    title,
    subtitle,
    source: items.length === 0 ? 'empty' : 'default',
    items: Object.freeze(items),
  };
}

/* -------------------------------------------------------------------------- */
/* Public entry point                                                         */
/* -------------------------------------------------------------------------- */

/**
 * Assembles the public homepage for `locale` at `now`. Pure with respect to
 * the database handle: it only reads through the repositories.
 */
export function assembleHomepage(
  db: DatabaseSync,
  options: AssembleHomepageOptions = {},
): HomepageAssembly {
  const locale = resolveLocaleCode(options.locale);
  const nowDate = options.now ?? new Date();
  const nowIso = nowDate.toISOString();
  const now = () => nowDate;

  const homeRepo =
    options.homepageRepository ?? new HomepageRepository(db, { now });
  const seoRepo = options.seoRepository ?? new SeoRepository(db, { now });
  const configRepo =
    options.configRepository ?? new AdminConfigRepository(db, { now });

  const siteName =
    options.siteName !== undefined && options.siteName.trim() !== ''
      ? options.siteName.trim()
      : configRepo.getValue<string>('site_name', 'Cookella');

  const activeModules = homeRepo.listActive(nowIso);
  const modules = activeModules.map((module) =>
    buildModuleView(db, module, locale),
  );

  const seo = seoRepo.resolveMetadata({
    pageType: 'homepage',
    locale,
    siteName,
    baseUrl: options.baseUrl,
  });

  return {
    locale,
    direction: getDirection(locale),
    siteName,
    generatedAt: nowIso,
    modules: Object.freeze(modules),
    seo,
  };
}
