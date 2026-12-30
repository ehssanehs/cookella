#!/usr/bin/env node
/**
 * Cookella seed harness.
 *
 * Opens a SQLite database file, applies every pending migration, then upserts
 * a deterministic bilingual sample catalogue (taxonomy, demo accounts, plans,
 * recipes, translations, ingredients, steps, configuration, homepage modules,
 * SEO metadata and food-safety guidance).
 *
 * Every write goes through {@link upsertRow} keyed by a stable natural key
 * (slug, code, e-mail, or a composite such as recipe_id + position). Running
 * the seed any number of times therefore converges on the same rows with the
 * same ids and never creates duplicates.
 *
 * CLI:
 *   node scripts/node-run.mjs scripts/seed.ts [--db <path>] [--dry-run]
 *
 * `--db` defaults to the COOKELLA_DB environment variable, then
 * `data/cookella.db` under the project root. `--dry-run` executes the whole
 * seed inside a transaction, prints the same inserted/updated summary and
 * rolls the data changes back (schema migrations are still applied so a
 * report can be produced against an empty database). The report is printed as
 * JSON on stdout; exit code is 0 on success, 1 on failure, 2 on bad usage.
 *
 * This module uses only Node built-ins and local project modules. It opens no
 * sockets and makes no external requests.
 */
import { mkdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { runMigrations } from '../src/lib/db/migrator.ts';

/* -------------------------------------------------------------------------- */
/* Defaults                                                                   */
/* -------------------------------------------------------------------------- */

/** Project root, derived from this file's location (`<root>/scripts/`). */
export const PROJECT_ROOT = fileURLToPath(new URL('../', import.meta.url));

/** Default database file seeded by the CLI. */
export const DEFAULT_DB_PATH = path.join(PROJECT_ROOT, 'data', 'cookella.db');

/** Stable demo password for seeded non-admin accounts (documented in README). */
export const DEMO_PASSWORD = 'CookellaDemo!2026';

/** Stable demo password for the seeded super admin account. */
export const ADMIN_PASSWORD = 'CookellaAdmin!2026';

/** Pre-computed scrypt hashes so reseeding never changes stored user rows. */
export const DEMO_PASSWORD_HASH =
  'scrypt$N=16384,r=8,p=1,l=64$OxCvscJ18ZUt8gpgPfbTWA$VGCv6kXH7KBwoTtwhxk0Q4jdhOjeMNCl8hCor2Sv9CRvrJ2ssr18A4fenbS_l-kehscat9zLmk-fuE4_ezsjCQ';
export const ADMIN_PASSWORD_HASH =
  'scrypt$N=16384,r=8,p=1,l=64$WPqNKvMs7fUfs51hjqe7qQ$i2whwthSCfIIIPF7n7QVQuTxjzkNkJDCWYtmhkLQAG7SJV4JfVYoi4UYW4hvbsmGA-hPfIA2k7Nenipjtl15PQ';

/** Fixed editorial timestamp used for translation review records. */
export const TRANSLATION_REVIEWED_AT = '2026-01-10T12:00:00.000Z';

/** Every table that the seed writes to, in insertion order. */
export const SEEDED_TABLES = [
  'countries',
  'regions',
  'categories',
  'tags',
  'users',
  'plans',
  'plan_prices',
  'entitlements',
  'coupons',
  'config',
  'homepage_modules',
  'food_safety_content',
  'seo_metadata',
  'recipes',
  'recipe_translations',
  'ingredients',
  'steps',
  'recipe_tags',
] as const;

export type SeededTable = (typeof SEEDED_TABLES)[number];

/* -------------------------------------------------------------------------- */
/* Types                                                                      */
/* -------------------------------------------------------------------------- */

export type SqlValue = string | number | null;

export type UpsertStatus = 'inserted' | 'updated' | 'unchanged';

export interface UpsertResult {
  /** Row id when the table has an `id` column, otherwise null. */
  readonly id: number | null;
  readonly status: UpsertStatus;
}

export interface EntitySummary {
  readonly entity: string;
  readonly table: string;
  readonly inserted: number;
  readonly updated: number;
  readonly unchanged: number;
  readonly total: number;
}

export interface SeedSummary {
  readonly entities: readonly EntitySummary[];
  readonly totals: {
    readonly inserted: number;
    readonly updated: number;
    readonly unchanged: number;
    readonly total: number;
  };
}

export interface SeedOptions {
  /** Target database file. Defaults to COOKELLA_DB or data/cookella.db. */
  readonly dbPath?: string;
  /** Execute the seed and roll the data back after reporting. */
  readonly dryRun?: boolean;
  /** Override the migrations directory (used by tests). */
  readonly migrationsDir?: string;
  /** Clock forwarded to the migration runner. */
  readonly now?: () => Date;
}

export interface SeedRunResult {
  readonly database: string;
  readonly dryRun: boolean;
  readonly migrations: {
    readonly applied: readonly string[];
    readonly skipped: readonly string[];
  };
  readonly seed: SeedSummary;
  readonly entities: readonly EntitySummary[];
  readonly totals: SeedSummary['totals'];
}

/* -------------------------------------------------------------------------- */
/* Upsert helpers                                                             */
/* -------------------------------------------------------------------------- */

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

function assertIdentifier(value: string, kind: string): string {
  if (!IDENTIFIER.test(value)) {
    throw new Error(`Invalid SQL ${kind}: ${JSON.stringify(value)}`);
  }
  return value;
}

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name: unknown;
  }>;
  return new Set(rows.map((row) => String(row.name)));
}

function valuesEqual(stored: unknown, wanted: SqlValue): boolean {
  if (wanted === null) return stored === null || stored === undefined;
  if (typeof wanted === 'number') {
    return typeof stored === 'number' && stored === wanted;
  }
  return typeof stored === 'string' && stored === wanted;
}

function assertValues(values: Record<string, SqlValue>, context: string): void {
  for (const [column, value] of Object.entries(values)) {
    const ok =
      value === null ||
      typeof value === 'string' ||
      (typeof value === 'number' && Number.isFinite(value));
    if (!ok) {
      throw new Error(
        `Invalid value for ${context}.${column}: expected string, finite number or null`,
      );
    }
  }
}

/**
 * Inserts a row or updates the existing row that matches the natural key.
 *
 * - No matching row: INSERT, status `inserted`.
 * - Matching row with different column values: UPDATE by primary key, status
 *   `updated`. The row id is preserved and no duplicate is created.
 * - Matching row whose values already equal the payload: no statement runs,
 *   status `unchanged`.
 *
 * Table and column names are validated as plain SQL identifiers and checked
 * against `PRAGMA table_info`; every value is bound as a statement parameter.
 */
export function upsertRow(
  db: DatabaseSync,
  table: string,
  key: Record<string, SqlValue>,
  data: Record<string, SqlValue>,
): UpsertResult {
  const safeTable = assertIdentifier(table, 'table name');
  const columns = tableColumns(db, safeTable);
  if (columns.size === 0) {
    throw new Error(`Unknown table for upsert: ${safeTable}`);
  }

  const keyColumns = Object.keys(key);
  if (keyColumns.length === 0) {
    throw new Error(`upsertRow requires at least one key column for ${safeTable}`);
  }
  for (const column of [...keyColumns, ...Object.keys(data)]) {
    assertIdentifier(column, 'column name');
    if (!columns.has(column)) {
      throw new Error(`Unknown column ${safeTable}.${column}`);
    }
  }
  for (const column of Object.keys(data)) {
    if (keyColumns.includes(column)) {
      throw new Error(
        `Column ${safeTable}.${column} appears in both key and data`,
      );
    }
  }
  assertValues(key, safeTable);
  assertValues(data, safeTable);

  const where = keyColumns.map((column) => `${column} = ?`).join(' AND ');
  const keyValues = keyColumns.map((column) => key[column] as SqlValue);
  const existing = db
    .prepare(`SELECT * FROM ${safeTable} WHERE ${where} LIMIT 1`)
    .get(...keyValues) as Record<string, unknown> | undefined;

  if (existing === undefined) {
    const insertColumns = [...keyColumns, ...Object.keys(data)];
    const insertValues: SqlValue[] = [...keyValues, ...Object.values(data)];
    const placeholders = insertColumns.map(() => '?').join(', ');
    const info = db
      .prepare(
        `INSERT INTO ${safeTable} (${insertColumns.join(', ')}) VALUES (${placeholders})`,
      )
      .run(...insertValues);
    const hasId = columns.has('id');
    return {
      id: hasId ? Number(info.lastInsertRowid) : null,
      status: 'inserted',
    };
  }

  const changed = Object.keys(data).filter(
    (column) => !valuesEqual(existing[column], data[column] as SqlValue),
  );
  const existingId =
    columns.has('id') && existing.id !== undefined && existing.id !== null
      ? Number(existing.id)
      : null;

  if (changed.length === 0) {
    return { id: existingId, status: 'unchanged' };
  }

  const assignments = changed.map((column) => `${column} = ?`).join(', ');
  const updateValues: SqlValue[] = changed.map(
    (column) => data[column] as SqlValue,
  );
  db.prepare(
    `UPDATE ${safeTable} SET ${assignments} WHERE ${where}`,
  ).run(...updateValues, ...keyValues);

  return { id: existingId, status: 'updated' };
}

/** Upserts a row keyed by its unique `slug` column. */
export function upsertBySlug(
  db: DatabaseSync,
  table: string,
  slug: string,
  data: Record<string, SqlValue>,
): UpsertResult {
  return upsertRow(db, table, { slug }, data);
}

/** Upserts a row keyed by its unique `code` column. */
export function upsertByCode(
  db: DatabaseSync,
  table: string,
  code: string,
  data: Record<string, SqlValue>,
): UpsertResult {
  return upsertRow(db, table, { code }, data);
}

/** Upserts a row keyed by a single unique column such as `email` or `key`. */
export function upsertByKey(
  db: DatabaseSync,
  table: string,
  keyColumn: string,
  keyValue: SqlValue,
  data: Record<string, SqlValue>,
): UpsertResult {
  return upsertRow(db, table, { [keyColumn]: keyValue }, data);
}

/* -------------------------------------------------------------------------- */
/* Count recorder                                                             */
/* -------------------------------------------------------------------------- */

interface MutableCounts {
  entity: string;
  table: string;
  inserted: number;
  updated: number;
  unchanged: number;
}

class SeedRecorder {
  private readonly order: string[] = [];
  private readonly byEntity = new Map<string, MutableCounts>();

  record(entity: SeededTable, result: UpsertResult): void {
    this.recordStatus(entity, result.status);
  }

  recordStatus(entity: SeededTable, status: UpsertStatus): void {
    let entry = this.byEntity.get(entity);
    if (entry === undefined) {
      entry = { entity, table: entity, inserted: 0, updated: 0, unchanged: 0 };
      this.byEntity.set(entity, entry);
      this.order.push(entity);
    }
    entry[status] += 1;
  }

  summary(): SeedSummary {
    const entities: EntitySummary[] = this.order.map((entity) => {
      const entry = this.byEntity.get(entity)!;
      return {
        entity: entry.entity,
        table: entry.table,
        inserted: entry.inserted,
        updated: entry.updated,
        unchanged: entry.unchanged,
        total: entry.inserted + entry.updated + entry.unchanged,
      };
    });
    const totals = entities.reduce(
      (acc, entry) => ({
        inserted: acc.inserted + entry.inserted,
        updated: acc.updated + entry.updated,
        unchanged: acc.unchanged + entry.unchanged,
        total: acc.total + entry.total,
      }),
      { inserted: 0, updated: 0, unchanged: 0, total: 0 },
    );
    return { entities, totals };
  }
}

/* -------------------------------------------------------------------------- */
/* Seed catalogue: taxonomy                                                  */
/* -------------------------------------------------------------------------- */

interface CountrySeed {
  code: string;
  slug: string;
  name_en: string;
  name_fa: string;
  native_name: string;
  description_en: string;
  description_fa: string;
  flag_emoji: string;
  sort_order: number;
}

const COUNTRIES: readonly CountrySeed[] = [
  {
    code: 'IR',
    slug: 'iran',
    name_en: 'Iran',
    name_fa: 'ایران',
    native_name: 'ایران',
    description_en: 'One of the world’s oldest cuisines, balancing herbs, rice, stews and sour dried limes.',
    description_fa: 'یکی از کهن‌ترین آشپزی‌های جهان با تعادلی از سبزی‌ها، برنج، خورش‌ها و لیمو عمانی.',
    flag_emoji: '🇮🇷',
    sort_order: 1,
  },
  {
    code: 'IT',
    slug: 'italy',
    name_en: 'Italy',
    name_fa: 'ایتالیا',
    native_name: 'Italia',
    description_en: 'Regional cooking built on olive oil, pasta, tomatoes and seasonal produce.',
    description_fa: 'آشپزی منطقه‌ای بر پایه روغن زیتون، پاستا، گوجه‌فرنگی و محصولات فصلی.',
    flag_emoji: '🇮🇹',
    sort_order: 2,
  },
  {
    code: 'MX',
    slug: 'mexico',
    name_en: 'Mexico',
    name_fa: 'مکزیک',
    native_name: 'México',
    description_en: 'Bold flavours of chillies, lime, corn and avocado rooted in Indigenous and Spanish traditions.',
    description_fa: 'طعم‌های پرقدرت فلفل، لیموترش، ذرت و آووکادو که ریشه در سنت‌های بومی و اسپانیایی دارد.',
    flag_emoji: '🇲🇽',
    sort_order: 3,
  },
  {
    code: 'IN',
    slug: 'india',
    name_en: 'India',
    name_fa: 'هند',
    native_name: 'India',
    description_en: 'Spice-forward regional cuisines where masalas are layered and ground fresh.',
    description_fa: 'آشپزی‌های منطقه‌ای ادویه‌محور که در آن ماسالاها لایه‌لایه و تازه آسیاب می‌شوند.',
    flag_emoji: '🇮🇳',
    sort_order: 4,
  },
  {
    code: 'JP',
    slug: 'japan',
    name_en: 'Japan',
    name_fa: 'ژاپن',
    native_name: '日本',
    description_en: 'Seasonal cooking centred on umami, rice, fermented seasonings and precise technique.',
    description_fa: 'آشپزی فصلی با محوریت اومامی، برنج، چاشنی‌های تخمیری و فنون دقیق.',
    flag_emoji: '🇯🇵',
    sort_order: 5,
  },
  {
    code: 'TR',
    slug: 'turkey',
    name_en: 'Turkey',
    name_fa: 'ترکیه',
    native_name: 'Türkiye',
    description_en: 'A crossroads cuisine of grilled meats, vegetables, breads and syrup-soaked pastries.',
    description_fa: 'آشپزی چهارراهی از گوشت‌های کبابی، سبزیجات، نان‌ها و شیرینی‌های شربتی.',
    flag_emoji: '🇹🇷',
    sort_order: 6,
  },
];

interface RegionSeed {
  countryCode: string;
  slug: string;
  name_en: string;
  name_fa: string;
  description_en: string;
  description_fa: string;
  sort_order: number;
}

const REGIONS: readonly RegionSeed[] = [
  { countryCode: 'IR', slug: 'gilan', name_en: 'Gilan', name_fa: 'گیلان', description_en: 'Lush Caspian province known for herb-heavy and sour dishes.', description_fa: 'استان سرسبز کرانه خزر، شناخته‌شده با غذاهای سبزی‌دار و ترش.', sort_order: 1 },
  { countryCode: 'IR', slug: 'tehran', name_en: 'Tehran', name_fa: 'تهران', description_en: 'Capital city where every regional Persian dish meets.', description_fa: 'پایتخت، جای تلاقی همه غذاهای منطقه‌ای ایران.', sort_order: 2 },
  { countryCode: 'IR', slug: 'isfahan', name_en: 'Isfahan', name_fa: 'اصفهان', description_en: 'Home of refined stews and sweet saffron desserts.', description_fa: 'خاستگاه خورش‌های ظریف و دسرهای زعفرانی شیرین.', sort_order: 3 },
  { countryCode: 'IR', slug: 'fars', name_en: 'Fars', name_fa: 'فارس', description_en: 'Southern region with aromatic herb stews and citrus.', description_fa: 'منطقه جنوبی با خورش‌های معطر سبزی و مرکبات.', sort_order: 4 },
  { countryCode: 'IT', slug: 'campania', name_en: 'Campania', name_fa: 'کامپانیا', description_en: 'Naples and the Amalfi Coast, birthplace of pizza.', description_fa: 'ناپل و ساحل آمالفی، زادگاه پیتزا.', sort_order: 1 },
  { countryCode: 'IT', slug: 'lazio', name_en: 'Lazio', name_fa: 'لاتسیو', description_en: 'Rome and its surrounding countryside, home of carbonara.', description_fa: 'رم و حومه آن، خاستگاه کاربونارا.', sort_order: 2 },
  { countryCode: 'IT', slug: 'sicily', name_en: 'Sicily', name_fa: 'سیسیل', description_en: 'Island cuisine blending Arab, Greek and Italian influences.', description_fa: 'آشپزی جزیره‌ای با تأثیر عربی، یونانی و ایتالیایی.', sort_order: 3 },
  { countryCode: 'MX', slug: 'jalisco', name_en: 'Jalisco', name_fa: 'خالیسکو', description_en: 'Western state associated with tequila and hearty stews.', description_fa: 'ایالت غربی مرتبط با تکیلا و خورش‌های سیرکننده.', sort_order: 1 },
  { countryCode: 'MX', slug: 'oaxaca', name_en: 'Oaxaca', name_fa: 'اوآخاکا', description_en: 'Southern highlands famous for moles and chillies.', description_fa: 'ارتفاعات جنوبی مشهور به خوراک‌های مول و فلفل‌ها.', sort_order: 2 },
  { countryCode: 'IN', slug: 'punjab', name_en: 'Punjab', name_fa: 'پنجاب', description_en: 'Northern region known for wheat breads, dairy and tandoor cooking.', description_fa: 'منطقه شمالی شناخته‌شده با نان‌های گندمی، لبنیات و پخت در تنور.', sort_order: 1 },
  { countryCode: 'IN', slug: 'kerala', name_en: 'Kerala', name_fa: 'کرالا', description_en: 'Tropical south famous for coconut, curry leaves and fish.', description_fa: 'جنوب گرمسیری مشهور به نارگیل، برگ کاری و ماهی.', sort_order: 2 },
  { countryCode: 'JP', slug: 'kansai', name_en: 'Kansai', name_fa: 'کانسای', description_en: 'Kyoto and Osaka, heartland of refined Japanese home cooking.', description_fa: 'کیوتو و اوساکا، قلب آشپزی خانگی ظریف ژاپنی.', sort_order: 1 },
  { countryCode: 'JP', slug: 'hokkaido', name_en: 'Hokkaido', name_fa: 'هوکایدو', description_en: 'Northern island celebrated for dairy, seafood and miso ramen.', description_fa: 'جزیره شمالی مشهور به لبنیات، غذای دریایی و رامن میسو.', sort_order: 2 },
  { countryCode: 'TR', slug: 'gaziantep', name_en: 'Gaziantep', name_fa: 'غازی‌عنتاب', description_en: 'Southeastern city renowned for baklava and pistachios.', description_fa: 'شهر جنوب شرقی مشهور به باقلوا و پسته.', sort_order: 1 },
  { countryCode: 'TR', slug: 'istanbul', name_en: 'Istanbul', name_fa: 'استانبول', description_en: 'Bridge city where Ottoman palace cooking meets street food.', description_fa: 'شهر پل، جای تلاقی آشپزی کاخ عثمانی و غذای خیابانی.', sort_order: 2 },
];

interface CategorySeed {
  slug: string;
  name_en: string;
  name_fa: string;
  description_en: string;
  description_fa: string;
  icon: string;
  sort_order: number;
}

const CATEGORIES: readonly CategorySeed[] = [
  { slug: 'breakfast', name_en: 'Breakfast', name_fa: 'صبحانه', description_en: 'Gentle morning dishes to start the day.', description_fa: 'غذاهای سبک صبحگاهی برای شروع روز.', icon: 'sunrise', sort_order: 1 },
  { slug: 'appetizers', name_en: 'Appetizers', name_fa: 'پیش‌غذا', description_en: 'Small plates and dips to open a meal.', description_fa: 'پیش‌غذاها و دیپ‌های کوچک برای آغاز وعده.', icon: 'bowl', sort_order: 2 },
  { slug: 'main-courses', name_en: 'Main Courses', name_fa: 'غذای اصلی', description_en: 'Hearty centrepieces for lunch and dinner.', description_fa: 'غذاهای اصلی و سیرکننده برای ناهار و شام.', icon: 'plate', sort_order: 3 },
  { slug: 'soups', name_en: 'Soups', name_fa: 'سوپ‌ها', description_en: 'Comforting bowls, brothy or creamy.', description_fa: 'کاسه‌های دلچسب، آبکی یا خامه‌ای.', icon: 'soup', sort_order: 4 },
  { slug: 'salads', name_en: 'Salads', name_fa: 'سالادها', description_en: 'Fresh vegetable dishes and dressings.', description_fa: 'غذاهای تازه سبزیجات و سس‌ها.', icon: 'salad', sort_order: 5 },
  { slug: 'sides', name_en: 'Side Dishes', name_fa: 'مخلفات', description_en: 'Rice, breads and accompaniments.', description_fa: 'برنج، نان و همراه‌های غذا.', icon: 'rice', sort_order: 6 },
  { slug: 'breads', name_en: 'Breads', name_fa: 'نان‌ها', description_en: 'Baked and flat breads from around the world.', description_fa: 'نان‌های پخته و تخت از سراسر جهان.', icon: 'bread', sort_order: 7 },
  { slug: 'desserts', name_en: 'Desserts', name_fa: 'دسرها', description_en: 'Sweet endings and celebration pastries.', description_fa: 'پایان‌های شیرین و شیرینی‌های جشن.', icon: 'cake', sort_order: 8 },
  { slug: 'drinks', name_en: 'Drinks', name_fa: 'نوشیدنی‌ها', description_en: 'Hot and cold beverages.', description_fa: 'نوشیدنی‌های گرم و سرد.', icon: 'cup', sort_order: 9 },
];

interface TagSeed {
  slug: string;
  name_en: string;
  name_fa: string;
  kind: 'general' | 'dietary' | 'technique' | 'season' | 'occasion';
}

const TAGS: readonly TagSeed[] = [
  { slug: 'vegetarian', name_en: 'Vegetarian', name_fa: 'گیاهی', kind: 'dietary' },
  { slug: 'vegan', name_en: 'Vegan', name_fa: 'وگان', kind: 'dietary' },
  { slug: 'gluten-free', name_en: 'Gluten-free', name_fa: 'بدون گلوتن', kind: 'dietary' },
  { slug: 'dairy-free', name_en: 'Dairy-free', name_fa: 'بدون لبنیات', kind: 'dietary' },
  { slug: 'quick', name_en: 'Quick', name_fa: 'سریع', kind: 'general' },
  { slug: 'traditional', name_en: 'Traditional', name_fa: 'سنتی', kind: 'general' },
  { slug: 'holiday', name_en: 'Holiday', name_fa: 'مناسب تعطیلات', kind: 'occasion' },
  { slug: 'spicy', name_en: 'Spicy', name_fa: 'تند', kind: 'general' },
  { slug: 'kid-friendly', name_en: 'Kid-friendly', name_fa: 'کودک‌پسند', kind: 'general' },
  { slug: 'seasonal', name_en: 'Seasonal', name_fa: 'فصلی', kind: 'season' },
  { slug: 'high-protein', name_en: 'High-protein', name_fa: 'پروتئین بالا', kind: 'dietary' },
  { slug: 'one-pot', name_en: 'One-pot', name_fa: 'تک‌قابلمه', kind: 'technique' },
];

/* -------------------------------------------------------------------------- */
/* Seed catalogue: accounts, plans and configuration                         */
/* -------------------------------------------------------------------------- */

interface UserSeed {
  email: string;
  display_name: string;
  role: 'user' | 'creator' | 'support' | 'translator' | 'moderator' | 'editor' | 'content_admin' | 'creator_manager' | 'super_admin';
  preferred_language: 'en' | 'fa';
  password_hash: string;
  email_verified_at: string | null;
}

const EDITORIAL_VERIFIED_AT = '2026-01-05T09:00:00.000Z';

const USERS: readonly UserSeed[] = [
  { email: 'admin@cookella.example', display_name: 'Cookella Admin', role: 'super_admin', preferred_language: 'en', password_hash: ADMIN_PASSWORD_HASH, email_verified_at: EDITORIAL_VERIFIED_AT },
  { email: 'editor@cookella.example', display_name: 'Cookella Editor', role: 'editor', preferred_language: 'en', password_hash: DEMO_PASSWORD_HASH, email_verified_at: EDITORIAL_VERIFIED_AT },
  { email: 'moderator@cookella.example', display_name: 'Cookella Moderator', role: 'moderator', preferred_language: 'en', password_hash: DEMO_PASSWORD_HASH, email_verified_at: EDITORIAL_VERIFIED_AT },
  { email: 'translator@cookella.example', display_name: 'Cookella Translator', role: 'translator', preferred_language: 'fa', password_hash: DEMO_PASSWORD_HASH, email_verified_at: EDITORIAL_VERIFIED_AT },
  { email: 'demo@cookella.example', display_name: 'Demo Cook', role: 'user', preferred_language: 'en', password_hash: DEMO_PASSWORD_HASH, email_verified_at: EDITORIAL_VERIFIED_AT },
  { email: 'chef@cookella.example', display_name: 'Chef Sara', role: 'creator', preferred_language: 'fa', password_hash: DEMO_PASSWORD_HASH, email_verified_at: EDITORIAL_VERIFIED_AT },
];

interface PlanSeed {
  code: string;
  name_en: string;
  name_fa: string;
  description_en: string;
  description_fa: string;
  tier: 'free' | 'premium';
  features: string[];
  trial_days: number;
  sort_order: number;
}

/** Currency every static exchange rate is expressed against. */
export const BASE_CURRENCY = 'USD';

/**
 * Static exchange rates relative to {@link BASE_CURRENCY}: 1 base unit equals
 * `rate` units of the target currency. Stored in `config` under
 * `exchange_rates`; no live rate lookup is ever performed.
 */
export const STATIC_EXCHANGE_RATES: Readonly<Record<string, number>> = {
  USD: 1,
  EUR: 0.9,
  GBP: 0.8,
  IRR: 59000000,
};

export const PLANS: readonly PlanSeed[] = [
  {
    code: 'free',
    name_en: 'Free',
    name_fa: 'رایگان',
    description_en: 'Browse every public recipe, save favourites and build shopping lists.',
    description_fa: 'مرور همه دستورپخت‌های عمومی، ذخیره علاقه‌مندی‌ها و ساخت فهرست خرید.',
    tier: 'free',
    features: ['browse_recipes', 'favorites', 'shopping_lists', 'limited_ai'],
    trial_days: 0,
    sort_order: 1,
  },
  {
    code: 'premium_monthly',
    name_en: 'Premium Monthly',
    name_fa: 'ویژه ماهانه',
    description_en: 'Premium recipes, AI cooking tools, meal plans and offline cooking mode, billed monthly.',
    description_fa: 'دستورپخت‌های ویژه، ابزارهای آشپزی هوش مصنوعی، برنامه غذایی و حالت آفلاین آشپزی، با صورت‌حساب ماهانه.',
    tier: 'premium',
    features: ['browse_recipes', 'favorites', 'shopping_lists', 'premium_recipes', 'ai_tools', 'meal_plans', 'offline_cooking'],
    trial_days: 14,
    sort_order: 2,
  },
  {
    code: 'premium_annual',
    name_en: 'Premium Annual',
    name_fa: 'ویژه سالانه',
    description_en: 'Everything in Premium Monthly, billed once a year at a lower effective monthly price.',
    description_fa: 'همه امکانات ویژه ماهانه، با صورت‌حساب سالانه و قیمت مؤثر ماهانه کمتر.',
    tier: 'premium',
    features: ['browse_recipes', 'favorites', 'shopping_lists', 'premium_recipes', 'ai_tools', 'meal_plans', 'offline_cooking'],
    trial_days: 14,
    sort_order: 3,
  },
];

interface PlanPriceSeed {
  planCode: string;
  currency: string;
  interval: 'monthly' | 'annual';
  amount_cents: number;
  country_code: string;
}

export const PLAN_PRICES: readonly PlanPriceSeed[] = [
  { planCode: 'free', currency: 'USD', interval: 'monthly', amount_cents: 0, country_code: '*' },
  { planCode: 'free', currency: 'USD', interval: 'annual', amount_cents: 0, country_code: '*' },
  { planCode: 'premium_monthly', currency: 'USD', interval: 'monthly', amount_cents: 999, country_code: '*' },
  { planCode: 'premium_monthly', currency: 'EUR', interval: 'monthly', amount_cents: 899, country_code: '*' },
  { planCode: 'premium_monthly', currency: 'GBP', interval: 'monthly', amount_cents: 799, country_code: '*' },
  { planCode: 'premium_monthly', currency: 'IRR', interval: 'monthly', amount_cents: 590000000, country_code: 'IR' },
  { planCode: 'premium_annual', currency: 'USD', interval: 'annual', amount_cents: 9990, country_code: '*' },
  { planCode: 'premium_annual', currency: 'EUR', interval: 'annual', amount_cents: 8990, country_code: '*' },
  { planCode: 'premium_annual', currency: 'GBP', interval: 'annual', amount_cents: 7990, country_code: '*' },
  { planCode: 'premium_annual', currency: 'IRR', interval: 'annual', amount_cents: 5900000000, country_code: 'IR' },
];

export interface EntitlementSeed {
  feature: string;
  is_enabled: 0 | 1;
  limit_value: number | null;
}

/** Free tier: public catalogue plus small, hard-capped AI allowances. */
export const FREE_ENTITLEMENTS: readonly EntitlementSeed[] = [
  { feature: 'premium_recipes', is_enabled: 0, limit_value: 0 },
  { feature: 'ai_assistant', is_enabled: 1, limit_value: 5 },
  { feature: 'recipe_generation', is_enabled: 0, limit_value: 0 },
  { feature: 'ingredient_substitution', is_enabled: 1, limit_value: 3 },
  { feature: 'meal_planning', is_enabled: 0, limit_value: 0 },
  { feature: 'image_recognition', is_enabled: 0, limit_value: 0 },
  { feature: 'shopping_lists', is_enabled: 1, limit_value: null },
  { feature: 'offline_cooking', is_enabled: 1, limit_value: null },
];

/**
 * Premium tiers: premium recipe access and every AI tool enabled, each AI
 * feature carrying an explicit numeric quota (limit_value is the maximum
 * requests per quota period; null would mean uncapped).
 */
export const PREMIUM_ENTITLEMENTS: readonly EntitlementSeed[] = [
  { feature: 'premium_recipes', is_enabled: 1, limit_value: null },
  { feature: 'ai_assistant', is_enabled: 1, limit_value: 100 },
  { feature: 'recipe_generation', is_enabled: 1, limit_value: 30 },
  { feature: 'ingredient_substitution', is_enabled: 1, limit_value: 50 },
  { feature: 'meal_planning', is_enabled: 1, limit_value: 20 },
  { feature: 'image_recognition', is_enabled: 1, limit_value: 20 },
  { feature: 'shopping_lists', is_enabled: 1, limit_value: null },
  { feature: 'offline_cooking', is_enabled: 1, limit_value: null },
];

export const PLAN_ENTITLEMENTS: Readonly<Record<string, readonly EntitlementSeed[]>> = {
  free: FREE_ENTITLEMENTS,
  premium_monthly: PREMIUM_ENTITLEMENTS,
  premium_annual: PREMIUM_ENTITLEMENTS,
};

/** Features whose entitlement rows represent AI tools with a quota limit. */
export const AI_QUOTA_FEATURES = [
  'ai_assistant',
  'recipe_generation',
  'ingredient_substitution',
  'meal_planning',
  'image_recognition',
] as const;

export interface CouponSeed {
  code: string;
  description: string;
  discount_type: 'percent' | 'fixed';
  discount_value: number;
  /** Restrict a fixed discount to one currency; null applies to any currency. */
  currency: string | null;
  max_redemptions: number | null;
  per_user_limit: number;
  min_amount_cents: number;
  /** Plan code the coupon applies to, or null for every plan. */
  applies_to_plan_code: string | null;
  starts_at: string;
  expires_at: string;
  is_active: 0 | 1;
  created_by_email: string | null;
}

/**
 * Coupon fixtures. Validity windows are fixed UTC timestamps: the first three
 * codes are open at any clock date after 2026-01-01 and before 2036, while
 * EXPIRED25 closed at the end of 2025 and therefore demonstrates an expired
 * promotion (still enabled, but outside its window).
 */
export const COUPONS: readonly CouponSeed[] = [
  {
    code: 'WELCOME20',
    description: '20% off the first premium subscription.',
    discount_type: 'percent',
    discount_value: 20,
    currency: null,
    max_redemptions: 1000,
    per_user_limit: 1,
    min_amount_cents: 0,
    applies_to_plan_code: null,
    starts_at: '2026-01-01T00:00:00.000Z',
    expires_at: '2035-12-31T23:59:59.000Z',
    is_active: 1,
    created_by_email: 'admin@cookella.example',
  },
  {
    code: 'ANNUAL30',
    description: '30% off the annual premium plan.',
    discount_type: 'percent',
    discount_value: 30,
    currency: null,
    max_redemptions: 500,
    per_user_limit: 1,
    min_amount_cents: 0,
    applies_to_plan_code: 'premium_annual',
    starts_at: '2026-01-01T00:00:00.000Z',
    expires_at: '2035-12-31T23:59:59.000Z',
    is_active: 1,
    created_by_email: 'admin@cookella.example',
  },
  {
    code: 'SAVE5',
    description: 'Fixed 5 USD off a monthly premium subscription.',
    discount_type: 'fixed',
    discount_value: 500,
    currency: 'USD',
    max_redemptions: 250,
    per_user_limit: 1,
    min_amount_cents: 999,
    applies_to_plan_code: 'premium_monthly',
    starts_at: '2026-01-01T00:00:00.000Z',
    expires_at: '2035-12-31T23:59:59.000Z',
    is_active: 1,
    created_by_email: 'admin@cookella.example',
  },
  {
    code: 'EXPIRED25',
    description: 'Expired launch offer: 25% off any premium plan.',
    discount_type: 'percent',
    discount_value: 25,
    currency: null,
    max_redemptions: 100,
    per_user_limit: 1,
    min_amount_cents: 0,
    applies_to_plan_code: null,
    starts_at: '2025-01-01T00:00:00.000Z',
    expires_at: '2025-12-31T23:59:59.000Z',
    is_active: 1,
    created_by_email: 'admin@cookella.example',
  },
];

interface ConfigSeed {
  key: string;
  value: string;
  value_type: 'string' | 'number' | 'boolean' | 'json';
  category: string;
  description: string;
  is_public: 0 | 1;
}

const CONFIG: readonly ConfigSeed[] = [
  { key: 'site_name', value: 'Cookella', value_type: 'string', category: 'general', description: 'Public product name.', is_public: 1 },
  { key: 'default_locale', value: 'en', value_type: 'string', category: 'i18n', description: 'Locale used when no preference is known.', is_public: 1 },
  { key: 'supported_locales', value: '["en","fa"]', value_type: 'json', category: 'i18n', description: 'Locales with complete UI dictionaries.', is_public: 1 },
  { key: 'default_currency', value: 'USD', value_type: 'string', category: 'billing', description: 'Fallback currency for new subscriptions.', is_public: 1 },
  { key: 'base_currency', value: BASE_CURRENCY, value_type: 'string', category: 'billing', description: 'Currency all static exchange rates and plan prices are expressed against.', is_public: 1 },
  { key: 'supported_currencies', value: JSON.stringify(Object.keys(STATIC_EXCHANGE_RATES)), value_type: 'json', category: 'billing', description: 'Currencies with seeded prices and static exchange rates.', is_public: 1 },
  { key: 'exchange_rates', value: JSON.stringify(STATIC_EXCHANGE_RATES), value_type: 'json', category: 'billing', description: 'Static exchange rates: 1 base currency unit equals this many units of each currency.', is_public: 1 },
  { key: 'ai_provider', value: 'local', value_type: 'string', category: 'ai', description: 'Active AI adapter implementation; only the deterministic local provider ships offline.', is_public: 0 },
  { key: 'ai_model', value: 'local-deterministic', value_type: 'string', category: 'ai', description: 'Model identifier reported in AI job records.', is_public: 0 },
  { key: 'ai_enabled', value: 'true', value_type: 'boolean', category: 'ai', description: 'Master switch for AI cooking tools.', is_public: 1 },
  { key: 'ai_free_daily_limit', value: '5', value_type: 'number', category: 'ai', description: 'Daily AI requests allowed on the free plan.', is_public: 1 },
  { key: 'ai_premium_daily_limit', value: '100', value_type: 'number', category: 'ai', description: 'Daily AI requests allowed on the premium plan.', is_public: 1 },
  { key: 'ai_default_max_attempts', value: '3', value_type: 'number', category: 'ai', description: 'Default retry attempts for a failed AI generation job.', is_public: 0 },
  { key: 'ai_assistant_enabled', value: 'true', value_type: 'boolean', category: 'ai', description: 'Feature switch for the AI cooking assistant.', is_public: 1 },
  { key: 'ai_recipe_generation_enabled', value: 'true', value_type: 'boolean', category: 'ai', description: 'Feature switch for AI recipe generation.', is_public: 1 },
  { key: 'ai_substitution_enabled', value: 'true', value_type: 'boolean', category: 'ai', description: 'Feature switch for AI ingredient substitution.', is_public: 1 },
  { key: 'ai_meal_planning_enabled', value: 'true', value_type: 'boolean', category: 'ai', description: 'Feature switch for AI meal planning.', is_public: 1 },
  { key: 'ai_image_recognition_enabled', value: 'true', value_type: 'boolean', category: 'ai', description: 'Feature switch for image-based ingredient recognition.', is_public: 1 },
  { key: 'registration_enabled', value: 'true', value_type: 'boolean', category: 'access', description: 'Allow new account registration.', is_public: 1 },
  { key: 'submissions_enabled', value: 'true', value_type: 'boolean', category: 'access', description: 'Allow user recipe submissions.', is_public: 1 },
  { key: 'guest_browsing_enabled', value: 'true', value_type: 'boolean', category: 'access', description: 'Allow anonymous visitors to browse recipes.', is_public: 1 },
  { key: 'access_blocked_countries', value: '[]', value_type: 'json', category: 'access', description: 'ISO 3166-1 alpha-2 country codes restricted from access.', is_public: 0 },
  { key: 'recipe_validation_enabled', value: 'true', value_type: 'boolean', category: 'quality', description: 'Run editorial validation before a recipe can be published.', is_public: 0 },
  { key: 'hreflang_enabled', value: 'true', value_type: 'boolean', category: 'seo', description: 'Emit hreflang alternates for both locales.', is_public: 1 },
  { key: 'maintenance_mode', value: 'false', value_type: 'boolean', category: 'general', description: 'When true, public pages show a maintenance notice.', is_public: 0 },
];

interface HomepageModuleSeed {
  key: string;
  kind: 'hero' | 'featured_cuisines' | 'trending' | 'new' | 'seasonal' | 'collections' | 'search_prompt' | 'custom';
  title_en: string;
  title_fa: string;
  subtitle_en: string;
  subtitle_fa: string;
  position: number;
  is_active: 0 | 1;
  config: string;
}

const HOMEPAGE_MODULES: readonly HomepageModuleSeed[] = [
  { key: 'hero', kind: 'hero', title_en: 'Cook with confidence', title_fa: 'با اطمینان بپزید', subtitle_en: 'Recipes, step-by-step tutorials and shopping lists from kitchens around the world.', subtitle_fa: 'دستورپخت‌ها، آموزش‌های گام‌به‌گام و فهرست خرید از آشپزخانه‌های سراسر جهان.', position: 1, is_active: 1, config: '{}' },
  { key: 'featured-cuisines', kind: 'featured_cuisines', title_en: 'Featured cuisines', title_fa: 'آشپزی‌های برگزیده', subtitle_en: 'Explore countries and their signature dishes.', subtitle_fa: 'کشورها و غذاهای شاخص آن‌ها را کشف کنید.', position: 2, is_active: 1, config: '{}' },
  { key: 'trending', kind: 'trending', title_en: 'Trending recipes', title_fa: 'دستورپخت‌های پرطرفدار', subtitle_en: 'What the community is cooking this week.', subtitle_fa: 'این هفته جامعه کاربران چه می‌پزند.', position: 3, is_active: 1, config: '{}' },
  { key: 'new', kind: 'new', title_en: 'New this month', title_fa: 'تازه‌های این ماه', subtitle_en: 'Fresh recipes from our editors and creators.', subtitle_fa: 'دستورپخت‌های تازه از سردبیران و سازندگان.', position: 4, is_active: 1, config: '{}' },
  { key: 'seasonal', kind: 'seasonal', title_en: 'Cooking in season', title_fa: 'آشپزی فصلی', subtitle_en: 'Recipes picked for what is ripe right now.', subtitle_fa: 'دستورپخت‌هایی برای مواد رسیده همین فصل.', position: 5, is_active: 1, config: '{}' },
];

interface FoodSafetySeed {
  slug: string;
  category: 'general' | 'allergen' | 'storage' | 'temperature' | 'hygiene' | 'equipment';
  severity: 'info' | 'warning' | 'danger';
  title_en: string;
  title_fa: string;
  body_en: string;
  body_fa: string;
  position: number;
}

const FOOD_SAFETY: readonly FoodSafetySeed[] = [
  {
    slug: 'safe-storage-temperatures',
    category: 'temperature',
    severity: 'warning',
    title_en: 'Keep cold food cold and hot food hot',
    title_fa: 'غذای سرد را سرد و غذای گرم را گرم نگه دارید',
    body_en: 'Refrigerate perishable food within two hours of cooking (one hour in warm weather). Keep the fridge at or below 4°C (40°F) and reheat leftovers until steaming hot, at least 74°C (165°F).',
    body_fa: 'غذای فاسدشدنی را حداکثر دو ساعت پس از پخت در یخچال بگذارید (در هوای گرم یک ساعت). دمای یخچال را روی ۴ درجه سلسیوس یا کمتر نگه دارید و باقی‌مانده غذا را تا حد بخار و دمای دست‌کم ۷۴ درجه سلسیوس گرم کنید.',
    position: 1,
  },
  {
    slug: 'avoid-cross-contamination',
    category: 'hygiene',
    severity: 'danger',
    title_en: 'Avoid cross-contamination',
    title_fa: 'از آلودگی متقاطع جلوگیری کنید',
    body_en: 'Use separate boards and knives for raw meat, poultry, seafood and eggs. Wash hands, surfaces and utensils with soap and hot water before and after handling raw food.',
    body_fa: 'برای گوشت خام، مرغ، غذای دریایی و تخم‌مرغ از تخته و چاقوی جداگانه استفاده کنید. دست‌ها، سطوح و ظروف را پیش و پس از کار با غذای خام با آب گرم و صابون بشویید.',
    position: 2,
  },
  {
    slug: 'cook-meat-thoroughly',
    category: 'temperature',
    severity: 'danger',
    title_en: 'Cook meat and poultry thoroughly',
    title_fa: 'گوشت و مرغ را کامل بپزید',
    body_en: 'Cook poultry to 74°C (165°F), minced meat to 71°C (160°F) and whole cuts of beef, lamb and pork to at least 63°C (145°F) followed by a rest. Use a food thermometer when possible.',
    body_fa: 'مرغ را تا ۷۴ درجه سلسیوس، گوشت چرخ‌کرده را تا ۷۱ درجه و گوشت کامل گاو، بره و خوک را دست‌کم تا ۶۳ درجه سلسیوس بپزید و اجازه دهید استراحت کند. در صورت امکان از دماسنج غذایی استفاده کنید.',
    position: 3,
  },
  {
    slug: 'allergen-declaration',
    category: 'allergen',
    severity: 'info',
    title_en: 'Read allergen information before cooking',
    title_fa: 'پیش از پخت اطلاعات آلرژن‌ها را بخوانید',
    body_en: 'Recipe pages list the major allergens known to be present, but brands and suppliers vary. Always check ingredient labels and warn guests about nuts, dairy, eggs, gluten, soy, fish and shellfish.',
    body_fa: 'صفحه‌های دستورپخت آلرژن‌های اصلی موجود را فهرست می‌کنند، اما برندها و تأمین‌کنندگان متفاوت‌اند. همیشه برچسب مواد غذایی را بررسی کنید و مهمانان را از وجود مغزها، لبنیات، تخم‌مرغ، گلوتن، سویا، ماهی و صدف آگاه کنید.',
    position: 4,
  },
];

interface SeoSeed {
  entity_type: 'recipe' | 'country' | 'region' | 'category' | 'collection' | 'homepage' | 'static' | 'tag';
  entity_id: number;
  locale: 'en' | 'fa';
  title: string;
  description: string;
  canonical_path: string;
  keywords: string[];
  og_title: string;
  og_description: string;
  og_image: string | null;
}

const SEO_METADATA: readonly SeoSeed[] = [
  {
    entity_type: 'homepage',
    entity_id: 0,
    locale: 'en',
    title: 'Cookella — Recipes and cooking tutorials from around the world',
    description: 'Discover recipes by country, cuisine and ingredient, follow step-by-step tutorials and shop with smart lists.',
    canonical_path: '/en',
    keywords: ['recipes', 'cooking tutorials', 'world cuisine', 'meal planning'],
    og_title: 'Cookella — Cook with confidence',
    og_description: 'Bilingual recipes, interactive cooking mode and shopping lists.',
    og_image: null,
  },
  {
    entity_type: 'homepage',
    entity_id: 0,
    locale: 'fa',
    title: 'کوکلا — دستورپخت و آموزش آشپزی از سراسر جهان',
    description: 'دستورپخت‌ها را بر پایه کشور، آشپزی و مواد اولیه بیابید، آموزش‌های گام‌به‌گام را دنبال کنید و با فهرست هوشمند خرید کنید.',
    canonical_path: '/fa',
    keywords: ['دستورپخت', 'آموزش آشپزی', 'آشپزی جهانی', 'برنامه غذایی'],
    og_title: 'کوکلا — با اطمینان بپزید',
    og_description: 'دستورپخت دوزبانه، حالت تعاملی آشپزی و فهرست خرید.',
    og_image: null,
  },
];

/* -------------------------------------------------------------------------- */
/* Seed catalogue: recipes                                                   */
/* -------------------------------------------------------------------------- */

interface IngredientSeed {
  position: number;
  name_en: string;
  name_fa: string;
  quantity: number;
  unit: string;
  density_g_per_ml: number | null;
  category: string;
  notes_en: string | null;
  notes_fa: string | null;
  is_optional: 0 | 1;
  allergens: string[];
}

interface StepSeed {
  position: number;
  instruction_en: string;
  instruction_fa: string;
  duration_minutes: number | null;
  tip_en: string | null;
  tip_fa: string | null;
  safety_note_en: string | null;
  safety_note_fa: string | null;
}

interface RecipeSeed {
  slug: string;
  authorEmail: string;
  countryCode: string;
  regionSlug: string | null;
  categorySlug: string;
  difficulty: 'easy' | 'medium' | 'hard';
  name_en: string;
  name_fa: string;
  summary_en: string;
  summary_fa: string;
  description_en: string;
  description_fa: string;
  cultural_background_en: string;
  cultural_background_fa: string;
  prep_minutes: number;
  cook_minutes: number;
  total_minutes: number;
  servings: number;
  nutrition: Record<string, number>;
  dietary_flags: string[];
  allergens: string[];
  source_attribution: string;
  is_premium: 0 | 1;
  is_featured: 0 | 1;
  is_seasonal: 0 | 1;
  season: string | null;
  popularity_score: number;
  food_rating_avg: number;
  food_rating_count: number;
  tutorial_rating_avg: number;
  tutorial_rating_count: number;
  published_at: string;
  tags: string[];
  ingredients: IngredientSeed[];
  steps: StepSeed[];
}

const RECIPES: readonly RecipeSeed[] = [
  {
    slug: 'ghormeh-sabzi',
    authorEmail: 'chef@cookella.example',
    countryCode: 'IR',
    regionSlug: null,
    categorySlug: 'main-courses',
    difficulty: 'medium',
    name_en: 'Ghormeh Sabzi (Persian Herb Stew)',
    name_fa: 'قورمه‌سبزی',
    summary_en: 'Slow-simmered herb, lamb and kidney bean stew with dried limes.',
    summary_fa: 'خورش آهسته‌پز سبزی، گوشت بره و لوبیا قرمز با لیمو عمانی.',
    description_en: 'A slow-simmered Persian stew of fresh herbs, tender lamb and red kidney beans, brightened with dried limes.',
    description_fa: 'خورش سنتی ایرانی با سبزی‌های تازه، گوشت بره و لوبیا قرمز که با لیمو عمانی طعمی ترش و معطر می‌گیرد.',
    cultural_background_en: 'Ghormeh sabzi is often called Iran’s national dish. Every family has its own ratio of herbs, and the stew is traditionally served with saffron rice and yogurt.',
    cultural_background_fa: 'قورمه‌سبزی را اغلب غذای ملی ایران می‌دانند. هر خانواده نسبت ویژه‌ای از سبزی‌ها دارد و این خورش معمولاً با برنج زعفرانی و ماست سرو می‌شود.',
    prep_minutes: 30,
    cook_minutes: 90,
    total_minutes: 120,
    servings: 4,
    nutrition: { calories: 420, protein_g: 28, carbs_g: 24, fat_g: 22 },
    dietary_flags: ['gluten-free', 'dairy-free'],
    allergens: [],
    source_attribution: 'Cookella editorial team, adapted from classic Persian home cooking.',
    is_premium: 0,
    is_featured: 1,
    is_seasonal: 0,
    season: null,
    popularity_score: 92.5,
    food_rating_avg: 4.8,
    food_rating_count: 34,
    tutorial_rating_avg: 4.7,
    tutorial_rating_count: 21,
    published_at: '2026-01-12T08:00:00.000Z',
    tags: ['traditional', 'one-pot', 'high-protein', 'gluten-free'],
    ingredients: [
      { position: 1, name_en: 'onion', name_fa: 'پیاز', quantity: 2, unit: 'count', density_g_per_ml: null, category: 'produce', notes_en: 'finely chopped', notes_fa: 'ریز خرد شده', is_optional: 0, allergens: [] },
      { position: 2, name_en: 'vegetable oil', name_fa: 'روغن مایع', quantity: 60, unit: 'ml', density_g_per_ml: 0.92, category: 'pantry', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 3, name_en: 'lamb shoulder', name_fa: 'گوشت بره (ماهیچه)', quantity: 600, unit: 'g', density_g_per_ml: null, category: 'protein', notes_en: 'cut into 3 cm cubes', notes_fa: 'به قطعات ۳ سانتی‌متری خرد شده', is_optional: 0, allergens: [] },
      { position: 4, name_en: 'red kidney beans', name_fa: 'لوبیا قرمز', quantity: 240, unit: 'g', density_g_per_ml: null, category: 'pantry', notes_en: 'soaked overnight and drained', notes_fa: 'از شب قبل خیسانده و آبکش شده', is_optional: 0, allergens: [] },
      { position: 5, name_en: 'dried limes', name_fa: 'لیمو عمانی', quantity: 4, unit: 'count', density_g_per_ml: null, category: 'spices', notes_en: 'pierced with a fork', notes_fa: 'با چنگال سوراخ شده', is_optional: 0, allergens: [] },
      { position: 6, name_en: 'fresh parsley', name_fa: 'جعفری تازه', quantity: 200, unit: 'g', density_g_per_ml: null, category: 'produce', notes_en: 'finely chopped', notes_fa: 'ریز خرد شده', is_optional: 0, allergens: [] },
      { position: 7, name_en: 'fresh coriander', name_fa: 'گشنیز تازه', quantity: 150, unit: 'g', density_g_per_ml: null, category: 'produce', notes_en: 'finely chopped', notes_fa: 'ریز خرد شده', is_optional: 0, allergens: [] },
      { position: 8, name_en: 'fresh chives', name_fa: 'تره تازه', quantity: 100, unit: 'g', density_g_per_ml: null, category: 'produce', notes_en: 'finely chopped', notes_fa: 'ریز خرد شده', is_optional: 0, allergens: [] },
      { position: 9, name_en: 'dried fenugreek leaves', name_fa: 'برگ شنبلیله خشک', quantity: 30, unit: 'g', density_g_per_ml: null, category: 'spices', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 10, name_en: 'salt', name_fa: 'نمک', quantity: 8, unit: 'g', density_g_per_ml: null, category: 'spices', notes_en: 'to taste', notes_fa: 'به دلخواه', is_optional: 0, allergens: [] },
      { position: 11, name_en: 'water', name_fa: 'آب', quantity: 300, unit: 'ml', density_g_per_ml: 1.0, category: 'other', notes_en: 'as needed to cover the lamb', notes_fa: 'به اندازه لازم برای پوشاندن گوشت', is_optional: 0, allergens: [] },
    ],
    steps: [
      {
        position: 1,
        instruction_en: 'Finely chop the onion and fry it in the oil in a heavy pot over medium heat until golden, about 8 minutes.',
        instruction_fa: 'پیاز را ریز خرد کنید و در قابلمه‌ای سنگین با روغن روی حرارت متوسط حدود ۸ دقیقه تا طلایی شدن سرخ کنید.',
        duration_minutes: 8,
        tip_en: 'A heavy pot stops the herbs from scorching later.',
        tip_fa: 'قابلمه سنگین باعث می‌شود سبزی‌ها بعداً نسوزند.',
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 2,
        instruction_en: 'Add the lamb cubes and sear on all sides until browned, then add the drained kidney beans and enough water to cover by 5 cm.',
        instruction_fa: 'تکه‌های گوشت بره را بیفزایید و همه طرف‌ها را تا قهوه‌ای شدن تفت دهید، سپس لوبیا قرمز آبکش‌شده و به اندازه‌ای آب که ۵ سانتی‌متر روی مواد را بپوشاند اضافه کنید.',
        duration_minutes: 10,
        tip_en: null,
        tip_fa: null,
        safety_note_en: 'Sear the lamb until no pink remains; it will simmer for another hour afterwards.',
        safety_note_fa: 'گوشت را تا از بین رفتن رنگ صورتی تفت دهید؛ پس از آن یک ساعت دیگر آرام می‌پزد.',
      },
      {
        position: 3,
        instruction_en: 'Chop the herbs and fry them in a separate pan over low heat for 10 minutes until deep green and fragrant, then add them to the pot with the fenugreek.',
        instruction_fa: 'سبزی‌ها را خرد کنید و در تابه‌ای جداگانه روی حرارت کم ۱۰ دقیقه تا سبز تیره و معطر شدن سرخ کنید، سپس همراه شنبلیله به قابلمه بیفزایید.',
        duration_minutes: 10,
        tip_en: 'Do not let the herbs burn; burnt herbs make the stew bitter.',
        tip_fa: 'نگذارید سبزی‌ها بسوزند؛ سبزی سوخته خورش را تلخ می‌کند.',
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 4,
        instruction_en: 'Add the pierced dried limes, salt and half a cup of water, cover and simmer gently for 90 minutes, stirring occasionally.',
        instruction_fa: 'لیمو عمانی‌های سوراخ‌شده، نمک و نصف پیمانه آب را اضافه کنید، در قابلمه را بگذارید و ۹۰ دقیقه آرام بجوشانید و گاهی هم بزنید.',
        duration_minutes: 90,
        tip_en: null,
        tip_fa: null,
        safety_note_en: 'Keep the pot at a gentle simmer and stir before tasting; dried limes can make the stew very sour.',
        safety_note_fa: 'قابلمه را روی حرارت ملایم نگه دارید و پیش از چشیدن هم بزنید؛ لیمو عمانی می‌تواند خورش را بسیار ترش کند.',
      },
      {
        position: 5,
        instruction_en: 'Rest the stew off the heat for 10 minutes, taste and adjust the salt, then serve hot with saffron rice.',
        instruction_fa: 'خورش را ۱۰ دقیقه دور از حرارت استراحت دهید، نمک آن را بچشید و تنظیم کنید، سپس داغ با برنج زعفرانی سرو کنید.',
        duration_minutes: 10,
        tip_en: 'The stew tastes even better the next day.',
        tip_fa: 'این خورش روز بعد هم طعم بهتری دارد.',
        safety_note_en: null,
        safety_note_fa: null,
      },
    ],
  },
  {
    slug: 'persian-saffron-rice',
    authorEmail: 'chef@cookella.example',
    countryCode: 'IR',
    regionSlug: 'tehran',
    categorySlug: 'sides',
    difficulty: 'easy',
    name_en: 'Persian Saffron Rice',
    name_fa: 'برنج زعفرانی',
    summary_en: 'Fluffy basmati rice steamed with butter and saffron, finished with a golden crust.',
    summary_fa: 'برنج بسماتی پفکی که با کره و زعفران دم می‌کشد و با ته‌دیگ طلایی سرو می‌شود.',
    description_en: 'Fluffy basmati rice steamed with butter and saffron, finished with a golden crust.',
    description_fa: 'برنج بسماتی پفکی که با کره و زعفران دم می‌کشد و با ته‌دیگ طلایی سرو می‌شود.',
    cultural_background_en: 'Rice is the centrepiece of Persian hospitality. A golden crust (tahdig) is prized at the table and is traditionally shared first.',
    cultural_background_fa: 'برنج ستون مهمان‌نوازی ایرانی است. ته‌دیگ طلایی در سفره بسیار ارزشمند است و معمولاً نخستین لقمه‌ای است که تعارف می‌شود.',
    prep_minutes: 20,
    cook_minutes: 40,
    total_minutes: 60,
    servings: 4,
    nutrition: { calories: 340, protein_g: 6, carbs_g: 58, fat_g: 9 },
    dietary_flags: ['vegetarian', 'gluten-free'],
    allergens: ['milk'],
    source_attribution: 'Cookella editorial team, adapted from classic Persian home cooking.',
    is_premium: 0,
    is_featured: 0,
    is_seasonal: 0,
    season: null,
    popularity_score: 88.0,
    food_rating_avg: 4.7,
    food_rating_count: 26,
    tutorial_rating_avg: 4.6,
    tutorial_rating_count: 18,
    published_at: '2026-01-14T08:00:00.000Z',
    tags: ['traditional', 'vegetarian', 'gluten-free', 'holiday'],
    ingredients: [
      { position: 1, name_en: 'basmati rice', name_fa: 'برنج بسماتی', quantity: 300, unit: 'g', density_g_per_ml: 0.78, category: 'pantry', notes_en: 'rinsed until the water runs clear', notes_fa: 'تا شفاف شدن آب شسته شود', is_optional: 0, allergens: [] },
      { position: 2, name_en: 'water', name_fa: 'آب', quantity: 900, unit: 'ml', density_g_per_ml: 1.0, category: 'other', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 3, name_en: 'butter', name_fa: 'کره', quantity: 40, unit: 'g', density_g_per_ml: null, category: 'dairy', notes_en: 'unsalted', notes_fa: 'بدون نمک', is_optional: 0, allergens: ['milk'] },
      { position: 4, name_en: 'saffron threads', name_fa: 'زعفران', quantity: 0.5, unit: 'g', density_g_per_ml: null, category: 'spices', notes_en: 'bloomed in 2 tbsp hot water', notes_fa: 'در دو قاشق غذاخوری آب داغ دم شده', is_optional: 0, allergens: [] },
      { position: 5, name_en: 'salt', name_fa: 'نمک', quantity: 8, unit: 'g', density_g_per_ml: null, category: 'spices', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 6, name_en: 'vegetable oil', name_fa: 'روغن مایع', quantity: 30, unit: 'ml', density_g_per_ml: 0.92, category: 'pantry', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
    ],
    steps: [
      {
        position: 1,
        instruction_en: 'Rinse the rice gently and soak it in cold salted water for 20 minutes, then drain.',
        instruction_fa: 'برنج را آرام بشویید و ۲۰ دقیقه در آب سرد نمک‌زده خیس کنید، سپس آبکش کنید.',
        duration_minutes: 20,
        tip_en: 'Soaking shortens the cooking time and helps the grains stay separate.',
        tip_fa: 'خیساندن زمان پخت را کوتاه و دانه‌ها را جدا از هم نگه می‌دارد.',
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 2,
        instruction_en: 'Bring 900 ml water to a rolling boil, add the drained rice and cook for 7 minutes until al dente, then drain.',
        instruction_fa: '۹۰۰ میلی‌لیتر آب را به جوش شدید برسانید، برنج آبکش‌شده را اضافه کنید و ۷ دقیقه تا نیم‌پز شدن بجوشانید، سپس آبکش کنید.',
        duration_minutes: 7,
        tip_en: null,
        tip_fa: null,
        safety_note_en: 'Steam from a boiling pot causes burns; keep the lid tilted away from you.',
        safety_note_fa: 'بخار قابلمه در حال جوش باعث سوختگی می‌شود؛ درِ قابلمه را دور از خود بگیرید.',
      },
      {
        position: 3,
        instruction_en: 'Melt the butter into the saffron water, return the rice to the pot, pour the mixture over, cover with a tea towel under the lid and steam on low for 30 minutes.',
        instruction_fa: 'کره را در آب زعفران آب کنید، برنج را به قابلمه برگردانید، مخلوط را روی آن بریزید، زیر درِ قابلمه حوله‌ای تمیز بگذارید و ۳۰ دقیقه روی حرارت کم دم کنید.',
        duration_minutes: 30,
        tip_en: 'A clean tea towel under the lid absorbs steam and keeps the rice fluffy.',
        tip_fa: 'حوله تمیز زیر درِ قابلمه بخار را می‌گیرد و برنج را پفکی نگه می‌دارد.',
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 4,
        instruction_en: 'Loosen the rice with a fork, lift the golden crust onto a plate and serve hot.',
        instruction_fa: 'برنج را با چنگال پف دهید، ته‌دیگ طلایی را روی بشقاب بیاورید و داغ سرو کنید.',
        duration_minutes: 3,
        tip_en: null,
        tip_fa: null,
        safety_note_en: null,
        safety_note_fa: null,
      },
    ],
  },
  {
    slug: 'spaghetti-carbonara',
    authorEmail: 'chef@cookella.example',
    countryCode: 'IT',
    regionSlug: 'lazio',
    categorySlug: 'main-courses',
    difficulty: 'medium',
    name_en: 'Spaghetti Carbonara',
    name_fa: 'اسپاگتی کاربونارا',
    summary_en: 'Roman pasta with a silky egg and pecorino sauce, crisp guanciale and black pepper.',
    summary_fa: 'پاستای رومی با سس ابریشمی تخم‌مرغ و پکورینو، گوانچاله ترد و فلفل سیاه.',
    description_en: 'A Roman pasta of silky egg and pecorino sauce, crisp guanciale and black pepper.',
    description_fa: 'پاستای رومی با سس ابریشمی تخم‌مرغ و پنیر پکورینو، گوشت گوانچاله ترد و فلفل سیاه.',
    cultural_background_en: 'Carbonara was born in Rome in the mid-twentieth century and is one of the four classic Roman pastas. Purists insist on guanciale, pecorino and no cream.',
    cultural_background_fa: 'کاربونارا در اواسط قرن بیستم در رم شکل گرفت و یکی از چهار پاستای کلاسیک رومی است. سنت‌گرایان بر گوانچاله و پکورینو تأکید دارند و به سس خامه اعتقادی ندارند.',
    prep_minutes: 10,
    cook_minutes: 15,
    total_minutes: 25,
    servings: 2,
    nutrition: { calories: 650, protein_g: 28, carbs_g: 72, fat_g: 28 },
    dietary_flags: [],
    allergens: ['gluten', 'egg', 'milk'],
    source_attribution: 'Cookella editorial team, adapted from classic Roman home cooking.',
    is_premium: 0,
    is_featured: 0,
    is_seasonal: 0,
    season: null,
    popularity_score: 94.0,
    food_rating_avg: 4.9,
    food_rating_count: 52,
    tutorial_rating_avg: 4.8,
    tutorial_rating_count: 41,
    published_at: '2026-01-16T08:00:00.000Z',
    tags: ['traditional', 'quick', 'high-protein'],
    ingredients: [
      { position: 1, name_en: 'spaghetti', name_fa: 'اسپاگتی', quantity: 200, unit: 'g', density_g_per_ml: null, category: 'pantry', notes_en: null, notes_fa: null, is_optional: 0, allergens: ['gluten'] },
      { position: 2, name_en: 'guanciale', name_fa: 'گوانچاله', quantity: 100, unit: 'g', density_g_per_ml: null, category: 'protein', notes_en: 'cut into strips', notes_fa: 'به صورت نوارهای باریک خرد شده', is_optional: 0, allergens: [] },
      { position: 3, name_en: 'egg yolks', name_fa: 'زرده تخم‌مرغ', quantity: 3, unit: 'count', density_g_per_ml: null, category: 'protein', notes_en: 'plus 1 whole egg', notes_fa: 'به همراه یک تخم‌مرغ کامل', is_optional: 0, allergens: ['egg'] },
      { position: 4, name_en: 'pecorino romano', name_fa: 'پنیر پکورینو رومانو', quantity: 50, unit: 'g', density_g_per_ml: null, category: 'dairy', notes_en: 'finely grated', notes_fa: 'ریز رنده شده', is_optional: 0, allergens: ['milk'] },
      { position: 5, name_en: 'black pepper', name_fa: 'فلفل سیاه', quantity: 2, unit: 'g', density_g_per_ml: null, category: 'spices', notes_en: 'freshly ground', notes_fa: 'تازه آسیاب شده', is_optional: 0, allergens: [] },
      { position: 6, name_en: 'salt', name_fa: 'نمک', quantity: 5, unit: 'g', density_g_per_ml: null, category: 'spices', notes_en: 'for the pasta water', notes_fa: 'برای آب پاستا', is_optional: 0, allergens: [] },
      { position: 7, name_en: 'water', name_fa: 'آب', quantity: 2000, unit: 'ml', density_g_per_ml: 1.0, category: 'other', notes_en: 'for boiling the pasta', notes_fa: 'برای جوشاندن پاستا', is_optional: 0, allergens: [] },
      { position: 8, name_en: 'olive oil', name_fa: 'روغن زیتون', quantity: 15, unit: 'ml', density_g_per_ml: 0.91, category: 'pantry', notes_en: 'to finish', notes_fa: 'برای پایان کار', is_optional: 0, allergens: [] },
    ],
    steps: [
      {
        position: 1,
        instruction_en: 'Bring a large pot of salted water to a boil, cook the spaghetti until al dente (8–9 minutes) and reserve a cup of pasta water.',
        instruction_fa: 'قابلمه بزرگی از آب نمک‌زده را به جوش برسانید، اسپاگتی را ۸ تا ۹ دقیقه تا آل‌دنته بپزید و یک پیمانه از آب پاستا را کنار بگذارید.',
        duration_minutes: 9,
        tip_en: null,
        tip_fa: null,
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 2,
        instruction_en: 'Fry the guanciale in a dry pan over medium heat until crisp, then remove the pan from the heat.',
        instruction_fa: 'گوانچاله را در تابه‌ای خشک روی حرارت متوسط تا ترد شدن سرخ کنید، سپس تابه را از حرارت بردارید.',
        duration_minutes: 7,
        tip_en: null,
        tip_fa: null,
        safety_note_en: 'Hot fat can spatter; keep the pan away from children and add pasta water carefully.',
        safety_note_fa: 'چربی داغ ممکن است بپاشد؛ تابه را دور از دسترس کودکان نگه دارید و آب پاستا را با احتیاط اضافه کنید.',
      },
      {
        position: 3,
        instruction_en: 'Whisk the egg yolks, pecorino and pepper, then whisk in two tablespoons of the warm pasta water.',
        instruction_fa: 'زرده‌های تخم‌مرغ، پکورینو و فلفل را هم بزنید، سپس دو قاشق غذاخوری از آب گرم پاستا را به تدریج اضافه و مخلوط کنید.',
        duration_minutes: 2,
        tip_en: 'The warm pasta water tempers the eggs so they do not scramble.',
        tip_fa: 'آب گرم پاستا دمای تخم‌مرغ را متعادل می‌کند تا بند نیفتد.',
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 4,
        instruction_en: 'Toss the drained spaghetti in the warm pan off the heat, add the egg mixture and toss quickly until glossy, loosening with pasta water.',
        instruction_fa: 'اسپاگتی آبکش‌شده را در تابه گرم و دور از حرارت بریزید، مخلوط تخم‌مرغ را اضافه کنید و سریع هم بزنید تا براق شود و در صورت نیاز با آب پاستا رقیق کنید.',
        duration_minutes: 2,
        tip_en: null,
        tip_fa: null,
        safety_note_en: 'Serve immediately; the residual heat cooks the egg, so the sauce must never boil.',
        safety_note_fa: 'فوراً سرو کنید؛ حرارت باقی‌مانده تخم‌مرغ را می‌پزد، پس سس هرگز نباید بجوشد.',
      },
      {
        position: 5,
        instruction_en: 'Serve with extra pecorino and a grind of black pepper.',
        instruction_fa: 'با پکورینوی بیشتر و کمی فلفل سیاه تازه سرو کنید.',
        duration_minutes: 1,
        tip_en: null,
        tip_fa: null,
        safety_note_en: null,
        safety_note_fa: null,
      },
    ],
  },
  {
    slug: 'margherita-pizza',
    authorEmail: 'chef@cookella.example',
    countryCode: 'IT',
    regionSlug: 'campania',
    categorySlug: 'main-courses',
    difficulty: 'medium',
    name_en: 'Neapolitan Margherita Pizza',
    name_fa: 'پیتزا مارگاریتا ناپلی',
    summary_en: 'A blistered thin-crust pizza with tomato, mozzarella and fresh basil.',
    summary_fa: 'پیتزای نازک با لبه‌های برشته، گوجه‌فرنگی، موتزارلا و ریحان تازه.',
    description_en: 'A blistered thin-crust pizza with tomato, fior di latte mozzarella and fresh basil.',
    description_fa: 'پیتزای نازک با لبه‌های برشته، گوجه‌فرنگی، پنیر موتزارلا و ریحان تازه.',
    cultural_background_en: 'Created in Naples in 1889 for Queen Margherita, the pizza uses the colours of the Italian flag and is protected by the Associazione Verace Pizza Napoletana.',
    cultural_background_fa: 'این پیتزا در سال ۱۸۸۹ در ناپل برای ملکه مارگاریتا ساخته شد و رنگ‌های پرچم ایتالیا را دارد؛ انجمن پیتزای اصیل ناپلی از آن پشتیبانی می‌کند.',
    prep_minutes: 30,
    cook_minutes: 15,
    total_minutes: 45,
    servings: 2,
    nutrition: { calories: 720, protein_g: 30, carbs_g: 92, fat_g: 26 },
    dietary_flags: ['vegetarian'],
    allergens: ['gluten', 'milk'],
    source_attribution: 'Cookella editorial team, adapted from classic Neapolitan home cooking.',
    is_premium: 0,
    is_featured: 0,
    is_seasonal: 0,
    season: null,
    popularity_score: 90.0,
    food_rating_avg: 4.7,
    food_rating_count: 40,
    tutorial_rating_avg: 4.5,
    tutorial_rating_count: 22,
    published_at: '2026-01-18T08:00:00.000Z',
    tags: ['traditional', 'vegetarian', 'kid-friendly'],
    ingredients: [
      { position: 1, name_en: 'bread flour', name_fa: 'آرد نان', quantity: 300, unit: 'g', density_g_per_ml: 0.53, category: 'pantry', notes_en: 'type 00', notes_fa: 'نوع صفر', is_optional: 0, allergens: ['gluten'] },
      { position: 2, name_en: 'warm water', name_fa: 'آب ولرم', quantity: 200, unit: 'ml', density_g_per_ml: 1.0, category: 'other', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 3, name_en: 'dry yeast', name_fa: 'خمیرمایه خشک', quantity: 4, unit: 'g', density_g_per_ml: null, category: 'pantry', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 4, name_en: 'salt', name_fa: 'نمک', quantity: 6, unit: 'g', density_g_per_ml: null, category: 'spices', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 5, name_en: 'olive oil', name_fa: 'روغن زیتون', quantity: 15, unit: 'ml', density_g_per_ml: 0.91, category: 'pantry', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 6, name_en: 'tomato passata', name_fa: 'پوره گوجه‌فرنگی', quantity: 150, unit: 'g', density_g_per_ml: null, category: 'produce', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 7, name_en: 'mozzarella', name_fa: 'موتزارلا', quantity: 125, unit: 'g', density_g_per_ml: null, category: 'dairy', notes_en: 'torn into pieces', notes_fa: 'به تکه‌های کوچک', is_optional: 0, allergens: ['milk'] },
      { position: 8, name_en: 'fresh basil', name_fa: 'ریحان تازه', quantity: 10, unit: 'g', density_g_per_ml: null, category: 'produce', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
    ],
    steps: [
      {
        position: 1,
        instruction_en: 'Mix the flour, yeast, salt, water and oil, knead for 8 minutes until smooth, cover and leave to rise for 60 minutes until doubled.',
        instruction_fa: 'آرد، خمیرمایه، نمک، آب و روغن را مخلوط کنید، ۸ دقیقه تا صاف شدن ورز دهید، بپوشانید و ۶۰ دقیقه تا دو برابر شدن حجم استراحت دهید.',
        duration_minutes: 8,
        tip_en: 'Let the dough rise in a warm place until doubled in size.',
        tip_fa: 'خمیر را در جای گرم تا دو برابر شدن حجم استراحت دهید.',
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 2,
        instruction_en: 'Preheat the oven to its highest setting (250–300°C) with a baking stone for 30 minutes.',
        instruction_fa: 'فر را با سنگ پخت روی بالاترین دما (۲۵۰ تا ۳۰۰ درجه سلسیوس) به مدت ۳۰ دقیقه پیش‌گرم کنید.',
        duration_minutes: 30,
        tip_en: null,
        tip_fa: null,
        safety_note_en: 'Use oven gloves; the stone and oven surfaces reach very high temperatures.',
        safety_note_fa: 'از دستکش فر استفاده کنید؛ سنگ و سطوح فر بسیار داغ می‌شوند.',
      },
      {
        position: 3,
        instruction_en: 'Stretch the dough into two thin rounds and top with passata and mozzarella.',
        instruction_fa: 'خمیر را به دو گرد نازک باز کنید و روی آن پوره گوجه‌فرنگی و موتزارلا بگذارید.',
        duration_minutes: 5,
        tip_en: null,
        tip_fa: null,
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 4,
        instruction_en: 'Bake for 6–8 minutes until puffed and blistered, then finish with basil and a drizzle of olive oil.',
        instruction_fa: '۶ تا ۸ دقیقه بپزید تا پف کند و لبه‌ها برشته شود، سپس با ریحان و کمی روغن زیتون کامل کنید.',
        duration_minutes: 8,
        tip_en: null,
        tip_fa: null,
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 5,
        instruction_en: 'Rest for two minutes, slice and serve.',
        instruction_fa: 'دو دقیقه استراحت دهید، برش بزنید و سرو کنید.',
        duration_minutes: 2,
        tip_en: null,
        tip_fa: null,
        safety_note_en: null,
        safety_note_fa: null,
      },
    ],
  },
  {
    slug: 'chicken-tikka-masala',
    authorEmail: 'chef@cookella.example',
    countryCode: 'IN',
    regionSlug: 'punjab',
    categorySlug: 'main-courses',
    difficulty: 'medium',
    name_en: 'Chicken Tikka Masala',
    name_fa: 'مرغ تیکا ماسالا',
    summary_en: 'Charred yogurt-marinated chicken in a creamy spiced tomato sauce.',
    summary_fa: 'تکه‌های مرغ مزه‌دار با ماست که در سس گوجه‌فرنگی ادویه‌دار و خامه‌ای پخته می‌شود.',
    description_en: 'Charred yogurt-marinated chicken in a creamy spiced tomato sauce.',
    description_fa: 'تکه‌های مرغ مزه‌دار با ماست که در سس گوجه‌فرنگی ادویه‌دار و خامه‌ای پخته می‌شود.',
    cultural_background_en: 'A beloved dish of the Indian diaspora, popularised in British curry houses in the 1960s. This version balances smokiness from the grill with a gently spiced tomato gravy.',
    cultural_background_fa: 'غذایی محبوب در میان هندی‌تباران جهان که در دهه ۱۹۶۰ در رستوران‌های بریتانیا پرآوازه شد. این نسخه میان عطر دودی کباب و سس گوجه‌فرنگی ملایم تعادل ایجاد می‌کند.',
    prep_minutes: 30,
    cook_minutes: 30,
    total_minutes: 60,
    servings: 4,
    nutrition: { calories: 540, protein_g: 38, carbs_g: 18, fat_g: 32 },
    dietary_flags: ['gluten-free'],
    allergens: ['milk'],
    source_attribution: 'Cookella editorial team, adapted from Punjabi home cooking.',
    is_premium: 1,
    is_featured: 0,
    is_seasonal: 0,
    season: null,
    popularity_score: 86.5,
    food_rating_avg: 4.6,
    food_rating_count: 31,
    tutorial_rating_avg: 4.4,
    tutorial_rating_count: 17,
    published_at: '2026-01-20T08:00:00.000Z',
    tags: ['traditional', 'spicy', 'high-protein'],
    ingredients: [
      { position: 1, name_en: 'chicken thighs', name_fa: 'ران مرغ', quantity: 600, unit: 'g', density_g_per_ml: null, category: 'protein', notes_en: 'boneless, cut into pieces', notes_fa: 'بدون استخوان و تکه‌تکه شده', is_optional: 0, allergens: [] },
      { position: 2, name_en: 'plain yogurt', name_fa: 'ماست ساده', quantity: 150, unit: 'g', density_g_per_ml: null, category: 'dairy', notes_en: null, notes_fa: null, is_optional: 0, allergens: ['milk'] },
      { position: 3, name_en: 'ginger paste', name_fa: 'خمیر زنجبیل', quantity: 15, unit: 'g', density_g_per_ml: null, category: 'spices', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 4, name_en: 'garlic paste', name_fa: 'خمیر سیر', quantity: 15, unit: 'g', density_g_per_ml: null, category: 'spices', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 5, name_en: 'garam masala', name_fa: 'گارام ماسالا', quantity: 8, unit: 'g', density_g_per_ml: null, category: 'spices', notes_en: 'divided', notes_fa: 'به دو بخش تقسیم شود', is_optional: 0, allergens: [] },
      { position: 6, name_en: 'tomato puree', name_fa: 'رب گوجه‌فرنگی', quantity: 200, unit: 'g', density_g_per_ml: null, category: 'pantry', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 7, name_en: 'heavy cream', name_fa: 'خامه صبحانه', quantity: 100, unit: 'ml', density_g_per_ml: 1.0, category: 'dairy', notes_en: null, notes_fa: null, is_optional: 0, allergens: ['milk'] },
      { position: 8, name_en: 'butter', name_fa: 'کره', quantity: 30, unit: 'g', density_g_per_ml: null, category: 'dairy', notes_en: null, notes_fa: null, is_optional: 0, allergens: ['milk'] },
      { position: 9, name_en: 'vegetable oil', name_fa: 'روغن مایع', quantity: 30, unit: 'ml', density_g_per_ml: 0.92, category: 'pantry', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 10, name_en: 'salt', name_fa: 'نمک', quantity: 6, unit: 'g', density_g_per_ml: null, category: 'spices', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
    ],
    steps: [
      {
        position: 1,
        instruction_en: 'Marinate the chicken in the yogurt, ginger, garlic, half the garam masala and salt for at least 30 minutes.',
        instruction_fa: 'مرغ را با ماست، زنجبیل، سیر، نیمی از گارام ماسالا و نمک دست‌کم ۳۰ دقیقه مزه‌دار کنید.',
        duration_minutes: 30,
        tip_en: 'Marinating overnight gives the deepest flavour.',
        tip_fa: 'مزه‌دار کردن یک‌شبه عمیق‌ترین طعم را می‌دهد.',
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 2,
        instruction_en: 'Sear the chicken in the oil over high heat until charred on the edges and cooked through.',
        instruction_fa: 'مرغ را در روغن روی حرارت زیاد تفت دهید تا لبه‌ها برشته و مغز آن کامل پخته شود.',
        duration_minutes: 10,
        tip_en: null,
        tip_fa: null,
        safety_note_en: 'Cook chicken until the thickest piece reaches 74°C (165°F) and the juices run clear.',
        safety_note_fa: 'مرغ را تا رسیدن ضخیم‌ترین بخش به ۷۴ درجه سلسیوس و شفاف شدن آب آن بپزید.',
      },
      {
        position: 3,
        instruction_en: 'Simmer the tomato puree with the remaining garam masala and butter for 10 minutes.',
        instruction_fa: 'رب گوجه‌فرنگی را با باقی گارام ماسالا و کره ۱۰ دقیقه بجوشانید.',
        duration_minutes: 10,
        tip_en: null,
        tip_fa: null,
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 4,
        instruction_en: 'Stir in the cream, return the chicken to the pan and simmer for 5 minutes.',
        instruction_fa: 'خامه را هم بزنید، مرغ را به تابه برگردانید و ۵ دقیقه آرام بجوشانید.',
        duration_minutes: 5,
        tip_en: 'Do not boil hard after adding cream or it may split.',
        tip_fa: 'پس از افزودن خامه شدید نجوشانید تا سس نبرد.',
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 5,
        instruction_en: 'Rest for 5 minutes and serve with rice or flatbread.',
        instruction_fa: '۵ دقیقه استراحت دهید و با برنج یا نان سرو کنید.',
        duration_minutes: 5,
        tip_en: null,
        tip_fa: null,
        safety_note_en: null,
        safety_note_fa: null,
      },
    ],
  },
  {
    slug: 'classic-guacamole',
    authorEmail: 'chef@cookella.example',
    countryCode: 'MX',
    regionSlug: null,
    categorySlug: 'appetizers',
    difficulty: 'easy',
    name_en: 'Classic Guacamole',
    name_fa: 'گواکاموله کلاسیک',
    summary_en: 'Creamy mashed avocado with lime, tomato, onion and coriander.',
    summary_fa: 'آووکادوی له‌شده و خامه‌ای با آبلیمو، گوجه‌فرنگی، پیاز و گشنیز.',
    description_en: 'Creamy mashed avocado with lime, tomato, red onion, coriander and a hint of chilli.',
    description_fa: 'آووکادوی له‌شده و خامه‌ای با آبلیمو، گوجه‌فرنگی، پیاز قرمز، گشنیز و کمی فلفل.',
    cultural_background_en: 'Guacamole comes from the Nahuatl words ahuacatl (avocado) and molli (sauce) and has been made in Mexico since Aztec times.',
    cultural_background_fa: 'نام گواکاموله از واژه‌های ناهواتلی آهواکاتل (آووکادو) و مولی (سس) گرفته شده و از دوران آزتک‌ها در مکزیک تهیه می‌شود.',
    prep_minutes: 15,
    cook_minutes: 0,
    total_minutes: 15,
    servings: 4,
    nutrition: { calories: 190, protein_g: 3, carbs_g: 12, fat_g: 15 },
    dietary_flags: ['vegan', 'vegetarian', 'gluten-free', 'dairy-free'],
    allergens: [],
    source_attribution: 'Cookella editorial team, adapted from Mexican home cooking.',
    is_premium: 0,
    is_featured: 0,
    is_seasonal: 1,
    season: 'summer',
    popularity_score: 84.0,
    food_rating_avg: 4.8,
    food_rating_count: 45,
    tutorial_rating_avg: 4.7,
    tutorial_rating_count: 30,
    published_at: '2026-01-22T08:00:00.000Z',
    tags: ['quick', 'vegan', 'vegetarian', 'gluten-free', 'kid-friendly', 'seasonal'],
    ingredients: [
      { position: 1, name_en: 'ripe avocados', name_fa: 'آووکادوی رسیده', quantity: 3, unit: 'count', density_g_per_ml: null, category: 'produce', notes_en: 'peeled and pitted', notes_fa: 'پوست‌کنده و هسته‌گرفته', is_optional: 0, allergens: [] },
      { position: 2, name_en: 'lime juice', name_fa: 'آب لیموترش', quantity: 30, unit: 'ml', density_g_per_ml: 1.0, category: 'produce', notes_en: 'freshly squeezed', notes_fa: 'تازه گرفته شده', is_optional: 0, allergens: [] },
      { position: 3, name_en: 'red onion', name_fa: 'پیاز قرمز', quantity: 40, unit: 'g', density_g_per_ml: null, category: 'produce', notes_en: 'finely diced', notes_fa: 'ریز خرد شده', is_optional: 0, allergens: [] },
      { position: 4, name_en: 'tomato', name_fa: 'گوجه‌فرنگی', quantity: 80, unit: 'g', density_g_per_ml: null, category: 'produce', notes_en: 'deseeded and diced', notes_fa: 'هسته‌گرفته و خرد شده', is_optional: 0, allergens: [] },
      { position: 5, name_en: 'fresh coriander', name_fa: 'گشنیز تازه', quantity: 15, unit: 'g', density_g_per_ml: null, category: 'produce', notes_en: 'chopped', notes_fa: 'خرد شده', is_optional: 0, allergens: [] },
      { position: 6, name_en: 'jalapeno', name_fa: 'فلفل هالاپینو', quantity: 10, unit: 'g', density_g_per_ml: null, category: 'produce', notes_en: 'seeded and minced', notes_fa: 'هسته‌گرفته و ریز خرد شده', is_optional: 1, allergens: [] },
      { position: 7, name_en: 'salt', name_fa: 'نمک', quantity: 4, unit: 'g', density_g_per_ml: null, category: 'spices', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 8, name_en: 'water', name_fa: 'آب', quantity: 30, unit: 'ml', density_g_per_ml: 1.0, category: 'other', notes_en: 'cold, if the guacamole needs loosening', notes_fa: 'سرد، در صورت نیاز به رقیق‌تر شدن گواکاموله', is_optional: 1, allergens: [] },
    ],
    steps: [
      {
        position: 1,
        instruction_en: 'Mash the avocados with the lime juice and salt, leaving some small chunks.',
        instruction_fa: 'آووکادوها را با آب لیموترش و نمک له کنید و چند تکه کوچک باقی بگذارید.',
        duration_minutes: 5,
        tip_en: null,
        tip_fa: null,
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 2,
        instruction_en: 'Fold in the onion, tomato, coriander and jalapeno.',
        instruction_fa: 'پیاز، گوجه‌فرنگی، گشنیز و هالاپینو را به‌آرامی مخلوط کنید.',
        duration_minutes: 5,
        tip_en: null,
        tip_fa: null,
        safety_note_en: 'Wash hands and knife after handling chilli, and keep fingers away from your eyes.',
        safety_note_fa: 'پس از کار با فلفل دست‌ها و چاقو را بشویید و دست به چشم نزنید.',
      },
      {
        position: 3,
        instruction_en: 'Taste and adjust the lime and salt.',
        instruction_fa: 'بچشید و مقدار لیموترش و نمک را تنظیم کنید.',
        duration_minutes: 2,
        tip_en: null,
        tip_fa: null,
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 4,
        instruction_en: 'Serve at once, or press cling film onto the surface to slow browning.',
        instruction_fa: 'فوراً سرو کنید یا سلفون را روی سطح آن بچسبانید تا دیرتر تیره شود.',
        duration_minutes: 3,
        tip_en: 'Avocado browns quickly in air; lime juice and tight covering help.',
        tip_fa: 'آووکادو در هوا زود تیره می‌شود؛ آب لیموترش و پوشش محکم کمک می‌کند.',
        safety_note_en: null,
        safety_note_fa: null,
      },
    ],
  },
  {
    slug: 'miso-soup',
    authorEmail: 'chef@cookella.example',
    countryCode: 'JP',
    regionSlug: 'kansai',
    categorySlug: 'soups',
    difficulty: 'easy',
    name_en: 'Miso Soup with Silken Tofu',
    name_fa: 'سوپ میسو با توفو نرم',
    summary_en: 'A light Japanese soup of miso, wakame seaweed and silken tofu.',
    summary_fa: 'سوپ سبک ژاپنی با میسو، جلبک واکامه و توفوی نرم.',
    description_en: 'A light Japanese soup of miso, wakame seaweed and silken tofu.',
    description_fa: 'سوپ سبک ژاپنی با میسو، جلبک واکامه و توفوی نرم.',
    cultural_background_en: 'Miso soup is served with most Japanese meals, often with rice and pickles. The type of miso, from white shiro-miso to dark aka-miso, changes its character.',
    cultural_background_fa: 'سوپ میسو همراه بیشتر وعده‌های ژاپنی و اغلب با برنج و ترشی سرو می‌شود. نوع میسو، از شیرو-میسوی سفید تا آکا-میسوی تیره، طعم آن را تغییر می‌دهد.',
    prep_minutes: 5,
    cook_minutes: 10,
    total_minutes: 15,
    servings: 2,
    nutrition: { calories: 90, protein_g: 7, carbs_g: 6, fat_g: 4 },
    dietary_flags: ['vegetarian', 'vegan', 'dairy-free'],
    allergens: ['soy'],
    source_attribution: 'Cookella editorial team, adapted from Japanese home cooking.',
    is_premium: 0,
    is_featured: 0,
    is_seasonal: 0,
    season: null,
    popularity_score: 78.0,
    food_rating_avg: 4.5,
    food_rating_count: 20,
    tutorial_rating_avg: 4.7,
    tutorial_rating_count: 15,
    published_at: '2026-01-24T08:00:00.000Z',
    tags: ['quick', 'traditional', 'vegetarian', 'vegan'],
    ingredients: [
      { position: 1, name_en: 'water', name_fa: 'آب', quantity: 500, unit: 'ml', density_g_per_ml: 1.0, category: 'other', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 2, name_en: 'white miso paste', name_fa: 'خمیر میسو سفید', quantity: 40, unit: 'g', density_g_per_ml: null, category: 'pantry', notes_en: null, notes_fa: null, is_optional: 0, allergens: ['soy'] },
      { position: 3, name_en: 'dried wakame', name_fa: 'جلبک واکامه خشک', quantity: 5, unit: 'g', density_g_per_ml: null, category: 'pantry', notes_en: 'soaked in cold water for 5 minutes', notes_fa: 'پنج دقیقه در آب سرد خیسانده شود', is_optional: 0, allergens: [] },
      { position: 4, name_en: 'silken tofu', name_fa: 'توفوی نرم', quantity: 100, unit: 'g', density_g_per_ml: null, category: 'protein', notes_en: 'cut into small cubes', notes_fa: 'به مکعب‌های کوچک خرد شده', is_optional: 0, allergens: ['soy'] },
      { position: 5, name_en: 'spring onion', name_fa: 'پیازچه', quantity: 20, unit: 'g', density_g_per_ml: null, category: 'produce', notes_en: 'thinly sliced', notes_fa: 'نازک برش خورده', is_optional: 0, allergens: [] },
      { position: 6, name_en: 'soy sauce', name_fa: 'سس سویا', quantity: 15, unit: 'ml', density_g_per_ml: 1.2, category: 'pantry', notes_en: 'to season', notes_fa: 'برای چاشنی', is_optional: 0, allergens: ['soy', 'gluten'] },
    ],
    steps: [
      {
        position: 1,
        instruction_en: 'Soak the wakame in cold water until rehydrated, then drain.',
        instruction_fa: 'واکامه را در آب سرد تا نرم شدن خیس کنید، سپس آبکش کنید.',
        duration_minutes: 5,
        tip_en: null,
        tip_fa: null,
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 2,
        instruction_en: 'Bring the water to a gentle simmer and add the tofu for 2 minutes.',
        instruction_fa: 'آب را به جوش ملایم برسانید و توفو را ۲ دقیقه در آن گرم کنید.',
        duration_minutes: 2,
        tip_en: null,
        tip_fa: null,
        safety_note_en: 'Serve the soup hot, but never boil it hard once the miso is added.',
        safety_note_fa: 'سوپ را داغ سرو کنید، اما پس از افزودن میسو هرگز شدید نجوشانید.',
      },
      {
        position: 3,
        instruction_en: 'Remove from the heat, whisk in the miso, add the wakame and spring onion and serve immediately.',
        instruction_fa: 'از حرارت بردارید، میسو را با هم‌زن حل کنید، واکامه و پیازچه را اضافه کنید و فوراً سرو کنید.',
        duration_minutes: 3,
        tip_en: 'Add miso off the heat to keep its aroma and live cultures.',
        tip_fa: 'میسو را دور از حرارت اضافه کنید تا عطر و کشت‌های زنده آن حفظ شود.',
        safety_note_en: null,
        safety_note_fa: null,
      },
    ],
  },
  {
    slug: 'pistachio-baklava',
    authorEmail: 'chef@cookella.example',
    countryCode: 'TR',
    regionSlug: 'gaziantep',
    categorySlug: 'desserts',
    difficulty: 'hard',
    name_en: 'Pistachio Baklava',
    name_fa: 'باقلوا با پسته',
    summary_en: 'Layers of crisp filo filled with pistachios and walnuts, soaked in lemon syrup.',
    summary_fa: 'لایه‌های ترد خمیر یوفکا با پسته و گردو که در شربت لیمو غوطه‌ور می‌شود.',
    description_en: 'Layers of crisp filo filled with pistachios and walnuts, soaked in lemon syrup.',
    description_fa: 'لایه‌های ترد خمیر یوفکا با پسته و گردو که در شربت لیمو غوطه‌ور می‌شود.',
    cultural_background_en: 'Baklava is a shared heritage of the former Ottoman world, with regional variations in Gaziantep and across the Middle East. It is a fixture of celebrations and holidays.',
    cultural_background_fa: 'باقلوا میراثی مشترک در جهان عثمانی پیشین است و در غازی‌عنتاب و سراسر خاورمیانه نسخه‌های گوناگونی دارد. این شیرینی از ارکان جشن‌ها و تعطیلات است.',
    prep_minutes: 40,
    cook_minutes: 35,
    total_minutes: 75,
    servings: 12,
    nutrition: { calories: 310, protein_g: 5, carbs_g: 30, fat_g: 20 },
    dietary_flags: ['vegetarian'],
    allergens: ['gluten', 'milk', 'nuts'],
    source_attribution: 'Cookella editorial team, adapted from Gaziantep home cooking.',
    is_premium: 1,
    is_featured: 0,
    is_seasonal: 0,
    season: null,
    popularity_score: 80.0,
    food_rating_avg: 4.7,
    food_rating_count: 18,
    tutorial_rating_avg: 4.3,
    tutorial_rating_count: 9,
    published_at: '2026-01-26T08:00:00.000Z',
    tags: ['traditional', 'holiday', 'vegetarian'],
    ingredients: [
      { position: 1, name_en: 'filo pastry', name_fa: 'خمیر یوفکا', quantity: 400, unit: 'g', density_g_per_ml: null, category: 'pantry', notes_en: 'thawed if frozen', notes_fa: 'در صورت انجماد یخ‌زدایی شده', is_optional: 0, allergens: ['gluten'] },
      { position: 2, name_en: 'shelled walnuts', name_fa: 'مغز گردو', quantity: 250, unit: 'g', density_g_per_ml: null, category: 'protein', notes_en: 'finely chopped', notes_fa: 'ریز خرد شده', is_optional: 0, allergens: ['nuts'] },
      { position: 3, name_en: 'shelled pistachios', name_fa: 'مغز پسته', quantity: 100, unit: 'g', density_g_per_ml: null, category: 'protein', notes_en: 'half ground, half chopped', notes_fa: 'نیمی آسیاب و نیمی خرد شده', is_optional: 0, allergens: ['nuts'] },
      { position: 4, name_en: 'butter', name_fa: 'کره', quantity: 200, unit: 'g', density_g_per_ml: null, category: 'dairy', notes_en: 'melted', notes_fa: 'آب شده', is_optional: 0, allergens: ['milk'] },
      { position: 5, name_en: 'sugar', name_fa: 'شکر', quantity: 250, unit: 'g', density_g_per_ml: null, category: 'pantry', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 6, name_en: 'water', name_fa: 'آب', quantity: 200, unit: 'ml', density_g_per_ml: 1.0, category: 'other', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 7, name_en: 'lemon juice', name_fa: 'آب لیموترش', quantity: 15, unit: 'ml', density_g_per_ml: 1.0, category: 'produce', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 8, name_en: 'ground cinnamon', name_fa: 'دارچین آسیاب‌شده', quantity: 3, unit: 'g', density_g_per_ml: null, category: 'spices', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
    ],
    steps: [
      {
        position: 1,
        instruction_en: 'Make the syrup: boil the sugar, water and lemon juice for 10 minutes, then set aside to cool.',
        instruction_fa: 'شربت را آماده کنید: شکر، آب و آب لیموترش را ۱۰ دقیقه بجوشانید، سپس کنار بگذارید تا خنک شود.',
        duration_minutes: 10,
        tip_en: null,
        tip_fa: null,
        safety_note_en: 'The syrup is boiling hot; let it cool before pouring over the pastry to avoid spitting.',
        safety_note_fa: 'شربت بسیار داغ است؛ پیش از ریختن روی شیرینی بگذارید خنک شود تا نپاشد.',
      },
      {
        position: 2,
        instruction_en: 'Butter a baking tray and layer half the filo sheets, brushing each with melted butter.',
        instruction_fa: 'سینی فر را چرب کنید و نیمی از ورقه‌های یوفکا را بچینید و هر ورقه را با کره آب‌شده چرب کنید.',
        duration_minutes: 15,
        tip_en: null,
        tip_fa: null,
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 3,
        instruction_en: 'Scatter the walnut, pistachio and cinnamon filling, then layer the remaining filo, brushing each sheet with butter.',
        instruction_fa: 'مخلوط گردو، پسته و دارچین را روی آن بپاشید، سپس باقی یوفکا را بچینید و هر ورقه را با کره چرب کنید.',
        duration_minutes: 15,
        tip_en: null,
        tip_fa: null,
        safety_note_en: 'Baklava contains both nuts and gluten; check labels and warn guests with allergies.',
        safety_note_fa: 'باقلوا هم مغز و هم گلوتن دارد؛ برچسب‌ها را بررسی کنید و مهمانان دارای آلرژی را آگاه کنید.',
      },
      {
        position: 4,
        instruction_en: 'Cut into diamonds and bake at 180°C until golden, about 30–35 minutes.',
        instruction_fa: 'به شکل لوزی برش بزنید و در دمای ۱۸۰ درجه سلسیوس حدود ۳۰ تا ۳۵ دقیقه تا طلایی شدن بپزید.',
        duration_minutes: 35,
        tip_en: null,
        tip_fa: null,
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 5,
        instruction_en: 'Pour the cooled syrup over the hot baklava and rest for at least one hour before serving.',
        instruction_fa: 'شربت خنک‌شده را روی باقلوا‌ی داغ بریزید و دست‌کم یک ساعت پیش از سرو استراحت دهید.',
        duration_minutes: 60,
        tip_en: 'Hot pastry and cool syrup absorb best, keeping every layer crisp.',
        tip_fa: 'شیرینی داغ و شربت خنک بهترین جذب را دارند و لایه‌ها را ترد نگه می‌دارند.',
        safety_note_en: null,
        safety_note_fa: null,
      },
    ],
  },
  {
    slug: 'fesenjan',
    authorEmail: 'chef@cookella.example',
    countryCode: 'IR',
    regionSlug: 'gilan',
    categorySlug: 'main-courses',
    difficulty: 'medium',
    name_en: 'Fesenjan (Walnut and Pomegranate Chicken)',
    name_fa: 'فسنجان',
    summary_en: 'Silky walnut and pomegranate molasses stew with tender chicken.',
    summary_fa: 'خورش مخملی گردو و رب انار با گوشت مرغ نرم.',
    description_en: 'A rich northern Persian stew of ground walnuts and pomegranate molasses, slowly simmered with chicken until thick and glossy.',
    description_fa: 'خورش غنی شمال ایران از گردوی آسیاب‌شده و رب انار که آرام با مرغ می‌پزد تا غلیظ و براق شود.',
    cultural_background_en: 'Fesenjan is a celebratory Gilan dish served at weddings and Nowruz. Its sweet-and-sour balance depends on the walnuts and pomegranate molasses, not on added sugar alone.',
    cultural_background_fa: 'فسنجان غذایی جشنانه از گیلان است که در عروسی‌ها و نوروز سرو می‌شود. تعادل شیرین و ترش آن به گردو و رب انار بستگی دارد، نه تنها به شکر.',
    prep_minutes: 25,
    cook_minutes: 75,
    total_minutes: 100,
    servings: 4,
    nutrition: { calories: 520, protein_g: 32, carbs_g: 28, fat_g: 34 },
    dietary_flags: ['gluten-free', 'dairy-free'],
    allergens: ['nuts'],
    source_attribution: 'Cookella editorial team, adapted from classic home cooking.',
    is_premium: 0,
    is_featured: 1,
    is_seasonal: 0,
    season: null,
    popularity_score: 89.4,
    food_rating_avg: 4.7,
    food_rating_count: 19,
    tutorial_rating_avg: 4.5,
    tutorial_rating_count: 12,
    published_at: '2026-02-01T08:00:00.000Z',
    tags: ['traditional', 'one-pot', 'high-protein', 'gluten-free'],
    ingredients: [
      { position: 1, name_en: 'chicken thighs', name_fa: 'ران مرغ', quantity: 700, unit: 'g', density_g_per_ml: null, category: 'protein', notes_en: 'boneless, cut into large pieces', notes_fa: 'بدون استخوان، به قطعات درشت', is_optional: 0, allergens: [] },
      { position: 2, name_en: 'shelled walnuts', name_fa: 'مغز گردو', quantity: 250, unit: 'g', density_g_per_ml: null, category: 'protein', notes_en: 'finely ground', notes_fa: 'ریز آسیاب شده', is_optional: 0, allergens: ['nuts'] },
      { position: 3, name_en: 'onion', name_fa: 'پیاز', quantity: 1, unit: 'count', density_g_per_ml: null, category: 'produce', notes_en: 'finely chopped', notes_fa: 'ریز خرد شده', is_optional: 0, allergens: [] },
      { position: 4, name_en: 'pomegranate molasses', name_fa: 'رب انار', quantity: 120, unit: 'ml', density_g_per_ml: 1.3, category: 'pantry', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 5, name_en: 'vegetable oil', name_fa: 'روغن مایع', quantity: 30, unit: 'ml', density_g_per_ml: 0.92, category: 'pantry', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 6, name_en: 'water', name_fa: 'آب', quantity: 400, unit: 'ml', density_g_per_ml: 1.0, category: 'other', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 7, name_en: 'sugar', name_fa: 'شکر', quantity: 20, unit: 'g', density_g_per_ml: null, category: 'pantry', notes_en: 'only if the molasses is very sour', notes_fa: 'فقط اگر رب انار خیلی ترش باشد', is_optional: 1, allergens: [] },
      { position: 8, name_en: 'salt', name_fa: 'نمک', quantity: 6, unit: 'g', density_g_per_ml: null, category: 'spices', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
    ],
    steps: [
      {
        position: 1,
        instruction_en: 'Grind the walnuts in a food processor until fine but still slightly grainy, then fry the onion in the oil until golden.',
        instruction_fa: 'گردوها را در غذاساز تا حد ریز اما کمی دانه‌دار آسیاب کنید، سپس پیاز را در روغن تا طلایی شدن سرخ کنید.',
        duration_minutes: 6,
        tip_en: 'Over-grinding the walnuts releases oil and turns the sauce bitter.',
        tip_fa: 'آسیاب بیش از حد گردو روغن آن را آزاد می‌کند و سس را تلخ می‌کند.',
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 2,
        instruction_en: 'Add the chicken and brown on all sides, then pour in the water and bring to a gentle simmer.',
        instruction_fa: 'مرغ را اضافه کنید و همه طرف‌ها را تفت دهید، سپس آب را بریزید و به جوش ملایم برسانید.',
        duration_minutes: 10,
        tip_en: null,
        tip_fa: null,
        safety_note_en: 'Chicken must be cooked through before serving; the simmer continues for another hour.',
        safety_note_fa: 'مرغ باید پیش از سرو کامل بپزد؛ پخت ملایم یک ساعت دیگر ادامه دارد.',
      },
      {
        position: 3,
        instruction_en: 'Stir in the ground walnuts and pomegranate molasses, cover and simmer over low heat for 45 minutes, stirring now and then so the walnuts do not catch.',
        instruction_fa: 'گردوی آسیاب‌شده و رب انار را هم بزنید، در قابلمه را بگذارید و ۴۵ دقیقه روی حرارت کم بجوشانید و گاهی هم بزنید تا گردو ته نگیرد.',
        duration_minutes: 45,
        tip_en: 'The stew is ready when the oil from the walnuts rises to the surface.',
        tip_fa: 'خورش وقتی آماده است که روغن گردو روی سطح آن بیاید.',
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 4,
        instruction_en: 'Taste, add a little sugar only if needed, season with salt and serve hot with steamed rice.',
        instruction_fa: 'بچشید، در صورت نیاز کمی شکر بیفزایید، با نمک چاشنی کنید و داغ با برنج سرو کنید.',
        duration_minutes: 15,
        tip_en: null,
        tip_fa: null,
        safety_note_en: null,
        safety_note_fa: null,
      },
    ],
  },
  {
    slug: 'ash-reshteh',
    authorEmail: 'chef@cookella.example',
    countryCode: 'IR',
    regionSlug: 'tehran',
    categorySlug: 'soups',
    difficulty: 'medium',
    name_en: 'Ash Reshteh (Persian Noodle and Herb Soup)',
    name_fa: 'آش رشته',
    summary_en: 'Thick herb, bean and noodle soup topped with fried mint and kashk.',
    summary_fa: 'سوپ غلیظ سبزی، حبوبات و رشته با نعناع سرخ‌شده و کشک.',
    description_en: 'A hearty Persian soup of chickpeas, kidney beans, fresh herbs and reshteh noodles, finished with garlicky fried mint and a swirl of kashk.',
    description_fa: 'سوپ سیرکننده ایرانی از نخود، لوبیا قرمز، سبزی‌های تازه و رشته که با نعناع داغ و کشک تمام می‌شود.',
    cultural_background_en: 'Ash reshteh is traditionally served on Nowruz and at family gatherings. The noodles symbolise wishes for a tangled, plentiful year ahead.',
    cultural_background_fa: 'آش رشته را به طور سنتی در نوروز و دورهمی‌های خانوادگی سرو می‌کنند. رشته‌ها نماد آرزوی سالی پربرکت و گره‌خورده به هم هستند.',
    prep_minutes: 30,
    cook_minutes: 70,
    total_minutes: 100,
    servings: 6,
    nutrition: { calories: 310, protein_g: 14, carbs_g: 44, fat_g: 9 },
    dietary_flags: ['vegetarian'],
    allergens: ['gluten', 'milk'],
    source_attribution: 'Cookella editorial team, adapted from classic home cooking.',
    is_premium: 0,
    is_featured: 0,
    is_seasonal: 1,
    season: null,
    popularity_score: 86.2,
    food_rating_avg: 4.6,
    food_rating_count: 23,
    tutorial_rating_avg: 4.4,
    tutorial_rating_count: 14,
    published_at: '2026-02-03T08:00:00.000Z',
    tags: ['traditional', 'vegetarian', 'holiday', 'one-pot'],
    ingredients: [
      { position: 1, name_en: 'water', name_fa: 'آب', quantity: 1500, unit: 'ml', density_g_per_ml: 1.0, category: 'other', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 2, name_en: 'vegetable oil', name_fa: 'روغن مایع', quantity: 40, unit: 'ml', density_g_per_ml: 0.92, category: 'pantry', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 3, name_en: 'onion', name_fa: 'پیاز', quantity: 2, unit: 'count', density_g_per_ml: null, category: 'produce', notes_en: 'one chopped, one sliced for frying', notes_fa: 'یکی خرد شده، یکی خلال برای سرخ کردن', is_optional: 0, allergens: [] },
      { position: 4, name_en: 'chickpeas', name_fa: 'نخود', quantity: 150, unit: 'g', density_g_per_ml: null, category: 'pantry', notes_en: 'soaked overnight', notes_fa: 'از شب قبل خیسانده شده', is_optional: 0, allergens: [] },
      { position: 5, name_en: 'red kidney beans', name_fa: 'لوبیا قرمز', quantity: 150, unit: 'g', density_g_per_ml: null, category: 'pantry', notes_en: 'soaked overnight', notes_fa: 'از شب قبل خیسانده شده', is_optional: 0, allergens: [] },
      { position: 6, name_en: 'fresh parsley', name_fa: 'جعفری تازه', quantity: 100, unit: 'g', density_g_per_ml: null, category: 'produce', notes_en: 'chopped', notes_fa: 'خرد شده', is_optional: 0, allergens: [] },
      { position: 7, name_en: 'fresh coriander', name_fa: 'گشنیز تازه', quantity: 100, unit: 'g', density_g_per_ml: null, category: 'produce', notes_en: 'chopped', notes_fa: 'خرد شده', is_optional: 0, allergens: [] },
      { position: 8, name_en: 'fresh chives', name_fa: 'تره تازه', quantity: 100, unit: 'g', density_g_per_ml: null, category: 'produce', notes_en: 'chopped', notes_fa: 'خرد شده', is_optional: 0, allergens: [] },
      { position: 9, name_en: 'dried dill', name_fa: 'شوید خشک', quantity: 30, unit: 'g', density_g_per_ml: null, category: 'spices', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 10, name_en: 'reshteh noodles', name_fa: 'رشته آشی', quantity: 150, unit: 'g', density_g_per_ml: null, category: 'pantry', notes_en: 'broken in half', notes_fa: 'از وسط شکسته شده', is_optional: 0, allergens: ['gluten'] },
      { position: 11, name_en: 'dried mint', name_fa: 'نعناع خشک', quantity: 10, unit: 'g', density_g_per_ml: null, category: 'spices', notes_en: 'for the topping', notes_fa: 'برای تزیین', is_optional: 0, allergens: [] },
      { position: 12, name_en: 'turmeric', name_fa: 'زردچوبه', quantity: 4, unit: 'g', density_g_per_ml: null, category: 'spices', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 13, name_en: 'salt', name_fa: 'نمک', quantity: 8, unit: 'g', density_g_per_ml: null, category: 'spices', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 14, name_en: 'kashk', name_fa: 'کشک', quantity: 100, unit: 'g', density_g_per_ml: null, category: 'dairy', notes_en: 'for serving', notes_fa: 'برای سرو', is_optional: 0, allergens: ['milk'] },
    ],
    steps: [
      {
        position: 1,
        instruction_en: 'Fry the chopped onion in half the oil with the turmeric until soft, then add the drained chickpeas and beans and the water.',
        instruction_fa: 'پیاز خردشده را با نیمی از روغن و زردچوبه تا نرم شدن سرخ کنید، سپس نخود و لوبیای آبکش‌شده و آب را بیفزایید.',
        duration_minutes: 8,
        tip_en: null,
        tip_fa: null,
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 2,
        instruction_en: 'Simmer for 45 minutes until the beans are tender, then stir in the herbs and cook for 10 minutes more.',
        instruction_fa: '۴۵ دقیقه بجوشانید تا حبوبات نرم شوند، سپس سبزی‌ها را بیفزایید و ۱۰ دقیقه دیگر بپزید.',
        duration_minutes: 45,
        tip_en: 'Keep the pot at a gentle simmer so the beans keep their shape.',
        tip_fa: 'قابلمه را روی حرارت ملایم نگه دارید تا حبوبات شکل خود را حفظ کنند.',
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 3,
        instruction_en: 'Add the noodles and salt and cook for 8 minutes, stirring often so the noodles do not stick, until the soup is thick.',
        instruction_fa: 'رشته و نمک را اضافه کنید و ۸ دقیقه بپزید و مرتب هم بزنید تا رشته‌ها به هم نچسبند و آش غلیظ شود.',
        duration_minutes: 8,
        tip_en: null,
        tip_fa: null,
        safety_note_en: 'Noodles swell and release steam; stir carefully to avoid splashing.',
        safety_note_fa: 'رشته‌ها ورم می‌کنند و بخار آزاد می‌شود؛ برای جلوگیری از پاشیدن آب با احتیاط هم بزنید.',
      },
      {
        position: 4,
        instruction_en: 'Fry the sliced onion and dried mint in the remaining oil until crisp and fragrant, then ladle the soup into bowls and top with the mint oil and kashk.',
        instruction_fa: 'پیاز خلالی و نعناع خشک را در باقی روغن تا ترد و معطر شدن سرخ کنید، سپس آش را در کاسه‌ها بریزید و با نعناع داغ و کشک تزیین کنید.',
        duration_minutes: 6,
        tip_en: 'Add the kashk at the table so everyone can season their own bowl.',
        tip_fa: 'کشک را سر سفره اضافه کنید تا هر کس به سلیقه خودش چاشنی کند.',
        safety_note_en: null,
        safety_note_fa: null,
      },
    ],
  },
  {
    slug: 'risotto-alla-milanese',
    authorEmail: 'chef@cookella.example',
    countryCode: 'IT',
    regionSlug: null,
    categorySlug: 'main-courses',
    difficulty: 'medium',
    name_en: 'Risotto alla Milanese (Saffron Risotto)',
    name_fa: 'ریزوتوی زعفرانی میلانی',
    summary_en: 'Creamy saffron risotto finished with butter and parmesan.',
    summary_fa: 'ریزوتوی خامه‌ای زعفرانی که با کره و پارمزان تمام می‌شود.',
    description_en: 'A glossy northern Italian risotto coloured and perfumed with saffron, enriched with butter and parmesan at the end.',
    description_fa: 'ریزوتوی براق شمال ایتالیا که با زعفران رنگ و عطر می‌گیرد و در پایان با کره و پارمزان غنی می‌شود.',
    cultural_background_en: 'Risotto alla Milanese is a symbol of Milanese cooking. Its golden colour is traditionally achieved with saffron threads, and the final vigorous stirring is called mantecatura.',
    cultural_background_fa: 'ریزوتوی میلانی نماد آشپزی میلان است. رنگ طلایی آن به طور سنتی با زعفران به دست می‌آید و هم زدن شدید پایانی را مانتکاتورا می‌نامند.',
    prep_minutes: 10,
    cook_minutes: 30,
    total_minutes: 40,
    servings: 4,
    nutrition: { calories: 430, protein_g: 11, carbs_g: 58, fat_g: 17 },
    dietary_flags: ['vegetarian', 'gluten-free'],
    allergens: ['milk'],
    source_attribution: 'Cookella editorial team, adapted from classic home cooking.',
    is_premium: 0,
    is_featured: 0,
    is_seasonal: 0,
    season: null,
    popularity_score: 85.3,
    food_rating_avg: 4.6,
    food_rating_count: 17,
    tutorial_rating_avg: 4.7,
    tutorial_rating_count: 11,
    published_at: '2026-02-05T08:00:00.000Z',
    tags: ['traditional', 'vegetarian', 'gluten-free', 'one-pot'],
    ingredients: [
      { position: 1, name_en: 'arborio rice', name_fa: 'برنج آربوریو', quantity: 280, unit: 'g', density_g_per_ml: 0.78, category: 'pantry', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 2, name_en: 'vegetable stock', name_fa: 'آب سبزیجات', quantity: 900, unit: 'ml', density_g_per_ml: 1.0, category: 'other', notes_en: 'kept hot', notes_fa: 'گرم نگه داشته شود', is_optional: 0, allergens: [] },
      { position: 3, name_en: 'onion', name_fa: 'پیاز', quantity: 1, unit: 'count', density_g_per_ml: null, category: 'produce', notes_en: 'finely chopped', notes_fa: 'ریز خرد شده', is_optional: 0, allergens: [] },
      { position: 4, name_en: 'olive oil', name_fa: 'روغن زیتون', quantity: 20, unit: 'ml', density_g_per_ml: 0.91, category: 'pantry', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 5, name_en: 'white wine', name_fa: 'شراب سفید', quantity: 80, unit: 'ml', density_g_per_ml: 0.99, category: 'pantry', notes_en: 'or extra stock', notes_fa: 'یا آب سبزیجات بیشتر', is_optional: 0, allergens: [] },
      { position: 6, name_en: 'saffron threads', name_fa: 'زعفران', quantity: 0.5, unit: 'g', density_g_per_ml: null, category: 'spices', notes_en: 'bloomed in a little hot stock', notes_fa: 'در کمی آب سبزیجات داغ دم شده', is_optional: 0, allergens: [] },
      { position: 7, name_en: 'butter', name_fa: 'کره', quantity: 50, unit: 'g', density_g_per_ml: null, category: 'dairy', notes_en: 'cold, cubed', notes_fa: 'سرد، مکعبی', is_optional: 0, allergens: ['milk'] },
      { position: 8, name_en: 'parmesan', name_fa: 'پنیر پارمزان', quantity: 50, unit: 'g', density_g_per_ml: null, category: 'dairy', notes_en: 'finely grated', notes_fa: 'ریز رنده شده', is_optional: 0, allergens: ['milk'] },
      { position: 9, name_en: 'salt', name_fa: 'نمک', quantity: 5, unit: 'g', density_g_per_ml: null, category: 'spices', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
    ],
    steps: [
      {
        position: 1,
        instruction_en: 'Soften the onion in the olive oil over low heat until translucent but not coloured, about 5 minutes.',
        instruction_fa: 'پیاز را در روغن زیتون روی حرارت کم حدود ۵ دقیقه تا شفاف اما بدون رنگ شدن نرم کنید.',
        duration_minutes: 5,
        tip_en: 'Do not brown the onion; the risotto should stay pale gold.',
        tip_fa: 'پیاز را طلایی نکنید؛ ریزوتو باید طلایی روشن بماند.',
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 2,
        instruction_en: 'Add the rice and toast for 2 minutes until the grains are hot and the edges look translucent, then pour in the wine and stir until it evaporates.',
        instruction_fa: 'برنج را بیفزایید و ۲ دقیقه تفت دهید تا دانه‌ها داغ شوند و لبه‌ها شفاف به نظر برسند، سپس شراب را بریزید و هم بزنید تا تبخیر شود.',
        duration_minutes: 4,
        tip_en: null,
        tip_fa: null,
        safety_note_en: 'Hot stock added to a hot pan can spatter; add it a ladle at a time.',
        safety_note_fa: 'افزودن آب سبزیجات داغ به تابه داغ ممکن است بپاشد؛ آن را ملاقه‌ملاقه اضافه کنید.',
      },
      {
        position: 3,
        instruction_en: 'Add the hot stock one ladle at a time, stirring constantly and waiting for each addition to be absorbed, for about 18 minutes, then stir in the saffron.',
        instruction_fa: 'آب سبزیجات داغ را ملاقه‌ملاقه اضافه کنید و پیوسته هم بزنید و صبر کنید تا هر بار جذب شود، حدود ۱۸ دقیقه، سپس زعفران دم‌شده را هم بزنید.',
        duration_minutes: 18,
        tip_en: 'The rice should be creamy with a slight bite in the centre.',
        tip_fa: 'برنج باید خامه‌ای باشد و در مرکز کمی ترد بماند.',
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 4,
        instruction_en: 'Remove from the heat and beat in the cold butter and parmesan until glossy, then rest for 2 minutes and serve.',
        instruction_fa: 'از روی حرارت بردارید و کره سرد و پارمزان را با شدت هم بزنید تا براق شود، سپس ۲ دقیقه استراحت دهید و سرو کنید.',
        duration_minutes: 4,
        tip_en: 'Resting the risotto before serving lets it thicken to the right consistency.',
        tip_fa: 'استراحت دادن ریزوتو پیش از سرو به آن اجازه می‌دهد به قوام مناسب برسد.',
        safety_note_en: null,
        safety_note_fa: null,
      },
    ],
  },
  {
    slug: 'tiramisu',
    authorEmail: 'chef@cookella.example',
    countryCode: 'IT',
    regionSlug: null,
    categorySlug: 'desserts',
    difficulty: 'medium',
    name_en: 'Tiramisu',
    name_fa: 'تیرامیسو',
    summary_en: 'Coffee-soaked ladyfingers layered with mascarpone cream and cocoa.',
    summary_fa: 'نان‌های بانو انگشتی خیس‌شده در قهوه، لایه‌لایه با خامه ماسکارپونه و کاکائو.',
    description_en: 'A no-bake Italian dessert of espresso-soaked savoiardi layered with a light mascarpone and cream filling, dusted with cocoa.',
    description_fa: 'دسر ایتالیایی بدون پخت از بیسکویت‌های ساوویاردی خیس‌شده در اسپرسو که با مخلوط سبک ماسکارپونه و خامه لایه‌لایه و با کاکائو پوشیده می‌شود.',
    cultural_background_en: 'Tiramisu means pick me up in Italian. It became popular in northern Italy in the 1960s and is now served chilled as a celebration dessert.',
    cultural_background_fa: 'تیرامیسو در ایتالیایی به معنای حال‌آور است. این دسر در دهه ۱۹۶۰ در شمال ایتالیا محبوب شد و امروزه سرد به عنوان دسر جشن سرو می‌شود.',
    prep_minutes: 30,
    cook_minutes: 0,
    total_minutes: 30,
    servings: 8,
    nutrition: { calories: 410, protein_g: 8, carbs_g: 38, fat_g: 26 },
    dietary_flags: ['vegetarian'],
    allergens: ['gluten', 'milk', 'egg'],
    source_attribution: 'Cookella editorial team, adapted from classic home cooking.',
    is_premium: 1,
    is_featured: 0,
    is_seasonal: 0,
    season: null,
    popularity_score: 90.1,
    food_rating_avg: 4.9,
    food_rating_count: 31,
    tutorial_rating_avg: 4.6,
    tutorial_rating_count: 18,
    published_at: '2026-02-07T08:00:00.000Z',
    tags: ['traditional', 'holiday', 'vegetarian'],
    ingredients: [
      { position: 1, name_en: 'mascarpone', name_fa: 'پنیر ماسکارپونه', quantity: 250, unit: 'g', density_g_per_ml: null, category: 'dairy', notes_en: 'cold', notes_fa: 'سرد', is_optional: 0, allergens: ['milk'] },
      { position: 2, name_en: 'egg yolks', name_fa: 'زرده تخم‌مرغ', quantity: 3, unit: 'count', density_g_per_ml: null, category: 'protein', notes_en: null, notes_fa: null, is_optional: 0, allergens: ['egg'] },
      { position: 3, name_en: 'sugar', name_fa: 'شکر', quantity: 70, unit: 'g', density_g_per_ml: null, category: 'pantry', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 4, name_en: 'espresso', name_fa: 'اسپرسو', quantity: 200, unit: 'ml', density_g_per_ml: 1.0, category: 'other', notes_en: 'cooled', notes_fa: 'خنک شده', is_optional: 0, allergens: [] },
      { position: 5, name_en: 'heavy cream', name_fa: 'خامه', quantity: 200, unit: 'ml', density_g_per_ml: 1.0, category: 'dairy', notes_en: 'whipped to soft peaks', notes_fa: 'تا قله‌های نرم هم زده شده', is_optional: 0, allergens: ['milk'] },
      { position: 6, name_en: 'whole milk', name_fa: 'شیر کامل', quantity: 60, unit: 'ml', density_g_per_ml: 1.03, category: 'dairy', notes_en: null, notes_fa: null, is_optional: 0, allergens: ['milk'] },
      { position: 7, name_en: 'ladyfingers', name_fa: 'بیسکویت بانو انگشتی', quantity: 200, unit: 'g', density_g_per_ml: null, category: 'pantry', notes_en: null, notes_fa: null, is_optional: 0, allergens: ['gluten', 'egg'] },
      { position: 8, name_en: 'cocoa powder', name_fa: 'پودر کاکائو', quantity: 15, unit: 'g', density_g_per_ml: null, category: 'pantry', notes_en: 'for dusting', notes_fa: 'برای پاشیدن', is_optional: 0, allergens: [] },
    ],
    steps: [
      {
        position: 1,
        instruction_en: 'Whisk the egg yolks with the sugar until pale and thick, then fold in the mascarpone and the milk.',
        instruction_fa: 'زرده‌ها را با شکر تا رنگ روشن و غلیظ شدن هم بزنید، سپس ماسکارپونه و شیر را آرام اضافه کنید.',
        duration_minutes: 8,
        tip_en: null,
        tip_fa: null,
        safety_note_en: 'Use fresh, clean eggs and serve the dessert chilled; raw egg is unsuitable for pregnant guests, children and anyone with a weakened immune system.',
        safety_note_fa: 'از تخم‌مرغ تازه و تمیز استفاده کنید و دسر را سرد سرو کنید؛ تخم‌مرغ خام برای مهمانان باردار، کودکان و افراد با ایمنی ضعیف مناسب نیست.',
      },
      {
        position: 2,
        instruction_en: 'Whip the cream to soft peaks and fold it into the mascarpone mixture gently with a spatula.',
        instruction_fa: 'خامه را تا قله‌های نرم هم بزنید و با کاردک به آرامی در مخلوط ماسکارپونه بیفزایید.',
        duration_minutes: 5,
        tip_en: 'Gentle folding keeps the mixture airy.',
        tip_fa: 'هم زدن آرام مخلوط را سبک و پفکی نگه می‌دارد.',
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 3,
        instruction_en: 'Dip each ladyfinger briefly in the espresso and arrange a single layer in a serving dish, then spread over half the mascarpone cream. Repeat the layers.',
        instruction_fa: 'هر بیسکویت را کوتاه در اسپرسو فرو ببرید و یک لایه در ظرف بچینید، سپس نیمی از خامه ماسکارپونه را روی آن پهن کنید. لایه‌ها را تکرار کنید.',
        duration_minutes: 10,
        tip_en: 'Dip quickly: soaked ladyfingers turn soggy.',
        tip_fa: 'سریع فرو ببرید: بیسکویت‌های خیس‌شده شل و وا رفته می‌شوند.',
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 4,
        instruction_en: 'Dust with cocoa powder, cover and chill for at least 4 hours before serving.',
        instruction_fa: 'روی آن پودر کاکائو بپاشید، بپوشانید و دست‌کم ۴ ساعت پیش از سرو در یخچال بگذارید.',
        duration_minutes: 240,
        tip_en: null,
        tip_fa: null,
        safety_note_en: null,
        safety_note_fa: null,
      },
    ],
  },
  {
    slug: 'ribollita',
    authorEmail: 'chef@cookella.example',
    countryCode: 'IT',
    regionSlug: null,
    categorySlug: 'soups',
    difficulty: 'easy',
    name_en: 'Ribollita (Tuscan Bread and Bean Soup)',
    name_fa: 'ریبولیتا (سوپ نان و لوبیای توسکانی)',
    summary_en: 'Rustic Tuscan soup of cannellini beans, cabbage and stale bread.',
    summary_fa: 'سوپ روستایی توسکانی از لوبیا کانلینی، کلم و نان خشک.',
    description_en: 'A thick, comforting Tuscan soup in which stale bread is simmered with white beans, cabbage, tomato and olive oil until it can be eaten with a spoon.',
    description_fa: 'سوپ غلیظ و دلچسب توسکانی که در آن نان خشک با لوبیای سفید، کلم، گوجه‌فرنگی و روغن زیتون می‌پزد تا با قاشق خورده شود.',
    cultural_background_en: 'Ribollita means reboiled. Originally a peasant way to use leftover bread and vegetables, it was reheated the next day and finished with a generous drizzle of olive oil.',
    cultural_background_fa: 'ریبولیتا به معنای دوباره جوشانده‌شده است. در اصل روشی روستایی برای استفاده از نان و سبزیجات باقی‌مانده بود که روز بعد دوباره گرم می‌شد و با روغن زیتون فراوان تمام می‌شد.',
    prep_minutes: 20,
    cook_minutes: 50,
    total_minutes: 70,
    servings: 6,
    nutrition: { calories: 280, protein_g: 12, carbs_g: 42, fat_g: 8 },
    dietary_flags: ['vegan', 'dairy-free'],
    allergens: ['gluten'],
    source_attribution: 'Cookella editorial team, adapted from classic home cooking.',
    is_premium: 0,
    is_featured: 0,
    is_seasonal: 1,
    season: null,
    popularity_score: 80.6,
    food_rating_avg: 4.5,
    food_rating_count: 13,
    tutorial_rating_avg: 4.3,
    tutorial_rating_count: 8,
    published_at: '2026-02-09T08:00:00.000Z',
    tags: ['traditional', 'vegan', 'one-pot', 'seasonal'],
    ingredients: [
      { position: 1, name_en: 'water', name_fa: 'آب', quantity: 1200, unit: 'ml', density_g_per_ml: 1.0, category: 'other', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 2, name_en: 'olive oil', name_fa: 'روغن زیتون', quantity: 40, unit: 'ml', density_g_per_ml: 0.91, category: 'pantry', notes_en: 'plus extra to finish', notes_fa: 'به علاوه مقداری برای پایان', is_optional: 0, allergens: [] },
      { position: 3, name_en: 'onion', name_fa: 'پیاز', quantity: 1, unit: 'count', density_g_per_ml: null, category: 'produce', notes_en: 'chopped', notes_fa: 'خرد شده', is_optional: 0, allergens: [] },
      { position: 4, name_en: 'carrots', name_fa: 'هویج', quantity: 2, unit: 'count', density_g_per_ml: null, category: 'produce', notes_en: 'peeled and diced', notes_fa: 'پوست‌کنده و مکعبی', is_optional: 0, allergens: [] },
      { position: 5, name_en: 'celery', name_fa: 'کرفس', quantity: 2, unit: 'count', density_g_per_ml: null, category: 'produce', notes_en: 'diced', notes_fa: 'مکعبی', is_optional: 0, allergens: [] },
      { position: 6, name_en: 'canned cannellini beans', name_fa: 'لوبیا کانلینی کنسروی', quantity: 400, unit: 'g', density_g_per_ml: null, category: 'pantry', notes_en: 'drained and rinsed', notes_fa: 'آبکش و شسته شده', is_optional: 0, allergens: [] },
      { position: 7, name_en: 'savoy cabbage', name_fa: 'کلم پیچ', quantity: 200, unit: 'g', density_g_per_ml: null, category: 'produce', notes_en: 'shredded', notes_fa: 'خرد شده', is_optional: 0, allergens: [] },
      { position: 8, name_en: 'tomato passata', name_fa: 'پوره گوجه‌فرنگی', quantity: 200, unit: 'g', density_g_per_ml: null, category: 'produce', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 9, name_en: 'stale bread', name_fa: 'نان خشک', quantity: 150, unit: 'g', density_g_per_ml: null, category: 'pantry', notes_en: 'crust removed, torn into chunks', notes_fa: 'پوست گرفته و تکه‌تکه', is_optional: 0, allergens: ['gluten'] },
      { position: 10, name_en: 'salt', name_fa: 'نمک', quantity: 6, unit: 'g', density_g_per_ml: null, category: 'spices', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
    ],
    steps: [
      {
        position: 1,
        instruction_en: 'Warm the olive oil in a large pot and cook the onion, carrot and celery over medium heat for 8 minutes until soft.',
        instruction_fa: 'روغن زیتون را در قابلمه بزرگ گرم کنید و پیاز، هویج و کرفس را ۸ دقیقه روی حرارت متوسط تا نرم شدن بپزید.',
        duration_minutes: 8,
        tip_en: null,
        tip_fa: null,
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 2,
        instruction_en: 'Add the cabbage and passata, stir for 2 minutes, then add the beans and water and simmer for 30 minutes.',
        instruction_fa: 'کلم و پوره گوجه‌فرنگی را اضافه کنید و ۲ دقیقه هم بزنید، سپس لوبیا و آب را بیفزایید و ۳۰ دقیقه بجوشانید.',
        duration_minutes: 32,
        tip_en: 'Crush a handful of the beans against the pot to thicken the soup.',
        tip_fa: 'مشتی از لوبیاها را به دیواره قابلمه بکوبید تا سوپ غلیظ شود.',
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 3,
        instruction_en: 'Stir in the bread, season with salt and simmer for 10 minutes until the bread breaks down into the broth.',
        instruction_fa: 'نان را هم بزنید، با نمک چاشنی کنید و ۱۰ دقیقه بجوشانید تا نان در آبگوشت حل شود.',
        duration_minutes: 10,
        tip_en: null,
        tip_fa: null,
        safety_note_en: 'The soup gets very hot and thick; stir from the bottom to stop it catching.',
        safety_note_fa: 'سوپ بسیار داغ و غلیظ می‌شود؛ از ته هم بزنید تا ته نگیرد.',
      },
      {
        position: 4,
        instruction_en: 'Rest off the heat for 10 minutes, then serve with a drizzle of olive oil.',
        instruction_fa: '۱۰ دقیقه دور از حرارت استراحت دهید، سپس با کمی روغن زیتون سرو کنید.',
        duration_minutes: 10,
        tip_en: 'Ribollita is even better reheated the next day.',
        tip_fa: 'ریبولیتا روز بعد که دوباره گرم شود حتی بهتر است.',
        safety_note_en: null,
        safety_note_fa: null,
      },
    ],
  },
  {
    slug: 'caprese-salad',
    authorEmail: 'chef@cookella.example',
    countryCode: 'IT',
    regionSlug: 'campania',
    categorySlug: 'salads',
    difficulty: 'easy',
    name_en: 'Caprese Salad',
    name_fa: 'سالاد کاپرزه',
    summary_en: 'Ripe tomatoes, fresh mozzarella and basil with olive oil and balsamic.',
    summary_fa: 'گوجه‌فرنگی رسیده، موتزارلای تازه و ریحان با روغن زیتون و بالزامیک.',
    description_en: 'A simple southern Italian salad of sliced tomatoes and fresh mozzarella layered with basil, dressed with olive oil and a few drops of balsamic vinegar.',
    description_fa: 'سالاد ساده جنوب ایتالیا از گوجه‌فرنگی ورقه‌ای و موتزارلای تازه که با ریحان لایه‌لایه و با روغن زیتون و چند قطره سرکه بالزامیک چاشنی می‌شود.',
    cultural_background_en: 'Named after the island of Capri, the salad celebrates the colours of the Italian flag: red tomato, white mozzarella and green basil. It relies entirely on the quality of its few ingredients.',
    cultural_background_fa: 'این سالاد به نام جزیره کاپری شناخته می‌شود و رنگ‌های پرچم ایتالیا را جشن می‌گیرد: گوجه قرمز، موتزارلای سفید و ریحان سبز. کیفیت مواد اندک آن همه چیز را تعیین می‌کند.',
    prep_minutes: 15,
    cook_minutes: 0,
    total_minutes: 15,
    servings: 4,
    nutrition: { calories: 260, protein_g: 16, carbs_g: 8, fat_g: 18 },
    dietary_flags: ['vegetarian', 'gluten-free'],
    allergens: ['milk'],
    source_attribution: 'Cookella editorial team, adapted from classic home cooking.',
    is_premium: 0,
    is_featured: 0,
    is_seasonal: 1,
    season: null,
    popularity_score: 82.7,
    food_rating_avg: 4.5,
    food_rating_count: 21,
    tutorial_rating_avg: 4.2,
    tutorial_rating_count: 9,
    published_at: '2026-02-11T08:00:00.000Z',
    tags: ['quick', 'vegetarian', 'gluten-free', 'seasonal'],
    ingredients: [
      { position: 1, name_en: 'ripe tomatoes', name_fa: 'گوجه‌فرنگی رسیده', quantity: 400, unit: 'g', density_g_per_ml: null, category: 'produce', notes_en: 'sliced 1 cm thick', notes_fa: 'ورقه‌های یک سانتی‌متری', is_optional: 0, allergens: [] },
      { position: 2, name_en: 'fresh mozzarella', name_fa: 'موتزارلای تازه', quantity: 250, unit: 'g', density_g_per_ml: null, category: 'dairy', notes_en: 'drained and sliced', notes_fa: 'آبکش و ورقه شده', is_optional: 0, allergens: ['milk'] },
      { position: 3, name_en: 'fresh basil', name_fa: 'ریحان تازه', quantity: 20, unit: 'g', density_g_per_ml: null, category: 'produce', notes_en: 'leaves only', notes_fa: 'فقط برگ‌ها', is_optional: 0, allergens: [] },
      { position: 4, name_en: 'olive oil', name_fa: 'روغن زیتون', quantity: 30, unit: 'ml', density_g_per_ml: 0.91, category: 'pantry', notes_en: 'extra virgin', notes_fa: 'فرابکر', is_optional: 0, allergens: [] },
      { position: 5, name_en: 'balsamic vinegar', name_fa: 'سرکه بالزامیک', quantity: 10, unit: 'ml', density_g_per_ml: 1.01, category: 'pantry', notes_en: 'optional', notes_fa: 'اختیاری', is_optional: 1, allergens: [] },
      { position: 6, name_en: 'salt', name_fa: 'نمک', quantity: 3, unit: 'g', density_g_per_ml: null, category: 'spices', notes_en: 'flaky sea salt', notes_fa: 'نمک دریاچه‌ای', is_optional: 0, allergens: [] },
      { position: 7, name_en: 'black pepper', name_fa: 'فلفل سیاه', quantity: 1, unit: 'g', density_g_per_ml: null, category: 'spices', notes_en: 'freshly ground', notes_fa: 'تازه آسیاب شده', is_optional: 0, allergens: [] },
    ],
    steps: [
      {
        position: 1,
        instruction_en: 'Slice the tomatoes and mozzarella and arrange them alternately on a serving platter.',
        instruction_fa: 'گوجه‌فرنگی و موتزارلا را ورقه کنید و به صورت یکی در میان در ظرف سرو بچینید.',
        duration_minutes: 8,
        tip_en: 'Take the mozzarella out of the fridge 20 minutes early for the best texture.',
        tip_fa: 'موتزارلا را ۲۰ دقیقه زودتر از یخچال بیرون بیاورید تا بافت بهتری داشته باشد.',
        safety_note_en: 'Fresh mozzarella is a soft cheese; anyone pregnant or with a weakened immune system should check that it is made from pasteurised milk.',
        safety_note_fa: 'موتزارلای تازه پنیر نرم است؛ افراد باردار یا دارای سیستم ایمنی ضعیف باید مطمئن شوند که از شیر پاستوریزه تهیه شده است.',
      },
      {
        position: 2,
        instruction_en: 'Tuck the basil leaves between the slices and season with salt and pepper.',
        instruction_fa: 'برگ‌های ریحان را لابه‌لای ورقه‌ها بگذارید و با نمک و فلفل چاشنی کنید.',
        duration_minutes: 2,
        tip_en: null,
        tip_fa: null,
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 3,
        instruction_en: 'Drizzle with olive oil and balsamic vinegar just before serving.',
        instruction_fa: 'درست پیش از سرو، روغن زیتون و سرکه بالزامیک را روی آن بچکانید.',
        duration_minutes: 2,
        tip_en: 'Dress at the last moment so the tomatoes do not release too much water.',
        tip_fa: 'در آخرین لحظه چاشنی بزنید تا گوجه‌ها آب زیادی پس ندهند.',
        safety_note_en: null,
        safety_note_fa: null,
      },
    ],
  },
  {
    slug: 'salsa-verde',
    authorEmail: 'chef@cookella.example',
    countryCode: 'MX',
    regionSlug: 'jalisco',
    categorySlug: 'appetizers',
    difficulty: 'easy',
    name_en: 'Salsa Verde',
    name_fa: 'سالسا ورده (سس سبز)',
    summary_en: 'Bright Mexican tomatillo salsa with coriander, lime and chilli.',
    summary_fa: 'سالسای مکزیکی تازه با گوجه‌فرنگی سبز، گشنیز، لیموترش و فلفل.',
    description_en: 'A tangy Mexican salsa of boiled or charred tomatillos blended with coriander, onion, jalapeno and lime, loosened with a splash of water.',
    description_fa: 'سالسای مکزیکی ترش و خوش‌طعم از گوجه‌فرنگی سبز پخته یا کبابی که با گشنیز، پیاز، هالاپینو و لیموترش ترکیب و با کمی آب رقیق می‌شود.',
    cultural_background_en: 'Salsa verde is a daily staple across Mexico, served with tacos, grilled meats and chips. Green tomatillos give it its characteristic tartness.',
    cultural_background_fa: 'سالسا ورده در سراسر مکزیک هر روز سر سفره است و با تاکو، گوشت کبابی و چیپس سرو می‌شود. گوجه‌فرنگی‌های سبز ترشی ویژه آن را می‌سازند.',
    prep_minutes: 10,
    cook_minutes: 10,
    total_minutes: 20,
    servings: 6,
    nutrition: { calories: 45, protein_g: 1, carbs_g: 6, fat_g: 2 },
    dietary_flags: ['vegan', 'gluten-free'],
    allergens: [],
    source_attribution: 'Cookella editorial team, adapted from classic home cooking.',
    is_premium: 0,
    is_featured: 0,
    is_seasonal: 0,
    season: null,
    popularity_score: 78.4,
    food_rating_avg: 4.4,
    food_rating_count: 15,
    tutorial_rating_avg: 4.1,
    tutorial_rating_count: 7,
    published_at: '2026-02-13T08:00:00.000Z',
    tags: ['quick', 'vegan', 'gluten-free', 'spicy'],
    ingredients: [
      { position: 1, name_en: 'tomatillos', name_fa: 'گوجه‌فرنگی سبز (توماتیلو)', quantity: 300, unit: 'g', density_g_per_ml: null, category: 'produce', notes_en: 'husks removed and rinsed', notes_fa: 'پوست کنده و شسته شده', is_optional: 0, allergens: [] },
      { position: 2, name_en: 'fresh coriander', name_fa: 'گشنیز تازه', quantity: 20, unit: 'g', density_g_per_ml: null, category: 'produce', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 3, name_en: 'jalapeno', name_fa: 'فلفل هالاپینو', quantity: 1, unit: 'count', density_g_per_ml: null, category: 'produce', notes_en: 'stem removed', notes_fa: 'ساقه گرفته شده', is_optional: 0, allergens: [] },
      { position: 4, name_en: 'garlic', name_fa: 'سیر', quantity: 1, unit: 'count', density_g_per_ml: null, category: 'produce', notes_en: 'peeled', notes_fa: 'پوست‌کنده', is_optional: 0, allergens: [] },
      { position: 5, name_en: 'onion', name_fa: 'پیاز', quantity: 40, unit: 'g', density_g_per_ml: null, category: 'produce', notes_en: 'roughly chopped', notes_fa: 'درشت خرد شده', is_optional: 0, allergens: [] },
      { position: 6, name_en: 'water', name_fa: 'آب', quantity: 60, unit: 'ml', density_g_per_ml: 1.0, category: 'other', notes_en: 'to loosen the salsa', notes_fa: 'برای رقیق کردن سالسا', is_optional: 0, allergens: [] },
      { position: 7, name_en: 'olive oil', name_fa: 'روغن زیتون', quantity: 15, unit: 'ml', density_g_per_ml: 0.91, category: 'pantry', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 8, name_en: 'lime juice', name_fa: 'آب لیموترش', quantity: 15, unit: 'ml', density_g_per_ml: 1.0, category: 'produce', notes_en: 'freshly squeezed', notes_fa: 'تازه گرفته شده', is_optional: 0, allergens: [] },
      { position: 9, name_en: 'salt', name_fa: 'نمک', quantity: 4, unit: 'g', density_g_per_ml: null, category: 'spices', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
    ],
    steps: [
      {
        position: 1,
        instruction_en: 'Simmer the tomatillos, jalapeno and garlic in a small pan of water for 8 minutes until the tomatillos soften and turn pale green.',
        instruction_fa: 'گوجه‌فرنگی‌های سبز، هالاپینو و سیر را ۸ دقیقه در قابلمه کوچکی از آب بجوشانید تا توماتیلوها نرم و سبز روشن شوند.',
        duration_minutes: 8,
        tip_en: 'You can also char them on a dry griddle for a smokier salsa.',
        tip_fa: 'می‌توانید آن‌ها را روی تابه خشک کباب کنید تا سالسا دودی‌تر شود.',
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 2,
        instruction_en: 'Drain and blend with the coriander, onion, lime juice, water, olive oil and salt until almost smooth.',
        instruction_fa: 'آبکش کنید و با گشنیز، پیاز، آب لیموترش، آب، روغن زیتون و نمک تا حد صاف شدن مخلوط کنید.',
        duration_minutes: 3,
        tip_en: null,
        tip_fa: null,
        safety_note_en: 'Hot liquid can escape the blender; vent the lid with a folded cloth.',
        safety_note_fa: 'مایع داغ می‌تواند از مخلوط‌کن بیرون بزند؛ در آن را با پارچه‌ای تاشده کمی باز بگذارید.',
      },
      {
        position: 3,
        instruction_en: 'Taste and adjust the salt and lime, then serve cool or at room temperature.',
        instruction_fa: 'بچشید و نمک و لیموترش را تنظیم کنید، سپس سرد یا در دمای اتاق سرو کنید.',
        duration_minutes: 2,
        tip_en: 'Salsa verde keeps in the fridge for up to three days.',
        tip_fa: 'سالسا ورده تا سه روز در یخچال می‌ماند.',
        safety_note_en: null,
        safety_note_fa: null,
      },
    ],
  },
  {
    slug: 'huevos-rancheros',
    authorEmail: 'chef@cookella.example',
    countryCode: 'MX',
    regionSlug: 'oaxaca',
    categorySlug: 'breakfast',
    difficulty: 'easy',
    name_en: 'Huevos Rancheros',
    name_fa: 'اووس رانچروس (تخم‌مرغ روستایی)',
    summary_en: 'Fried eggs on warm tortillas with black beans and tomato salsa.',
    summary_fa: 'تخم‌مرغ سرخ‌شده روی تورتیلای گرم با لوبیا سیاه و سالسای گوجه‌فرنگی.',
    description_en: 'A classic Mexican breakfast: corn tortillas topped with black beans, fried eggs and a warm tomato and chilli sauce, finished with fresh coriander.',
    description_fa: 'صبحانه کلاسیک مکزیکی: تورتیلای ذرت که با لوبیا سیاه، تخم‌مرغ سرخ‌شده و سس گرم گوجه‌فرنگی و فلفل پوشیده و با گشنیز تازه تمام می‌شود.',
    cultural_background_en: 'Huevos rancheros originated as a ranch breakfast in rural Mexico, built from staples every kitchen kept: tortillas, beans, eggs and chilli sauce.',
    cultural_background_fa: 'اووس رانچروس در اصل صبحانه مزرعه‌داران در روستاهای مکزیک بود که از مواد همیشگی هر آشپزخانه ساخته می‌شد: تورتیلا، لوبیا، تخم‌مرغ و سس فلفل.',
    prep_minutes: 10,
    cook_minutes: 15,
    total_minutes: 25,
    servings: 2,
    nutrition: { calories: 480, protein_g: 22, carbs_g: 48, fat_g: 22 },
    dietary_flags: ['vegetarian', 'gluten-free'],
    allergens: ['egg', 'milk'],
    source_attribution: 'Cookella editorial team, adapted from classic home cooking.',
    is_premium: 0,
    is_featured: 0,
    is_seasonal: 0,
    season: null,
    popularity_score: 83.9,
    food_rating_avg: 4.6,
    food_rating_count: 18,
    tutorial_rating_avg: 4.3,
    tutorial_rating_count: 10,
    published_at: '2026-02-15T08:00:00.000Z',
    tags: ['quick', 'vegetarian', 'gluten-free', 'spicy'],
    ingredients: [
      { position: 1, name_en: 'corn tortillas', name_fa: 'تورتیلای ذرت', quantity: 4, unit: 'count', density_g_per_ml: null, category: 'pantry', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 2, name_en: 'eggs', name_fa: 'تخم‌مرغ', quantity: 4, unit: 'count', density_g_per_ml: null, category: 'protein', notes_en: null, notes_fa: null, is_optional: 0, allergens: ['egg'] },
      { position: 3, name_en: 'black beans', name_fa: 'لوبیا سیاه', quantity: 200, unit: 'g', density_g_per_ml: null, category: 'pantry', notes_en: 'cooked, warmed', notes_fa: 'پخته و گرم شده', is_optional: 0, allergens: [] },
      { position: 4, name_en: 'tomato passata', name_fa: 'پوره گوجه‌فرنگی', quantity: 200, unit: 'g', density_g_per_ml: null, category: 'produce', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 5, name_en: 'onion', name_fa: 'پیاز', quantity: 1, unit: 'count', density_g_per_ml: null, category: 'produce', notes_en: 'half chopped, half sliced', notes_fa: 'نیمی خرد، نیمی خلال', is_optional: 0, allergens: [] },
      { position: 6, name_en: 'jalapeno', name_fa: 'فلفل هالاپینو', quantity: 1, unit: 'count', density_g_per_ml: null, category: 'produce', notes_en: 'finely chopped', notes_fa: 'ریز خرد شده', is_optional: 0, allergens: [] },
      { position: 7, name_en: 'vegetable oil', name_fa: 'روغن مایع', quantity: 30, unit: 'ml', density_g_per_ml: 0.92, category: 'pantry', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 8, name_en: 'water', name_fa: 'آب', quantity: 100, unit: 'ml', density_g_per_ml: 1.0, category: 'other', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 9, name_en: 'fresh coriander', name_fa: 'گشنیز تازه', quantity: 10, unit: 'g', density_g_per_ml: null, category: 'produce', notes_en: 'chopped', notes_fa: 'خرد شده', is_optional: 0, allergens: [] },
      { position: 10, name_en: 'salt', name_fa: 'نمک', quantity: 4, unit: 'g', density_g_per_ml: null, category: 'spices', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
    ],
    steps: [
      {
        position: 1,
        instruction_en: 'Fry the chopped onion and jalapeno in half the oil for 3 minutes, add the passata and water and simmer for 8 minutes until slightly thickened, then season with salt.',
        instruction_fa: 'پیاز خردشده و هالاپینو را با نیمی از روغن ۳ دقیقه سرخ کنید، پوره گوجه و آب را بیفزایید و ۸ دقیقه تا کمی غلیظ شدن بجوشانید، سپس با نمک چاشنی کنید.',
        duration_minutes: 11,
        tip_en: null,
        tip_fa: null,
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 2,
        instruction_en: 'Warm the tortillas in a dry pan for 30 seconds a side, wrap them in a clean towel and set aside.',
        instruction_fa: 'تورتیلاها را در تابه خشک هر طرف ۳۰ ثانیه گرم کنید، در حوله‌ای تمیز بپیچید و کنار بگذارید.',
        duration_minutes: 3,
        tip_en: null,
        tip_fa: null,
        safety_note_en: 'Tortillas scorch quickly; keep the heat medium and turn them with tongs.',
        safety_note_fa: 'تورتیلاها زود می‌سوزند؛ حرارت را متوسط نگه دارید و آن‌ها را با انبر برگردانید.',
      },
      {
        position: 3,
        instruction_en: 'Fry the eggs in the remaining oil until the whites are set and the edges are crisp.',
        instruction_fa: 'تخم‌مرغ‌ها را در باقی روغن تا سفت شدن سفیده و ترد شدن لبه‌ها سرخ کنید.',
        duration_minutes: 4,
        tip_en: null,
        tip_fa: null,
        safety_note_en: 'Hot oil may spit; crack the eggs into a bowl first and slide them in away from you.',
        safety_note_fa: 'روغن داغ ممکن است بپاشد؛ تخم‌مرغ‌ها را ابتدا در کاسه بشکنید و دور از خود داخل تابه بلغزانید.',
      },
      {
        position: 4,
        instruction_en: 'Place two tortillas on each plate, spread with black beans, top with two eggs and spoon over the warm salsa, then scatter with coriander.',
        instruction_fa: 'دو تورتیلا در هر بشقاب بگذارید، لوبیا سیاه را روی آن پهن کنید، دو تخم‌مرغ روی آن قرار دهید و سالسای گرم را با قاشق بریزید، سپس گشنیز بپاشید.',
        duration_minutes: 3,
        tip_en: 'Serve immediately while the tortillas are still warm.',
        tip_fa: 'فوراً و در حالی که تورتیلاها هنوز گرم هستند سرو کنید.',
        safety_note_en: null,
        safety_note_fa: null,
      },
    ],
  },
  {
    slug: 'tres-leches-cake',
    authorEmail: 'chef@cookella.example',
    countryCode: 'MX',
    regionSlug: null,
    categorySlug: 'desserts',
    difficulty: 'medium',
    name_en: 'Tres Leches Cake',
    name_fa: 'کیک تره لچس (کیک سه شیر)',
    summary_en: 'Airy sponge cake soaked in three milks and topped with whipped cream.',
    summary_fa: 'کیک اسفنجی سبک که در سه نوع شیر خیسانده و با خامه فرم‌گرفته پوشیده می‌شود.',
    description_en: 'A light sponge cake pricked and soaked with a mixture of whole milk, sweetened condensed milk and cream, then chilled and covered with whipped cream and cinnamon.',
    description_fa: 'کیک اسفنجی سبک که سوراخ شده و با مخلوط شیر کامل، شیر تغلیظ‌شده شیرین و خامه خیسانده می‌شود، سپس سرد شده و با خامه و دارچین پوشانده می‌شود.',
    cultural_background_en: 'Tres leches cake is popular throughout Latin America, with many countries claiming its origin. In Mexico it is a favourite at birthdays and family celebrations.',
    cultural_background_fa: 'کیک تره لچس در سراسر آمریکای لاتین محبوب است و کشورهای بسیاری آن را از خود می‌دانند. در مکزیک این کیک در تولدها و جشن‌های خانوادگی بسیار محبوب است.',
    prep_minutes: 25,
    cook_minutes: 30,
    total_minutes: 55,
    servings: 10,
    nutrition: { calories: 390, protein_g: 9, carbs_g: 46, fat_g: 19 },
    dietary_flags: ['vegetarian'],
    allergens: ['gluten', 'milk', 'egg'],
    source_attribution: 'Cookella editorial team, adapted from classic home cooking.',
    is_premium: 1,
    is_featured: 1,
    is_seasonal: 0,
    season: null,
    popularity_score: 87.5,
    food_rating_avg: 4.8,
    food_rating_count: 27,
    tutorial_rating_avg: 4.5,
    tutorial_rating_count: 16,
    published_at: '2026-02-17T08:00:00.000Z',
    tags: ['traditional', 'holiday', 'vegetarian', 'kid-friendly'],
    ingredients: [
      { position: 1, name_en: 'all-purpose flour', name_fa: 'آرد سفید', quantity: 180, unit: 'g', density_g_per_ml: 0.53, category: 'pantry', notes_en: null, notes_fa: null, is_optional: 0, allergens: ['gluten'] },
      { position: 2, name_en: 'sugar', name_fa: 'شکر', quantity: 120, unit: 'g', density_g_per_ml: null, category: 'pantry', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 3, name_en: 'eggs', name_fa: 'تخم‌مرغ', quantity: 4, unit: 'count', density_g_per_ml: null, category: 'protein', notes_en: 'separated', notes_fa: 'زرده و سفیده جدا', is_optional: 0, allergens: ['egg'] },
      { position: 4, name_en: 'whole milk', name_fa: 'شیر کامل', quantity: 120, unit: 'ml', density_g_per_ml: 1.03, category: 'dairy', notes_en: null, notes_fa: null, is_optional: 0, allergens: ['milk'] },
      { position: 5, name_en: 'sweetened condensed milk', name_fa: 'شیر تغلیظ‌شده شیرین', quantity: 200, unit: 'ml', density_g_per_ml: 1.3, category: 'dairy', notes_en: null, notes_fa: null, is_optional: 0, allergens: ['milk'] },
      { position: 6, name_en: 'heavy cream', name_fa: 'خامه', quantity: 200, unit: 'ml', density_g_per_ml: 1.0, category: 'dairy', notes_en: null, notes_fa: null, is_optional: 0, allergens: ['milk'] },
      { position: 7, name_en: 'butter', name_fa: 'کره', quantity: 100, unit: 'g', density_g_per_ml: null, category: 'dairy', notes_en: 'melted', notes_fa: 'آب شده', is_optional: 0, allergens: ['milk'] },
      { position: 8, name_en: 'baking powder', name_fa: 'بیکینگ پودر', quantity: 8, unit: 'g', density_g_per_ml: null, category: 'pantry', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 9, name_en: 'vanilla extract', name_fa: 'عصاره وانیل', quantity: 5, unit: 'ml', density_g_per_ml: 0.88, category: 'pantry', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 10, name_en: 'salt', name_fa: 'نمک', quantity: 2, unit: 'g', density_g_per_ml: null, category: 'spices', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
    ],
    steps: [
      {
        position: 1,
        instruction_en: 'Heat the oven to 180°C and butter a 23 cm baking tin. Whisk the egg yolks with 80 g of the sugar until pale, then beat in the melted butter, milk and vanilla.',
        instruction_fa: 'فر را به ۱۸۰ درجه سلسیوس برسانید و قالب ۲۳ سانتی‌متری را چرب کنید. زرده‌ها را با ۸۰ گرم شکر تا روشن شدن هم بزنید، سپس کره آب‌شده، شیر و وانیل را بیفزایید.',
        duration_minutes: 10,
        tip_en: null,
        tip_fa: null,
        safety_note_en: 'The oven and melted butter are hot; keep children away and use oven gloves.',
        safety_note_fa: 'فر و کره آب‌شده داغ هستند؛ کودکان را دور نگه دارید و از دستکش فر استفاده کنید.',
      },
      {
        position: 2,
        instruction_en: 'Whisk the egg whites with the remaining sugar to stiff peaks, fold them into the batter alternately with the flour, baking powder and salt, and bake for 30 minutes until a skewer comes out clean.',
        instruction_fa: 'سفیده‌ها را با باقی شکر تا قله‌های سخت هم بزنید و به تناوب با آرد، بیکینگ پودر و نمک در مایه بیفزایید و ۳۰ دقیقه بپزید تا خلال چوبی پاک بیرون بیاید.',
        duration_minutes: 34,
        tip_en: 'Fold gently to keep the air in the egg whites.',
        tip_fa: 'آرام اضافه کنید تا هوای سفیده‌ها حفظ شود.',
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 3,
        instruction_en: 'Cool the cake for 20 minutes, then prick it all over with a skewer. Mix 120 ml of the cream with the condensed milk and 80 ml of the whole milk and pour slowly over the cake; chill for at least 2 hours.',
        instruction_fa: 'کیک را ۲۰ دقیقه خنک کنید، سپس با خلال چوبی همه جا را سوراخ کنید. ۱۲۰ میلی‌لیتر از خامه را با شیر تغلیظ‌شده و ۸۰ میلی‌لیتر شیر کامل مخلوط کنید و آرام روی کیک بریزید؛ دست‌کم ۲ ساعت در یخچال بگذارید.',
        duration_minutes: 30,
        tip_en: 'Pour the milk mixture in stages so the cake absorbs it evenly.',
        tip_fa: 'مخلوط شیر را مرحله‌به‌مرحله بریزید تا کیک آن را یکنواخت جذب کند.',
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 4,
        instruction_en: 'Whip the remaining cream with the rest of the milk until soft peaks form, spread over the chilled cake and dust with cinnamon before serving.',
        instruction_fa: 'باقی خامه را با بقیه شیر تا قله‌های نرم هم بزنید، روی کیک سرد پهن کنید و پیش از سرو دارچین بپاشید.',
        duration_minutes: 8,
        tip_en: null,
        tip_fa: null,
        safety_note_en: 'Keep the cake refrigerated and serve within two days.',
        safety_note_fa: 'کیک را در یخچال نگه دارید و ظرف دو روز سرو کنید.',
      },
    ],
  },
  {
    slug: 'horchata',
    authorEmail: 'chef@cookella.example',
    countryCode: 'MX',
    regionSlug: 'jalisco',
    categorySlug: 'drinks',
    difficulty: 'easy',
    name_en: 'Horchata de Arroz (Mexican Rice Drink)',
    name_fa: 'اورچاتای برنج (نوشیدنی مکزیکی)',
    summary_en: 'Cool cinnamon rice drink blended with milk and a little sugar.',
    summary_fa: 'نوشیدنی خنک برنج و دارچین که با شیر و کمی شکر ترکیب می‌شود.',
    description_en: 'A refreshing Mexican agua fresca made by soaking rice with cinnamon, blending and straining it, then sweetening with milk, sugar and vanilla.',
    description_fa: 'نوشیدنی خنک و گوارای مکزیکی که با خیساندن برنج و دارچین، مخلوط کردن و صاف کردن آن و سپس شیرین کردن با شیر، شکر و وانیل تهیه می‌شود.',
    cultural_background_en: 'Horchata arrived in Mexico from Spain and became a street-stall favourite, sold in large glass jars alongside other aguas frescas.',
    cultural_background_fa: 'اورچاتا از اسپانیا به مکزیک آمد و به یکی از نوشیدنی‌های محبوب دستفروشی‌ها تبدیل شد که در کوزه‌های بزرگ شیشه‌ای کنار دیگر آگوآس فرسکاس فروخته می‌شود.',
    prep_minutes: 15,
    cook_minutes: 0,
    total_minutes: 15,
    servings: 6,
    nutrition: { calories: 150, protein_g: 4, carbs_g: 26, fat_g: 3 },
    dietary_flags: ['vegetarian', 'gluten-free'],
    allergens: ['milk'],
    source_attribution: 'Cookella editorial team, adapted from classic home cooking.',
    is_premium: 0,
    is_featured: 0,
    is_seasonal: 0,
    season: null,
    popularity_score: 76.8,
    food_rating_avg: 4.4,
    food_rating_count: 12,
    tutorial_rating_avg: 4.0,
    tutorial_rating_count: 6,
    published_at: '2026-02-19T08:00:00.000Z',
    tags: ['quick', 'vegetarian', 'gluten-free', 'kid-friendly'],
    ingredients: [
      { position: 1, name_en: 'long grain rice', name_fa: 'برنج دانه‌بلند', quantity: 200, unit: 'g', density_g_per_ml: 0.78, category: 'pantry', notes_en: 'rinsed', notes_fa: 'شسته شده', is_optional: 0, allergens: [] },
      { position: 2, name_en: 'water', name_fa: 'آب', quantity: 1000, unit: 'ml', density_g_per_ml: 1.0, category: 'other', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 3, name_en: 'whole milk', name_fa: 'شیر کامل', quantity: 200, unit: 'ml', density_g_per_ml: 1.03, category: 'dairy', notes_en: null, notes_fa: null, is_optional: 0, allergens: ['milk'] },
      { position: 4, name_en: 'sugar', name_fa: 'شکر', quantity: 80, unit: 'g', density_g_per_ml: null, category: 'pantry', notes_en: 'to taste', notes_fa: 'به دلخواه', is_optional: 0, allergens: [] },
      { position: 5, name_en: 'cinnamon stick', name_fa: 'چوب دارچین', quantity: 1, unit: 'count', density_g_per_ml: null, category: 'spices', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 6, name_en: 'vanilla extract', name_fa: 'عصاره وانیل', quantity: 5, unit: 'ml', density_g_per_ml: 0.88, category: 'pantry', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
    ],
    steps: [
      {
        position: 1,
        instruction_en: 'Soak the rice with the cinnamon stick in the water for at least 4 hours or overnight.',
        instruction_fa: 'برنج را با چوب دارچین دست‌کم ۴ ساعت یا یک شب در آب خیس کنید.',
        duration_minutes: 240,
        tip_en: 'Soaking overnight gives the smoothest texture.',
        tip_fa: 'خیساندن یک‌شبه بافت صاف‌تری می‌دهد.',
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 2,
        instruction_en: 'Blend the rice, water and cinnamon in batches until the liquid is creamy and smooth.',
        instruction_fa: 'برنج، آب و دارچین را در چند نوبت مخلوط کنید تا مایع خامه‌ای و صاف شود.',
        duration_minutes: 5,
        tip_en: null,
        tip_fa: null,
        safety_note_en: 'Remove the cinnamon stick before blending and vent the blender lid; never fill it more than half full with liquid.',
        safety_note_fa: 'پیش از مخلوط کردن چوب دارچین را بردارید و در مخلوط‌کن را کمی باز بگذارید؛ هرگز بیش از نیمی از آن را با مایع پر نکنید.',
      },
      {
        position: 3,
        instruction_en: 'Strain through a fine sieve or cheesecloth into a jug, then stir in the milk, sugar and vanilla until the sugar dissolves.',
        instruction_fa: 'از صافی ریز یا پارچه پنیر به کوزه صاف کنید، سپس شیر، شکر و وانیل را هم بزنید تا شکر حل شود.',
        duration_minutes: 4,
        tip_en: 'Press the rice solids in the sieve to extract more flavour.',
        tip_fa: 'تفاله برنج را در صافی فشار دهید تا طعم بیشتری خارج شود.',
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 4,
        instruction_en: 'Chill for at least one hour and serve over ice.',
        instruction_fa: 'دست‌کم یک ساعت در یخچال خنک کنید و با یخ سرو کنید.',
        duration_minutes: 60,
        tip_en: 'Use cold water and skimmed milk if you prefer a lighter drink.',
        tip_fa: 'اگر نوشیدنی سبک‌تری می‌خواهید از آب سرد و شیر کم‌چرب استفاده کنید.',
        safety_note_en: null,
        safety_note_fa: null,
      },
    ],
  },
  {
    slug: 'palak-paneer',
    authorEmail: 'chef@cookella.example',
    countryCode: 'IN',
    regionSlug: 'punjab',
    categorySlug: 'main-courses',
    difficulty: 'easy',
    name_en: 'Palak Paneer',
    name_fa: 'پالاک پنیر',
    summary_en: 'Indian cottage cheese cubes in a spiced fresh spinach gravy.',
    summary_fa: 'مکعب‌های پنیر هندی در خورش اسفناج تازه و ادویه‌دار.',
    description_en: 'Paneer cubes simmered in a smooth spinach gravy perfumed with ginger, garlic, garam masala and a touch of cream.',
    description_fa: 'مکعب‌های پنیر که در خورش نرم اسفناج معطر به زنجبیل، سیر، گارام ماسالا و کمی خامه آرام پخته می‌شوند.',
    cultural_background_en: 'Palak paneer is a north Indian restaurant favourite with roots in Punjabi home cooking. Fresh spinach is blanched and pureed to keep its bright colour.',
    cultural_background_fa: 'پالاک پنیر یکی از محبوب‌ترین غذاهای رستورانی شمال هند است که ریشه در آشپزی خانگی پنجاب دارد. اسفناج تازه آب‌پز و پوره می‌شود تا رنگ سبز روشن خود را حفظ کند.',
    prep_minutes: 15,
    cook_minutes: 25,
    total_minutes: 40,
    servings: 4,
    nutrition: { calories: 320, protein_g: 18, carbs_g: 16, fat_g: 22 },
    dietary_flags: ['vegetarian', 'gluten-free'],
    allergens: ['milk'],
    source_attribution: 'Cookella editorial team, adapted from classic home cooking.',
    is_premium: 0,
    is_featured: 0,
    is_seasonal: 0,
    season: null,
    popularity_score: 88.6,
    food_rating_avg: 4.7,
    food_rating_count: 24,
    tutorial_rating_avg: 4.4,
    tutorial_rating_count: 13,
    published_at: '2026-02-21T08:00:00.000Z',
    tags: ['traditional', 'vegetarian', 'gluten-free', 'high-protein'],
    ingredients: [
      { position: 1, name_en: 'fresh spinach', name_fa: 'اسفناج تازه', quantity: 500, unit: 'g', density_g_per_ml: null, category: 'produce', notes_en: 'washed well', notes_fa: 'خوب شسته شده', is_optional: 0, allergens: [] },
      { position: 2, name_en: 'paneer', name_fa: 'پنیر هندی (پنیر)', quantity: 200, unit: 'g', density_g_per_ml: null, category: 'dairy', notes_en: 'cut into cubes', notes_fa: 'مکعبی خرد شده', is_optional: 0, allergens: ['milk'] },
      { position: 3, name_en: 'onion', name_fa: 'پیاز', quantity: 1, unit: 'count', density_g_per_ml: null, category: 'produce', notes_en: 'finely chopped', notes_fa: 'ریز خرد شده', is_optional: 0, allergens: [] },
      { position: 4, name_en: 'tomato', name_fa: 'گوجه‌فرنگی', quantity: 2, unit: 'count', density_g_per_ml: null, category: 'produce', notes_en: 'chopped', notes_fa: 'خرد شده', is_optional: 0, allergens: [] },
      { position: 5, name_en: 'garlic', name_fa: 'سیر', quantity: 3, unit: 'count', density_g_per_ml: null, category: 'produce', notes_en: 'minced', notes_fa: 'ریز خرد شده', is_optional: 0, allergens: [] },
      { position: 6, name_en: 'ginger', name_fa: 'زنجبیل', quantity: 15, unit: 'g', density_g_per_ml: null, category: 'produce', notes_en: 'grated', notes_fa: 'رنده شده', is_optional: 0, allergens: [] },
      { position: 7, name_en: 'vegetable oil', name_fa: 'روغن مایع', quantity: 30, unit: 'ml', density_g_per_ml: 0.92, category: 'pantry', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 8, name_en: 'water', name_fa: 'آب', quantity: 150, unit: 'ml', density_g_per_ml: 1.0, category: 'other', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 9, name_en: 'garam masala', name_fa: 'گارام ماسالا', quantity: 6, unit: 'g', density_g_per_ml: null, category: 'spices', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 10, name_en: 'turmeric', name_fa: 'زردچوبه', quantity: 3, unit: 'g', density_g_per_ml: null, category: 'spices', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 11, name_en: 'salt', name_fa: 'نمک', quantity: 5, unit: 'g', density_g_per_ml: null, category: 'spices', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 12, name_en: 'heavy cream', name_fa: 'خامه', quantity: 30, unit: 'ml', density_g_per_ml: 1.0, category: 'dairy', notes_en: 'optional', notes_fa: 'اختیاری', is_optional: 1, allergens: ['milk'] },
    ],
    steps: [
      {
        position: 1,
        instruction_en: 'Blanch the spinach in boiling water for 2 minutes, drain and plunge into cold water, then blend to a smooth puree.',
        instruction_fa: 'اسفناج را ۲ دقیقه در آب جوش آب‌پز کنید، آبکش کنید و در آب سرد بگذارید، سپس تا پوره نرم مخلوط کنید.',
        duration_minutes: 8,
        tip_en: 'Blanching and cooling quickly keeps the colour bright green.',
        tip_fa: 'آب‌پز کردن و سرد کردن سریع رنگ سبز روشن را حفظ می‌کند.',
        safety_note_en: 'Boiling water and steam cause burns; lower the spinach in gently and drain with care.',
        safety_note_fa: 'آب جوش و بخار باعث سوختگی می‌شوند؛ اسفناج را آرام داخل بگذارید و با احتیاط آبکش کنید.',
      },
      {
        position: 2,
        instruction_en: 'Fry the onion in the oil until golden, add the garlic, ginger and turmeric for 1 minute, then add the tomatoes and cook for 5 minutes until soft.',
        instruction_fa: 'پیاز را در روغن تا طلایی شدن سرخ کنید، سیر، زنجبیل و زردچوبه را ۱ دقیقه بیفزایید، سپس گوجه‌ها را اضافه کنید و ۵ دقیقه تا نرم شدن بپزید.',
        duration_minutes: 8,
        tip_en: null,
        tip_fa: null,
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 3,
        instruction_en: 'Stir in the spinach puree, water, garam masala and salt and simmer for 5 minutes, then fold in the paneer cubes and cream and heat through for 3 minutes.',
        instruction_fa: 'پوره اسفناج، آب، گارام ماسالا و نمک را هم بزنید و ۵ دقیقه بجوشانید، سپس مکعب‌های پنیر و خامه را آرام بیفزایید و ۳ دقیقه گرم کنید.',
        duration_minutes: 8,
        tip_en: 'Add the paneer at the end so it stays soft, and serve with flatbread or rice.',
        tip_fa: 'پنیر را در پایان اضافه کنید تا نرم بماند و با نان تخت یا برنج سرو کنید.',
        safety_note_en: null,
        safety_note_fa: null,
      },
    ],
  },
  {
    slug: 'masala-chai',
    authorEmail: 'chef@cookella.example',
    countryCode: 'IN',
    regionSlug: null,
    categorySlug: 'drinks',
    difficulty: 'easy',
    name_en: 'Masala Chai',
    name_fa: 'چای ماسالا',
    summary_en: 'Spiced Indian tea simmered with milk, ginger and cardamom.',
    summary_fa: 'چای ادویه‌دار هندی که با شیر، زنجبیل و هل دم می‌کشد.',
    description_en: 'A warming Indian tea of black leaves boiled with water, milk and whole spices until aromatic and sweet.',
    description_fa: 'چای گرم‌کننده هندی از برگ‌های سیاه که با آب، شیر و ادویه‌های کامل تا معطر و شیرین شدن جوشانده می‌شود.',
    cultural_background_en: 'Chai is brewed in homes and on street stalls across India. Every family blends its own masala, commonly ginger, cardamom, cinnamon and cloves.',
    cultural_background_fa: 'چای در خانه‌ها و چای‌فروشی‌های خیابانی سراسر هند دم می‌شود. هر خانواده ماسالای خودش را ترکیب می‌کند، معمولاً زنجبیل، هل، دارچین و میخک.',
    prep_minutes: 5,
    cook_minutes: 10,
    total_minutes: 15,
    servings: 2,
    nutrition: { calories: 110, protein_g: 4, carbs_g: 14, fat_g: 4 },
    dietary_flags: ['vegetarian', 'gluten-free'],
    allergens: ['milk'],
    source_attribution: 'Cookella editorial team, adapted from classic home cooking.',
    is_premium: 0,
    is_featured: 0,
    is_seasonal: 0,
    season: null,
    popularity_score: 79.2,
    food_rating_avg: 4.6,
    food_rating_count: 14,
    tutorial_rating_avg: 4.2,
    tutorial_rating_count: 8,
    published_at: '2026-02-23T08:00:00.000Z',
    tags: ['quick', 'traditional', 'vegetarian', 'gluten-free'],
    ingredients: [
      { position: 1, name_en: 'water', name_fa: 'آب', quantity: 400, unit: 'ml', density_g_per_ml: 1.0, category: 'other', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 2, name_en: 'whole milk', name_fa: 'شیر کامل', quantity: 250, unit: 'ml', density_g_per_ml: 1.03, category: 'dairy', notes_en: null, notes_fa: null, is_optional: 0, allergens: ['milk'] },
      { position: 3, name_en: 'black tea leaves', name_fa: 'برگ چای سیاه', quantity: 8, unit: 'g', density_g_per_ml: null, category: 'pantry', notes_en: 'strong loose-leaf tea', notes_fa: 'چای سیاه قلمی پررنگ', is_optional: 0, allergens: [] },
      { position: 4, name_en: 'sugar', name_fa: 'شکر', quantity: 20, unit: 'g', density_g_per_ml: null, category: 'pantry', notes_en: 'to taste', notes_fa: 'به دلخواه', is_optional: 0, allergens: [] },
      { position: 5, name_en: 'fresh ginger', name_fa: 'زنجبیل تازه', quantity: 10, unit: 'g', density_g_per_ml: null, category: 'produce', notes_en: 'crushed', notes_fa: 'کوبیده شده', is_optional: 0, allergens: [] },
      { position: 6, name_en: 'green cardamom', name_fa: 'هل سبز', quantity: 4, unit: 'count', density_g_per_ml: null, category: 'spices', notes_en: 'lightly crushed', notes_fa: 'کمی کوبیده شده', is_optional: 0, allergens: [] },
      { position: 7, name_en: 'cinnamon stick', name_fa: 'چوب دارچین', quantity: 1, unit: 'count', density_g_per_ml: null, category: 'spices', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 8, name_en: 'cloves', name_fa: 'میخک', quantity: 3, unit: 'count', density_g_per_ml: null, category: 'spices', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
    ],
    steps: [
      {
        position: 1,
        instruction_en: 'Bring the water with the ginger, cardamom, cinnamon and cloves to a boil in a small saucepan, then reduce the heat and simmer for 3 minutes.',
        instruction_fa: 'آب را با زنجبیل، هل، دارچین و میخک در قابلمه کوچکی به جوش بیاورید، سپس حرارت را کم کنید و ۳ دقیقه بجوشانید.',
        duration_minutes: 5,
        tip_en: 'Crushing the spices opens up their aroma.',
        tip_fa: 'کوبیدن ادویه‌ها عطر آن‌ها را آزاد می‌کند.',
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 2,
        instruction_en: 'Add the tea leaves and sugar and simmer for 2 minutes, then pour in the milk and bring back to a gentle boil.',
        instruction_fa: 'برگ‌های چای و شکر را اضافه کنید و ۲ دقیقه بجوشانید، سپس شیر را بریزید و دوباره به جوش ملایم برسانید.',
        duration_minutes: 4,
        tip_en: null,
        tip_fa: null,
        safety_note_en: 'Milk boils over very quickly; watch the pan and lower the heat as soon as it rises.',
        safety_note_fa: 'شیر خیلی زود سر می‌رود؛ مراقب قابلمه باشید و به محض بالا آمدن حرارت را کم کنید.',
      },
      {
        position: 3,
        instruction_en: 'Simmer for 2 more minutes, strain through a fine sieve into cups and serve hot.',
        instruction_fa: '۲ دقیقه دیگر بجوشانید، از صافی ریز در فنجان‌ها صاف کنید و داغ سرو کنید.',
        duration_minutes: 3,
        tip_en: 'Adjust sugar to taste and add more milk for a milder cup.',
        tip_fa: 'شکر را به دلخواه تنظیم کنید و برای فنجانی ملایم‌تر شیر بیشتری بیفزایید.',
        safety_note_en: null,
        safety_note_fa: null,
      },
    ],
  },
  {
    slug: 'aloo-paratha',
    authorEmail: 'chef@cookella.example',
    countryCode: 'IN',
    regionSlug: 'punjab',
    categorySlug: 'breads',
    difficulty: 'medium',
    name_en: 'Aloo Paratha (Spiced Potato Flatbread)',
    name_fa: 'آلو پاراتا (نان تخت با سیب‌زمینی)',
    summary_en: 'Whole-wheat flatbread stuffed with spiced mashed potato and pan-fried.',
    summary_fa: 'نان تخت گندم کامل پرشده با پوره سیب‌زمینی ادویه‌دار و سرخ‌شده در تابه.',
    description_en: 'A Punjabi breakfast bread: soft whole-wheat dough wrapped around a spiced mashed potato filling and griddled with butter until golden.',
    description_fa: 'نان صبحانه پنجابی: خمیر نرم گندم کامل که دور پوره سیب‌زمینی ادویه‌دار پیچیده و با کره تا طلایی شدن در تابه پخته می‌شود.',
    cultural_background_en: 'Aloo paratha is a north Indian breakfast staple, served hot with yogurt, pickle and butter. Making it round and even is a point of family pride.',
    cultural_background_fa: 'آلو پاراتا صبحانه اصلی شمال هند است و داغ با ماست، ترشی و کره سرو می‌شود. گرد و یک‌دست درآوردن آن مایه افتخار خانوادگی است.',
    prep_minutes: 25,
    cook_minutes: 20,
    total_minutes: 45,
    servings: 4,
    nutrition: { calories: 360, protein_g: 9, carbs_g: 54, fat_g: 12 },
    dietary_flags: ['vegetarian'],
    allergens: ['gluten', 'milk'],
    source_attribution: 'Cookella editorial team, adapted from classic home cooking.',
    is_premium: 0,
    is_featured: 0,
    is_seasonal: 0,
    season: null,
    popularity_score: 81.5,
    food_rating_avg: 4.5,
    food_rating_count: 16,
    tutorial_rating_avg: 4.4,
    tutorial_rating_count: 9,
    published_at: '2026-02-25T08:00:00.000Z',
    tags: ['traditional', 'vegetarian', 'kid-friendly'],
    ingredients: [
      { position: 1, name_en: 'whole wheat flour', name_fa: 'آرد گندم کامل', quantity: 300, unit: 'g', density_g_per_ml: 0.53, category: 'pantry', notes_en: null, notes_fa: null, is_optional: 0, allergens: ['gluten'] },
      { position: 2, name_en: 'water', name_fa: 'آب', quantity: 160, unit: 'ml', density_g_per_ml: 1.0, category: 'other', notes_en: 'lukewarm', notes_fa: 'ولرم', is_optional: 0, allergens: [] },
      { position: 3, name_en: 'potatoes', name_fa: 'سیب‌زمینی', quantity: 300, unit: 'g', density_g_per_ml: null, category: 'produce', notes_en: 'boiled and mashed', notes_fa: 'آب‌پز و پوره شده', is_optional: 0, allergens: [] },
      { position: 4, name_en: 'vegetable oil', name_fa: 'روغن مایع', quantity: 30, unit: 'ml', density_g_per_ml: 0.92, category: 'pantry', notes_en: 'for the pan', notes_fa: 'برای تابه', is_optional: 0, allergens: [] },
      { position: 5, name_en: 'butter', name_fa: 'کره', quantity: 20, unit: 'g', density_g_per_ml: null, category: 'dairy', notes_en: 'for brushing', notes_fa: 'برای چرب کردن', is_optional: 0, allergens: ['milk'] },
      { position: 6, name_en: 'green chilli', name_fa: 'فلفل سبز', quantity: 1, unit: 'count', density_g_per_ml: null, category: 'produce', notes_en: 'finely chopped', notes_fa: 'ریز خرد شده', is_optional: 0, allergens: [] },
      { position: 7, name_en: 'fresh coriander', name_fa: 'گشنیز تازه', quantity: 10, unit: 'g', density_g_per_ml: null, category: 'produce', notes_en: 'chopped', notes_fa: 'خرد شده', is_optional: 0, allergens: [] },
      { position: 8, name_en: 'salt', name_fa: 'نمک', quantity: 5, unit: 'g', density_g_per_ml: null, category: 'spices', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
    ],
    steps: [
      {
        position: 1,
        instruction_en: 'Mix the flour with half the salt and enough water to make a soft dough, knead for 5 minutes, cover and rest for 15 minutes.',
        instruction_fa: 'آرد را با نصف نمک و به اندازه کافی آب مخلوط کنید تا خمیر نرمی به دست آید، ۵ دقیقه ورز دهید، بپوشانید و ۱۵ دقیقه استراحت دهید.',
        duration_minutes: 20,
        tip_en: 'A well-rested dough rolls out without tearing.',
        tip_fa: 'خمیر خوب استراحت‌داده بدون پاره شدن پهن می‌شود.',
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 2,
        instruction_en: 'Mash the potatoes with the green chilli, coriander, remaining salt and a teaspoon of the oil, and divide into four balls.',
        instruction_fa: 'سیب‌زمینی‌ها را با فلفل سبز، گشنیز، باقی نمک و یک قاشق از روغن پوره کنید و به چهار گلوله تقسیم کنید.',
        duration_minutes: 5,
        tip_en: null,
        tip_fa: null,
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 3,
        instruction_en: 'Flatten a ball of dough, place a potato ball in the centre, gather the edges to seal and roll out gently to a 15 cm round.',
        instruction_fa: 'یک گلوله خمیر را پهن کنید، گلوله سیب‌زمینی را در مرکز بگذارید، لبه‌ها را جمع و مهر کنید و آرام به گردی ۱۵ سانتی‌متری پهن کنید.',
        duration_minutes: 6,
        tip_en: 'Flour the rolling pin so the filled dough does not stick or tear.',
        tip_fa: 'آرد روی وردنه بپاشید تا خمیر پرشده نچسبد و پاره نشود.',
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 4,
        instruction_en: 'Cook each paratha in a hot pan with a little oil for 3 minutes a side until golden brown, brushing with butter, then serve hot.',
        instruction_fa: 'هر پاراتا را در تابه داغ با کمی روغن هر طرف ۳ دقیقه تا قهوه‌ای طلایی شدن بپزید و با کره چرب کنید، سپس داغ سرو کنید.',
        duration_minutes: 12,
        tip_en: null,
        tip_fa: null,
        safety_note_en: 'Hot oil can spit when it meets wet dough; lay each paratha away from you.',
        safety_note_fa: 'روغن داغ ممکن است هنگام برخورد با خمیر خیس بپاشد؛ هر پاراتا را دور از خود در تابه بگذارید.',
      },
    ],
  },
  {
    slug: 'chicken-katsu-curry',
    authorEmail: 'chef@cookella.example',
    countryCode: 'JP',
    regionSlug: 'kansai',
    categorySlug: 'main-courses',
    difficulty: 'medium',
    name_en: 'Chicken Katsu Curry',
    name_fa: 'خوراک مرغ کاتسو با کاری',
    summary_en: 'Crisp breaded chicken cutlet with mild Japanese curry sauce and rice.',
    summary_fa: 'فیله مرغ سوخاری ترد با سس کاری ملایم ژاپنی و برنج.',
    description_en: 'Crumb-coated chicken breast fried until golden, sliced and served over short-grain rice with a smooth onion and carrot curry sauce.',
    description_fa: 'سینه مرغ سوخاری شنی که تا طلایی شدن سرخ شده، برش می‌خورد و روی برنج دانه‌کوتاه با سس نرم کاری پیاز و هویج سرو می‌شود.',
    cultural_background_en: 'Katsu curry became a Japanese home and café favourite after the breaded cutlet (katsu) was paired with European-style curry sauce in the early twentieth century.',
    cultural_background_fa: 'کاتسو کاری پس از آنکه کتلت سوخاری (کاتسو) در اوایل قرن بیستم با سس کاری سبک اروپایی همراه شد، به غذایی محبوب در خانه‌ها و کافه‌های ژاپن تبدیل شد.',
    prep_minutes: 20,
    cook_minutes: 35,
    total_minutes: 55,
    servings: 4,
    nutrition: { calories: 620, protein_g: 38, carbs_g: 64, fat_g: 24 },
    dietary_flags: ['high-protein'],
    allergens: ['gluten', 'egg', 'milk'],
    source_attribution: 'Cookella editorial team, adapted from classic home cooking.',
    is_premium: 1,
    is_featured: 0,
    is_seasonal: 0,
    season: null,
    popularity_score: 89.9,
    food_rating_avg: 4.8,
    food_rating_count: 29,
    tutorial_rating_avg: 4.6,
    tutorial_rating_count: 17,
    published_at: '2026-02-27T08:00:00.000Z',
    tags: ['kid-friendly', 'high-protein', 'one-pot'],
    ingredients: [
      { position: 1, name_en: 'chicken breasts', name_fa: 'سینه مرغ', quantity: 500, unit: 'g', density_g_per_ml: null, category: 'protein', notes_en: 'butterflied and flattened', notes_fa: 'از وسط باز و صاف شده', is_optional: 0, allergens: [] },
      { position: 2, name_en: 'all-purpose flour', name_fa: 'آرد سفید', quantity: 60, unit: 'g', density_g_per_ml: 0.53, category: 'pantry', notes_en: 'for dredging', notes_fa: 'برای آغشته کردن', is_optional: 0, allergens: ['gluten'] },
      { position: 3, name_en: 'eggs', name_fa: 'تخم‌مرغ', quantity: 2, unit: 'count', density_g_per_ml: null, category: 'protein', notes_en: 'beaten', notes_fa: 'هم زده شده', is_optional: 0, allergens: ['egg'] },
      { position: 4, name_en: 'panko breadcrumbs', name_fa: 'آرد سوخاری پانکو', quantity: 120, unit: 'g', density_g_per_ml: null, category: 'pantry', notes_en: null, notes_fa: null, is_optional: 0, allergens: ['gluten'] },
      { position: 5, name_en: 'vegetable oil', name_fa: 'روغن مایع', quantity: 400, unit: 'ml', density_g_per_ml: 0.92, category: 'pantry', notes_en: 'for shallow frying', notes_fa: 'برای سرخ کردن در روغن فراوان', is_optional: 0, allergens: [] },
      { position: 6, name_en: 'onion', name_fa: 'پیاز', quantity: 1, unit: 'count', density_g_per_ml: null, category: 'produce', notes_en: 'sliced', notes_fa: 'خلال شده', is_optional: 0, allergens: [] },
      { position: 7, name_en: 'carrot', name_fa: 'هویج', quantity: 1, unit: 'count', density_g_per_ml: null, category: 'produce', notes_en: 'diced', notes_fa: 'مکعبی', is_optional: 0, allergens: [] },
      { position: 8, name_en: 'curry roux', name_fa: 'خمیر کاری ژاپنی', quantity: 100, unit: 'g', density_g_per_ml: null, category: 'pantry', notes_en: 'mild', notes_fa: 'ملایم', is_optional: 0, allergens: ['gluten', 'milk'] },
      { position: 9, name_en: 'water', name_fa: 'آب', quantity: 600, unit: 'ml', density_g_per_ml: 1.0, category: 'other', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 10, name_en: 'short grain rice', name_fa: 'برنج دانه‌کوتاه', quantity: 300, unit: 'g', density_g_per_ml: 0.78, category: 'pantry', notes_en: 'rinsed', notes_fa: 'شسته شده', is_optional: 0, allergens: [] },
      { position: 11, name_en: 'salt', name_fa: 'نمک', quantity: 4, unit: 'g', density_g_per_ml: null, category: 'spices', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
    ],
    steps: [
      {
        position: 1,
        instruction_en: 'Rinse and cook the rice with 450 ml of water, covered, over low heat for 12 minutes, then rest for 10 minutes off the heat.',
        instruction_fa: 'برنج را بشویید و با ۴۵۰ میلی‌لیتر آب در قابلمه پوشیده ۱۲ دقیقه روی حرارت کم بپزید، سپس ۱۰ دقیقه دور از حرارت استراحت دهید.',
        duration_minutes: 25,
        tip_en: 'Do not stir the rice while it cooks; resting lets the grains firm up.',
        tip_fa: 'برنج را در حال پخت هم نزنید؛ استراحت باعث می‌شود دانه‌ها خوب ببندند.',
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 2,
        instruction_en: 'Soften the onion and carrot in a little of the oil for 5 minutes, add the water and simmer for 10 minutes, then take off the heat and dissolve the curry roux into the sauce.',
        instruction_fa: 'پیاز و هویج را در کمی روغن ۵ دقیقه نرم کنید، آب را اضافه کنید و ۱۰ دقیقه بجوشانید، سپس از روی حرارت بردارید و کره کاری را در سس حل کنید.',
        duration_minutes: 16,
        tip_en: 'Add the roux off the heat so it dissolves smoothly without lumps.',
        tip_fa: 'کره کاری را دور از حرارت اضافه کنید تا بدون گلوله نرم حل شود.',
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 3,
        instruction_en: 'Coat each chicken breast in flour, then egg, then panko, pressing the crumbs on well. Heat the remaining oil to 170°C and fry the cutlets for 4 to 5 minutes a side until golden and cooked through.',
        instruction_fa: 'هر سینه مرغ را نخست در آرد، سپس تخم‌مرغ و سپس پانکو بغلتانید و آرد سوخاری را خوب فشار دهید. باقی روغن را به ۱۷۰ درجه سلسیوس برسانید و فیله‌ها را هر طرف ۴ تا ۵ دقیقه تا طلایی و پخته شدن سرخ کنید.',
        duration_minutes: 14,
        tip_en: 'Test the oil with a crumb: if it sizzles steadily, the oil is ready.',
        tip_fa: 'روغن را با تکه‌ای آرد سوخاری بیازمایید: اگر یکنواخت خش‌خش کند، روغن آماده است.',
        safety_note_en: 'Hot oil causes severe burns. Use a deep pan no more than half full, keep the handle turned in, dry the chicken well and never leave the pan unattended.',
        safety_note_fa: 'روغن داغ سوختگی شدید ایجاد می‌کند. از قابلمه عمیق که حداکثر تا نیمه پر است استفاده کنید، دسته را به سمت داخل بچرخانید، مرغ را خوب خشک کنید و هرگز قابلمه را بی‌مراقب رها نکنید.',
      },
      {
        position: 4,
        instruction_en: 'Slice the rested chicken, spoon the curry sauce over the rice and arrange the katsu on top, then serve immediately.',
        instruction_fa: 'مرغ استراحت‌داده را برش بزنید، سس کاری را روی برنج بریزید و کاتسو را روی آن بچینید، سپس فوراً سرو کنید.',
        duration_minutes: 3,
        tip_en: null,
        tip_fa: null,
        safety_note_en: 'Let the fried chicken rest for 2 minutes so the juices settle before slicing.',
        safety_note_fa: 'بگذارید مرغ سرخ‌شده ۲ دقیقه استراحت کند تا آب آن پیش از برش بنشیند.',
      },
    ],
  },
  {
    slug: 'matcha-pancakes',
    authorEmail: 'chef@cookella.example',
    countryCode: 'JP',
    regionSlug: 'kansai',
    categorySlug: 'breakfast',
    difficulty: 'easy',
    name_en: 'Matcha Pancakes',
    name_fa: 'پنکیک ماچا',
    summary_en: 'Fluffy green tea pancakes with milk and melted butter.',
    summary_fa: 'پنکیک پفکی چای سبز با شیر و کره آب‌شده.',
    description_en: 'Light Japanese-style pancakes flavoured with finely ground matcha green tea, served warm with a little butter or syrup.',
    description_fa: 'پنکیک‌های سبک ژاپنی با طعم چای سبز ماچای آسیاب‌شده که گرم با کمی کره یا شربت سرو می‌شوند.',
    cultural_background_en: 'Matcha has been central to Japanese tea culture for centuries. Modern Japanese cafés fold it into sweets and breakfasts such as these pancakes.',
    cultural_background_fa: 'ماچا قرن‌هاست در قلب فرهنگ چای ژاپن جای دارد. کافه‌های امروزی ژاپن آن را به شیرینی‌ها و صبحانه‌هایی مانند این پنکیک‌ها اضافه می‌کنند.',
    prep_minutes: 10,
    cook_minutes: 15,
    total_minutes: 25,
    servings: 3,
    nutrition: { calories: 290, protein_g: 10, carbs_g: 38, fat_g: 11 },
    dietary_flags: ['vegetarian'],
    allergens: ['gluten', 'milk', 'egg'],
    source_attribution: 'Cookella editorial team, adapted from classic home cooking.',
    is_premium: 0,
    is_featured: 0,
    is_seasonal: 0,
    season: null,
    popularity_score: 77.3,
    food_rating_avg: 4.5,
    food_rating_count: 11,
    tutorial_rating_avg: 4.3,
    tutorial_rating_count: 7,
    published_at: '2026-03-01T08:00:00.000Z',
    tags: ['quick', 'vegetarian', 'kid-friendly'],
    ingredients: [
      { position: 1, name_en: 'all-purpose flour', name_fa: 'آرد سفید', quantity: 150, unit: 'g', density_g_per_ml: 0.53, category: 'pantry', notes_en: null, notes_fa: null, is_optional: 0, allergens: ['gluten'] },
      { position: 2, name_en: 'matcha powder', name_fa: 'پودر ماچا', quantity: 8, unit: 'g', density_g_per_ml: null, category: 'pantry', notes_en: 'sifted', notes_fa: 'الک شده', is_optional: 0, allergens: [] },
      { position: 3, name_en: 'baking powder', name_fa: 'بیکینگ پودر', quantity: 6, unit: 'g', density_g_per_ml: null, category: 'pantry', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 4, name_en: 'sugar', name_fa: 'شکر', quantity: 30, unit: 'g', density_g_per_ml: null, category: 'pantry', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 5, name_en: 'whole milk', name_fa: 'شیر کامل', quantity: 200, unit: 'ml', density_g_per_ml: 1.03, category: 'dairy', notes_en: null, notes_fa: null, is_optional: 0, allergens: ['milk'] },
      { position: 6, name_en: 'eggs', name_fa: 'تخم‌مرغ', quantity: 2, unit: 'count', density_g_per_ml: null, category: 'protein', notes_en: null, notes_fa: null, is_optional: 0, allergens: ['egg'] },
      { position: 7, name_en: 'butter', name_fa: 'کره', quantity: 30, unit: 'g', density_g_per_ml: null, category: 'dairy', notes_en: 'melted, plus extra for the pan', notes_fa: 'آب شده، به علاوه مقداری برای تابه', is_optional: 0, allergens: ['milk'] },
      { position: 8, name_en: 'salt', name_fa: 'نمک', quantity: 2, unit: 'g', density_g_per_ml: null, category: 'spices', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
    ],
    steps: [
      {
        position: 1,
        instruction_en: 'Whisk the flour, matcha, baking powder, sugar and salt together in a large bowl.',
        instruction_fa: 'آرد، ماچا، بیکینگ پودر، شکر و نمک را در کاسه بزرگی با هم مخلوط کنید.',
        duration_minutes: 3,
        tip_en: 'Sifting the matcha avoids bitter green lumps.',
        tip_fa: 'الک کردن ماچا از ایجاد گلوله‌های سبز تلخ جلوگیری می‌کند.',
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 2,
        instruction_en: 'Beat the milk, eggs and melted butter in another bowl, pour into the dry ingredients and stir just until combined.',
        instruction_fa: 'شیر، تخم‌مرغ و کره آب‌شده را در کاسه دیگری هم بزنید، در مواد خشک بریزید و فقط تا ترکیب شدن هم بزنید.',
        duration_minutes: 4,
        tip_en: 'A few small lumps are fine; overmixing makes the pancakes tough.',
        tip_fa: 'چند گلوله کوچک اشکالی ندارد؛ هم زدن زیاد پنکیک را سفت می‌کند.',
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 3,
        instruction_en: 'Heat a non-stick pan over medium heat, brush with butter and cook ladlefuls of batter for 2 minutes until bubbles form, then flip and cook for 1 minute more.',
        instruction_fa: 'تابه نچسب را روی حرارت متوسط گرم کنید، با کره چرب کنید و ملاقه‌ملاقه از مایه بریزید و ۲ دقیقه تا ایجاد حباب بپزید، سپس برگردانید و ۱ دقیقه دیگر بپزید.',
        duration_minutes: 12,
        tip_en: null,
        tip_fa: null,
        safety_note_en: 'The pan and butter are hot; keep hands and children clear of the spitting butter.',
        safety_note_fa: 'تابه و کره داغ هستند؛ دست‌ها و کودکان را از کره در حال پاشیدن دور نگه دارید.',
      },
      {
        position: 4,
        instruction_en: 'Stack the pancakes on warm plates and serve with a little extra butter or maple syrup.',
        instruction_fa: 'پنکیک‌ها را در بشقاب‌های گرم بچینید و با کمی کره بیشتر یا شربت افرا سرو کنید.',
        duration_minutes: 2,
        tip_en: null,
        tip_fa: null,
        safety_note_en: null,
        safety_note_fa: null,
      },
    ],
  },
  {
    slug: 'sutlac',
    authorEmail: 'chef@cookella.example',
    countryCode: 'TR',
    regionSlug: 'istanbul',
    categorySlug: 'desserts',
    difficulty: 'easy',
    name_en: 'Sütlaç (Turkish Baked Rice Pudding)',
    name_fa: 'سوتلاچ (پودینگ برنج ترکی)',
    summary_en: 'Creamy baked rice pudding with a toasted top and a hint of cinnamon.',
    summary_fa: 'پودینگ برنج خامه‌ای پخته در فر با رویه برشته و کمی دارچین.',
    description_en: 'A Turkish rice pudding gently simmered with milk and sugar, finished with butter and baked until the top turns golden brown.',
    description_fa: 'پودینگ برنج ترکی که آرام با شیر و شکر می‌پزد، با کره تمام می‌شود و در فر تا قهوه‌ای طلایی شدن رویه پخته می‌شود.',
    cultural_background_en: 'Sütlaç is one of Turkey’s best-loved sweets, served in clay bowls after dinner. Baking the pudding until the surface blisters is the mark of a home-style sütlaç.',
    cultural_background_fa: 'سوتلاچ یکی از محبوب‌ترین شیرینی‌های ترکیه است که پس از شام در کاسه‌های سفالی سرو می‌شود. پختن پودینگ تا حباب زدن سطح آن نشانه سوتلاچ خانگی است.',
    prep_minutes: 10,
    cook_minutes: 45,
    total_minutes: 55,
    servings: 6,
    nutrition: { calories: 260, protein_g: 8, carbs_g: 42, fat_g: 7 },
    dietary_flags: ['vegetarian', 'gluten-free'],
    allergens: ['milk'],
    source_attribution: 'Cookella editorial team, adapted from classic home cooking.',
    is_premium: 0,
    is_featured: 0,
    is_seasonal: 0,
    season: null,
    popularity_score: 84.1,
    food_rating_avg: 4.7,
    food_rating_count: 20,
    tutorial_rating_avg: 4.3,
    tutorial_rating_count: 10,
    published_at: '2026-03-03T08:00:00.000Z',
    tags: ['traditional', 'vegetarian', 'gluten-free', 'holiday'],
    ingredients: [
      { position: 1, name_en: 'short grain rice', name_fa: 'برنج دانه‌کوتاه', quantity: 80, unit: 'g', density_g_per_ml: 0.78, category: 'pantry', notes_en: 'rinsed', notes_fa: 'شسته شده', is_optional: 0, allergens: [] },
      { position: 2, name_en: 'whole milk', name_fa: 'شیر کامل', quantity: 800, unit: 'ml', density_g_per_ml: 1.03, category: 'dairy', notes_en: null, notes_fa: null, is_optional: 0, allergens: ['milk'] },
      { position: 3, name_en: 'water', name_fa: 'آب', quantity: 200, unit: 'ml', density_g_per_ml: 1.0, category: 'other', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 4, name_en: 'sugar', name_fa: 'شکر', quantity: 100, unit: 'g', density_g_per_ml: null, category: 'pantry', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 5, name_en: 'butter', name_fa: 'کره', quantity: 20, unit: 'g', density_g_per_ml: null, category: 'dairy', notes_en: null, notes_fa: null, is_optional: 0, allergens: ['milk'] },
      { position: 6, name_en: 'vanilla extract', name_fa: 'عصاره وانیل', quantity: 5, unit: 'ml', density_g_per_ml: 0.88, category: 'pantry', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 7, name_en: 'ground cinnamon', name_fa: 'دارچین آسیاب‌شده', quantity: 2, unit: 'g', density_g_per_ml: null, category: 'spices', notes_en: 'for serving', notes_fa: 'برای سرو', is_optional: 0, allergens: [] },
    ],
    steps: [
      {
        position: 1,
        instruction_en: 'Simmer the rice in the water in a heavy saucepan for 10 minutes until the water is almost absorbed.',
        instruction_fa: 'برنج را با آب در قابلمه‌ای سنگین ۱۰ دقیقه بجوشانید تا آب تقریباً جذب شود.',
        duration_minutes: 10,
        tip_en: null,
        tip_fa: null,
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 2,
        instruction_en: 'Pour in the milk, stir well and cook over low heat for 25 minutes, stirring often, until the rice is very soft and the mixture thickens.',
        instruction_fa: 'شیر را بریزید، خوب هم بزنید و ۲۵ دقیقه روی حرارت کم و با هم زدن مکرر بپزید تا برنج کاملاً نرم و مخلوط غلیظ شود.',
        duration_minutes: 25,
        tip_en: 'Stir the bottom of the pan so the milk does not scorch.',
        tip_fa: 'ته قابلمه را هم بزنید تا شیر نسوزد.',
        safety_note_en: 'Milk boils over easily; keep the heat low and never leave the pan unattended.',
        safety_note_fa: 'شیر به راحتی سر می‌رود؛ حرارت را کم نگه دارید و هرگز قابلمه را بی‌مراقب رها نکنید.',
      },
      {
        position: 3,
        instruction_en: 'Stir in the sugar, butter and vanilla and cook for 3 minutes more, then divide between ovenproof bowls.',
        instruction_fa: 'شکر، کره و وانیل را هم بزنید و ۳ دقیقه دیگر بپزید، سپس بین کاسه‌های مقاوم به فر تقسیم کنید.',
        duration_minutes: 4,
        tip_en: null,
        tip_fa: null,
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 4,
        instruction_en: 'Bake at 200°C for 12 minutes until the tops are browned, then cool and chill before dusting with cinnamon.',
        instruction_fa: 'در دمای ۲۰۰ درجه سلسیوس ۱۲ دقیقه بپزید تا رویه‌ها قهوه‌ای شوند، سپس خنک کنید و در یخچال بگذارید و پیش از سرو دارچین بپاشید.',
        duration_minutes: 12,
        tip_en: null,
        tip_fa: null,
        safety_note_en: 'The bowls and pudding are very hot after baking; use thick oven gloves and let them cool before serving.',
        safety_note_fa: 'کاسه‌ها و پودینگ پس از پخت بسیار داغ هستند؛ از دستکش ضخیم فر استفاده کنید و پیش از سرو بگذارید خنک شوند.',
      },
    ],
  },
  {
    slug: 'menemen',
    authorEmail: 'chef@cookella.example',
    countryCode: 'TR',
    regionSlug: 'istanbul',
    categorySlug: 'breakfast',
    difficulty: 'easy',
    name_en: 'Menemen (Turkish Scrambled Eggs with Tomatoes)',
    name_fa: 'منمن (تخم‌مرغ ترک با گوجه‌فرنگی)',
    summary_en: 'Soft Turkish scrambled eggs cooked with tomatoes, peppers and olive oil.',
    summary_fa: 'تخم‌مرغ نرم ترک که با گوجه‌فرنگی، فلفل و روغن زیتون می‌پزد.',
    description_en: 'A quick Turkish breakfast of eggs gently scrambled into a softened tomato and green pepper base, finished with butter and chilli flakes.',
    description_fa: 'صبحانه سریع ترک از تخم‌مرغ‌هایی که آرام در مایه نرم گوجه‌فرنگی و فلفل سبز می‌پیچند و با کره و فلفل قرمز تمام می‌شوند.',
    cultural_background_en: 'Menemen is named after a small town near Izmir and is eaten across Turkey for breakfast, always with plenty of bread to mop the pan.',
    cultural_background_fa: 'منمن به نام شهر کوچکی نزدیک ازمیر نام‌گذاری شده و در سراسر ترکیه به عنوان صبحانه و همیشه با نان فراوان برای جمع کردن تابه خورده می‌شود.',
    prep_minutes: 8,
    cook_minutes: 12,
    total_minutes: 20,
    servings: 2,
    nutrition: { calories: 300, protein_g: 16, carbs_g: 12, fat_g: 21 },
    dietary_flags: ['vegetarian', 'gluten-free'],
    allergens: ['egg', 'milk'],
    source_attribution: 'Cookella editorial team, adapted from classic home cooking.',
    is_premium: 0,
    is_featured: 0,
    is_seasonal: 0,
    season: null,
    popularity_score: 82.2,
    food_rating_avg: 4.6,
    food_rating_count: 15,
    tutorial_rating_avg: 4.4,
    tutorial_rating_count: 9,
    published_at: '2026-03-05T08:00:00.000Z',
    tags: ['quick', 'vegetarian', 'gluten-free', 'kid-friendly'],
    ingredients: [
      { position: 1, name_en: 'eggs', name_fa: 'تخم‌مرغ', quantity: 4, unit: 'count', density_g_per_ml: null, category: 'protein', notes_en: 'beaten', notes_fa: 'هم زده شده', is_optional: 0, allergens: ['egg'] },
      { position: 2, name_en: 'tomatoes', name_fa: 'گوجه‌فرنگی', quantity: 300, unit: 'g', density_g_per_ml: null, category: 'produce', notes_en: 'grated or finely chopped', notes_fa: 'رنده یا ریز خرد شده', is_optional: 0, allergens: [] },
      { position: 3, name_en: 'green peppers', name_fa: 'فلفل سبز', quantity: 100, unit: 'g', density_g_per_ml: null, category: 'produce', notes_en: 'finely sliced', notes_fa: 'نازک برش خورده', is_optional: 0, allergens: [] },
      { position: 4, name_en: 'onion', name_fa: 'پیاز', quantity: 1, unit: 'count', density_g_per_ml: null, category: 'produce', notes_en: 'optional, finely chopped', notes_fa: 'اختیاری، ریز خرد شده', is_optional: 1, allergens: [] },
      { position: 5, name_en: 'olive oil', name_fa: 'روغن زیتون', quantity: 25, unit: 'ml', density_g_per_ml: 0.91, category: 'pantry', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 6, name_en: 'water', name_fa: 'آب', quantity: 30, unit: 'ml', density_g_per_ml: 1.0, category: 'other', notes_en: 'to loosen the tomatoes', notes_fa: 'برای رقیق کردن گوجه‌ها', is_optional: 0, allergens: [] },
      { position: 7, name_en: 'butter', name_fa: 'کره', quantity: 15, unit: 'g', density_g_per_ml: null, category: 'dairy', notes_en: null, notes_fa: null, is_optional: 0, allergens: ['milk'] },
      { position: 8, name_en: 'salt', name_fa: 'نمک', quantity: 4, unit: 'g', density_g_per_ml: null, category: 'spices', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 9, name_en: 'black pepper', name_fa: 'فلفل سیاه', quantity: 1, unit: 'g', density_g_per_ml: null, category: 'spices', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 10, name_en: 'red pepper flakes', name_fa: 'فلفل قرمز پرک', quantity: 2, unit: 'g', density_g_per_ml: null, category: 'spices', notes_en: 'to taste', notes_fa: 'به دلخواه', is_optional: 0, allergens: [] },
    ],
    steps: [
      {
        position: 1,
        instruction_en: 'Heat the olive oil in a frying pan and cook the peppers and onion, if using, for 5 minutes until soft.',
        instruction_fa: 'روغن زیتون را در تابه گرم کنید و فلفل‌ها و در صورت تمایل پیاز را ۵ دقیقه تا نرم شدن بپزید.',
        duration_minutes: 5,
        tip_en: null,
        tip_fa: null,
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 2,
        instruction_en: 'Add the tomatoes and water and cook for 5 minutes until the liquid has mostly evaporated and the sauce is thick.',
        instruction_fa: 'گوجه‌ها و آب را اضافه کنید و ۵ دقیقه بپزید تا بیشتر مایع تبخیر شود و سس غلیظ شود.',
        duration_minutes: 5,
        tip_en: 'A thick base keeps the eggs from turning watery.',
        tip_fa: 'مایه غلیظ باعث می‌شود تخم‌مرغ‌ها آبکی نشوند.',
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 3,
        instruction_en: 'Add the butter, pour in the eggs, season with salt, pepper and chilli flakes and stir gently over low heat until just set and creamy.',
        instruction_fa: 'کره را بیفزایید، تخم‌مرغ‌ها را بریزید، با نمک، فلفل سیاه و فلفل قرمز چاشنی کنید و روی حرارت کم آرام هم بزنید تا کمی ببندند و خامه‌ای شوند.',
        duration_minutes: 4,
        tip_en: 'Take the pan off the heat while the eggs are still slightly runny; they keep cooking in the hot pan.',
        tip_fa: 'تابه را وقتی تخم‌مرغ‌ها هنوز کمی شل هستند از روی حرارت بردارید؛ در تابه داغ به پختن ادامه می‌دهند.',
        safety_note_en: 'Eggs should be cooked until both white and yolk are firm, especially for pregnant guests, young children, older adults and anyone with a weakened immune system.',
        safety_note_fa: 'تخم‌مرغ‌ها باید تا سفت شدن کامل سفیده و زرده بپزند، به‌ویژه برای مهمانان باردار، کودکان خردسال، سالمندان و افراد دارای سیستم ایمنی ضعیف.',
      },
      {
        position: 4,
        instruction_en: 'Serve immediately straight from the pan with crusty bread.',
        instruction_fa: 'فوراً و مستقیم از تابه با نان برشته سرو کنید.',
        duration_minutes: 1,
        tip_en: null,
        tip_fa: null,
        safety_note_en: null,
        safety_note_fa: null,
      },
    ],
  },
  {
    slug: 'pide',
    authorEmail: 'chef@cookella.example',
    countryCode: 'TR',
    regionSlug: 'istanbul',
    categorySlug: 'breads',
    difficulty: 'medium',
    name_en: 'Pide (Turkish Boat Flatbread with Cheese)',
    name_fa: 'پیده (نان قایقی ترک با پنیر)',
    summary_en: 'Soft boat-shaped Turkish flatbread filled with melted cheese.',
    summary_fa: 'نان نرم قایقی‌شکل ترک که با پنیر آب‌شده پر می‌شود.',
    description_en: 'A soft enriched dough shaped into an oval boat and baked with a mozzarella filling until the crust is golden and the cheese bubbles.',
    description_fa: 'خمیر نرم و مغذی که به شکل قایق بیضی فرم داده و با پنیر موتزارلا پخته می‌شود تا لبه‌ها طلایی و پنیر حباب بزند.',
    cultural_background_en: 'Pide is a Turkish flatbread baked in wood-fired ovens and sold at pide shops across the country. Each region shapes and tops it differently, from minced meat to cheese and egg.',
    cultural_background_fa: 'پیده نان تختی ترک است که در تنورهای هیزمی پخته و در پیده‌فروشی‌های سراسر کشور فروخته می‌شود. هر منطقه شکل و مواد روی آن را متفاوت می‌چیند، از گوشت چرخ‌کرده تا پنیر و تخم‌مرغ.',
    prep_minutes: 30,
    cook_minutes: 20,
    total_minutes: 50,
    servings: 4,
    nutrition: { calories: 380, protein_g: 15, carbs_g: 50, fat_g: 13 },
    dietary_flags: ['vegetarian'],
    allergens: ['gluten', 'milk', 'egg', 'sesame'],
    source_attribution: 'Cookella editorial team, adapted from classic home cooking.',
    is_premium: 0,
    is_featured: 0,
    is_seasonal: 0,
    season: null,
    popularity_score: 80.9,
    food_rating_avg: 4.5,
    food_rating_count: 14,
    tutorial_rating_avg: 4.2,
    tutorial_rating_count: 8,
    published_at: '2026-03-07T08:00:00.000Z',
    tags: ['traditional', 'vegetarian', 'kid-friendly'],
    ingredients: [
      { position: 1, name_en: 'bread flour', name_fa: 'آرد نان', quantity: 350, unit: 'g', density_g_per_ml: 0.53, category: 'pantry', notes_en: null, notes_fa: null, is_optional: 0, allergens: ['gluten'] },
      { position: 2, name_en: 'water', name_fa: 'آب', quantity: 220, unit: 'ml', density_g_per_ml: 1.0, category: 'other', notes_en: 'lukewarm', notes_fa: 'ولرم', is_optional: 0, allergens: [] },
      { position: 3, name_en: 'whole milk', name_fa: 'شیر کامل', quantity: 60, unit: 'ml', density_g_per_ml: 1.03, category: 'dairy', notes_en: 'lukewarm', notes_fa: 'ولرم', is_optional: 0, allergens: ['milk'] },
      { position: 4, name_en: 'olive oil', name_fa: 'روغن زیتون', quantity: 20, unit: 'ml', density_g_per_ml: 0.91, category: 'pantry', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 5, name_en: 'dry yeast', name_fa: 'خمیرمایه خشک', quantity: 5, unit: 'g', density_g_per_ml: null, category: 'pantry', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 6, name_en: 'sugar', name_fa: 'شکر', quantity: 5, unit: 'g', density_g_per_ml: null, category: 'pantry', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 7, name_en: 'salt', name_fa: 'نمک', quantity: 6, unit: 'g', density_g_per_ml: null, category: 'spices', notes_en: null, notes_fa: null, is_optional: 0, allergens: [] },
      { position: 8, name_en: 'mozzarella', name_fa: 'پنیر موتزارلا', quantity: 150, unit: 'g', density_g_per_ml: null, category: 'dairy', notes_en: 'grated', notes_fa: 'رنده شده', is_optional: 0, allergens: ['milk'] },
      { position: 9, name_en: 'egg yolk', name_fa: 'زرده تخم‌مرغ', quantity: 1, unit: 'count', density_g_per_ml: null, category: 'protein', notes_en: 'for brushing', notes_fa: 'برای چرب کردن', is_optional: 0, allergens: ['egg'] },
      { position: 10, name_en: 'nigella seeds', name_fa: 'دانه سیاه‌دانه', quantity: 5, unit: 'g', density_g_per_ml: null, category: 'spices', notes_en: 'optional', notes_fa: 'اختیاری', is_optional: 1, allergens: [] },
    ],
    steps: [
      {
        position: 1,
        instruction_en: 'Mix the flour, yeast, sugar and salt, then add the warm water, milk and olive oil and knead for 8 minutes until smooth and elastic. Cover and prove for 60 minutes until doubled.',
        instruction_fa: 'آرد، خمیرمایه، شکر و نمک را مخلوط کنید، سپس آب ولرم، شیر و روغن زیتون را بیفزایید و ۸ دقیقه تا صاف و کشسان شدن ورز دهید. بپوشانید و ۶۰ دقیقه تا دو برابر شدن پروخ بدهید.',
        duration_minutes: 70,
        tip_en: 'Lukewarm liquid, not hot, keeps the yeast alive.',
        tip_fa: 'مایع ولرم و نه داغ، خمیرمایه را زنده نگه می‌دارد.',
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 2,
        instruction_en: 'Divide the dough into two, roll each piece into an oval about 30 cm long and press the edges up to form a boat-shaped rim.',
        instruction_fa: 'خمیر را به دو بخش تقسیم کنید، هر تکه را به بیضی‌ای حدود ۳۰ سانتی‌متر پهن کنید و لبه‌ها را بالا ببرید تا حاشیه قایقی شکل بگیرد.',
        duration_minutes: 8,
        tip_en: null,
        tip_fa: null,
        safety_note_en: null,
        safety_note_fa: null,
      },
      {
        position: 3,
        instruction_en: 'Spread the mozzarella along the centre, brush the rim with egg yolk and scatter with nigella seeds, then bake at 220°C for 15 minutes until golden.',
        instruction_fa: 'موتزارلا را در طول مرکز پهن کنید، لبه‌ها را با زرده تخم‌مرغ چرب کنید و دانه سیاه‌دانه بپاشید، سپس در دمای ۲۲۰ درجه سلسیوس ۱۵ دقیقه تا طلایی شدن بپزید.',
        duration_minutes: 16,
        tip_en: 'A preheated baking tray or stone gives the crust a crisp base.',
        tip_fa: 'سینی یا سنگ داغ فر پایه‌ای ترد به نان می‌دهد.',
        safety_note_en: 'The oven and tray are extremely hot; slide the pide in carefully and use oven gloves.',
        safety_note_fa: 'فر و سینی بسیار داغ هستند؛ پیده را با احتیاط داخل بگذارید و از دستکش فر استفاده کنید.',
      },
      {
        position: 4,
        instruction_en: 'Rest for 5 minutes, slice into portions and serve warm.',
        instruction_fa: '۵ دقیقه استراحت دهید، به بخش‌هایی برش بزنید و گرم سرو کنید.',
        duration_minutes: 5,
        tip_en: null,
        tip_fa: null,
        safety_note_en: null,
        safety_note_fa: null,
      },
    ],
  },
];

/* -------------------------------------------------------------------------- */
/* Seed application                                                           */
/* -------------------------------------------------------------------------- */

function requireId(map: Map<string, number>, key: string, entity: string): number {
  const id = map.get(key);
  if (id === undefined) {
    throw new Error(`Seed data references unknown ${entity}: ${key}`);
  }
  return id;
}

/**
 * Applies the deterministic seed catalogue to an already-migrated database.
 * Runs inside the caller's transaction (if any) and performs no schema
 * changes. Returns per-entity inserted/updated/unchanged counts.
 */
export function applySeed(db: DatabaseSync): SeedSummary {
  const recorder = new SeedRecorder();

  /* Taxonomy ------------------------------------------------------------- */
  const countryIds = new Map<string, number>();
  for (const country of COUNTRIES) {
    const result = upsertByCode(db, 'countries', country.code, {
      slug: country.slug,
      name_en: country.name_en,
      name_fa: country.name_fa,
      native_name: country.native_name,
      description_en: country.description_en,
      description_fa: country.description_fa,
      flag_emoji: country.flag_emoji,
      is_active: 1,
      sort_order: country.sort_order,
    });
    recorder.record('countries', result);
    countryIds.set(country.code, result.id!);
  }

  const regionIds = new Map<string, number>();
  for (const region of REGIONS) {
    const countryId = requireId(countryIds, region.countryCode, 'country');
    const result = upsertRow(
      db,
      'regions',
      { country_id: countryId, slug: region.slug },
      {
        name_en: region.name_en,
        name_fa: region.name_fa,
        description_en: region.description_en,
        description_fa: region.description_fa,
        is_active: 1,
        sort_order: region.sort_order,
      },
    );
    recorder.record('regions', result);
    regionIds.set(`${region.countryCode}/${region.slug}`, result.id!);
  }

  const categoryIds = new Map<string, number>();
  for (const category of CATEGORIES) {
    const result = upsertBySlug(db, 'categories', category.slug, {
      name_en: category.name_en,
      name_fa: category.name_fa,
      description_en: category.description_en,
      description_fa: category.description_fa,
      icon: category.icon,
      parent_id: null,
      is_active: 1,
      sort_order: category.sort_order,
    });
    recorder.record('categories', result);
    categoryIds.set(category.slug, result.id!);
  }

  const tagIds = new Map<string, number>();
  for (const tag of TAGS) {
    const result = upsertBySlug(db, 'tags', tag.slug, {
      name_en: tag.name_en,
      name_fa: tag.name_fa,
      kind: tag.kind,
    });
    recorder.record('tags', result);
    tagIds.set(tag.slug, result.id!);
  }

  /* Accounts ------------------------------------------------------------- */
  const userIds = new Map<string, number>();
  for (const user of USERS) {
    const result = upsertByKey(db, 'users', 'email', user.email, {
      display_name: user.display_name,
      role: user.role,
      status: 'active',
      preferred_language: user.preferred_language,
      password_hash: user.password_hash,
      email_verified_at: user.email_verified_at,
    });
    recorder.record('users', result);
    userIds.set(user.email, result.id!);
  }

  /* Plans, prices, entitlements ----------------------------------------- */
  const planIds = new Map<string, number>();
  for (const plan of PLANS) {
    const result = upsertByCode(db, 'plans', plan.code, {
      name_en: plan.name_en,
      name_fa: plan.name_fa,
      description_en: plan.description_en,
      description_fa: plan.description_fa,
      tier: plan.tier,
      features: JSON.stringify(plan.features),
      trial_days: plan.trial_days,
      is_active: 1,
      sort_order: plan.sort_order,
    });
    recorder.record('plans', result);
    planIds.set(plan.code, result.id!);
  }

  for (const price of PLAN_PRICES) {
    const planId = requireId(planIds, price.planCode, 'plan');
    const result = upsertRow(
      db,
      'plan_prices',
      {
        plan_id: planId,
        currency: price.currency,
        interval: price.interval,
        country_code: price.country_code,
      },
      { amount_cents: price.amount_cents, is_active: 1 },
    );
    recorder.record('plan_prices', result);
  }

  for (const plan of PLANS) {
    const planId = requireId(planIds, plan.code, 'plan');
    const entitlements = PLAN_ENTITLEMENTS[plan.code] ?? [];
    for (const entitlement of entitlements) {
      const result = upsertRow(
        db,
        'entitlements',
        { plan_id: planId, feature: entitlement.feature },
        {
          user_id: null,
          is_enabled: entitlement.is_enabled,
          limit_value: entitlement.limit_value,
        },
      );
      recorder.record('entitlements', result);
    }
  }

  /* Coupons -------------------------------------------------------------- */
  for (const coupon of COUPONS) {
    const appliesToPlanId =
      coupon.applies_to_plan_code === null
        ? null
        : requireId(planIds, coupon.applies_to_plan_code, 'plan');
    const createdBy =
      coupon.created_by_email === null
        ? null
        : requireId(userIds, coupon.created_by_email, 'user');
    const result = upsertByCode(db, 'coupons', coupon.code, {
      description: coupon.description,
      discount_type: coupon.discount_type,
      discount_value: coupon.discount_value,
      currency: coupon.currency,
      max_redemptions: coupon.max_redemptions,
      per_user_limit: coupon.per_user_limit,
      min_amount_cents: coupon.min_amount_cents,
      applies_to_plan_id: appliesToPlanId,
      starts_at: coupon.starts_at,
      expires_at: coupon.expires_at,
      is_active: coupon.is_active,
      created_by: createdBy,
    });
    recorder.record('coupons', result);
  }

  /* Configuration -------------------------------------------------------- */
  for (const entry of CONFIG) {
    const result = upsertByKey(db, 'config', 'key', entry.key, {
      value: entry.value,
      value_type: entry.value_type,
      category: entry.category,
      description: entry.description,
      is_public: entry.is_public,
      updated_by: null,
    });
    recorder.record('config', result);
  }

  /* CMS ------------------------------------------------------------------ */
  for (const module of HOMEPAGE_MODULES) {
    const result = upsertByKey(db, 'homepage_modules', 'key', module.key, {
      kind: module.kind,
      title_en: module.title_en,
      title_fa: module.title_fa,
      subtitle_en: module.subtitle_en,
      subtitle_fa: module.subtitle_fa,
      position: module.position,
      is_active: module.is_active,
      config: module.config,
      starts_at: null,
      ends_at: null,
    });
    recorder.record('homepage_modules', result);
  }

  for (const entry of FOOD_SAFETY) {
    const result = upsertBySlug(db, 'food_safety_content', entry.slug, {
      category: entry.category,
      severity: entry.severity,
      title_en: entry.title_en,
      title_fa: entry.title_fa,
      body_en: entry.body_en,
      body_fa: entry.body_fa,
      position: entry.position,
      is_active: 1,
    });
    recorder.record('food_safety_content', result);
  }

  for (const entry of SEO_METADATA) {
    const result = upsertRow(
      db,
      'seo_metadata',
      { entity_type: entry.entity_type, entity_id: entry.entity_id, locale: entry.locale },
      {
        title: entry.title,
        description: entry.description,
        canonical_path: entry.canonical_path,
        keywords: JSON.stringify(entry.keywords),
        og_title: entry.og_title,
        og_description: entry.og_description,
        og_image: entry.og_image,
        noindex: 0,
      },
    );
    recorder.record('seo_metadata', result);
  }

  /* Recipes -------------------------------------------------------------- */
  const translatorId = requireId(userIds, 'translator@cookella.example', 'user');
  const editorId = requireId(userIds, 'editor@cookella.example', 'user');

  for (const recipe of RECIPES) {
    const authorId = requireId(userIds, recipe.authorEmail, 'user');
    const countryId = requireId(countryIds, recipe.countryCode, 'country');
    const categoryId = requireId(categoryIds, recipe.categorySlug, 'category');
    const regionId =
      recipe.regionSlug === null
        ? null
        : requireId(regionIds, `${recipe.countryCode}/${recipe.regionSlug}`, 'region');

    const result = upsertBySlug(db, 'recipes', recipe.slug, {
      author_id: authorId,
      country_id: countryId,
      region_id: regionId,
      category_id: categoryId,
      status: 'published',
      difficulty: recipe.difficulty,
      name_en: recipe.name_en,
      name_fa: recipe.name_fa,
      description_en: recipe.description_en,
      description_fa: recipe.description_fa,
      cultural_background_en: recipe.cultural_background_en,
      cultural_background_fa: recipe.cultural_background_fa,
      prep_minutes: recipe.prep_minutes,
      cook_minutes: recipe.cook_minutes,
      total_minutes: recipe.total_minutes,
      servings: recipe.servings,
      serving_unit: 'servings',
      nutrition: JSON.stringify(recipe.nutrition),
      dietary_flags: JSON.stringify(recipe.dietary_flags),
      allergens: JSON.stringify(recipe.allergens),
      image_url: null,
      source_url: null,
      source_attribution: recipe.source_attribution,
      is_premium: recipe.is_premium,
      is_featured: recipe.is_featured,
      is_seasonal: recipe.is_seasonal,
      season: recipe.season,
      popularity_score: recipe.popularity_score,
      food_rating_avg: recipe.food_rating_avg,
      food_rating_count: recipe.food_rating_count,
      tutorial_rating_avg: recipe.tutorial_rating_avg,
      tutorial_rating_count: recipe.tutorial_rating_count,
      published_at: recipe.published_at,
    });
    recorder.record('recipes', result);
    const recipeId = result.id!;

    const translations: Array<{
      locale: 'en' | 'fa';
      name: string;
      summary: string;
      description: string;
      cultural_background: string;
    }> = [
      {
        locale: 'en',
        name: recipe.name_en,
        summary: recipe.summary_en,
        description: recipe.description_en,
        cultural_background: recipe.cultural_background_en,
      },
      {
        locale: 'fa',
        name: recipe.name_fa,
        summary: recipe.summary_fa,
        description: recipe.description_fa,
        cultural_background: recipe.cultural_background_fa,
      },
    ];
    for (const translation of translations) {
      const translationResult = upsertRow(
        db,
        'recipe_translations',
        { recipe_id: recipeId, locale: translation.locale },
        {
          name: translation.name,
          summary: translation.summary,
          description: translation.description,
          cultural_background: translation.cultural_background,
          status: 'approved',
          translated_by: translatorId,
          reviewed_by: editorId,
          reviewed_at: TRANSLATION_REVIEWED_AT,
        },
      );
      recorder.record('recipe_translations', translationResult);
    }

    for (const ingredient of recipe.ingredients) {
      const ingredientResult = upsertRow(
        db,
        'ingredients',
        { recipe_id: recipeId, position: ingredient.position },
        {
          name_en: ingredient.name_en,
          name_fa: ingredient.name_fa,
          quantity: ingredient.quantity,
          unit: ingredient.unit,
          density_g_per_ml: ingredient.density_g_per_ml,
          category: ingredient.category,
          notes_en: ingredient.notes_en,
          notes_fa: ingredient.notes_fa,
          is_optional: ingredient.is_optional,
          allergens: JSON.stringify(ingredient.allergens),
        },
      );
      recorder.record('ingredients', ingredientResult);
    }

    for (const step of recipe.steps) {
      const stepResult = upsertRow(
        db,
        'steps',
        { recipe_id: recipeId, position: step.position },
        {
          instruction_en: step.instruction_en,
          instruction_fa: step.instruction_fa,
          duration_minutes: step.duration_minutes,
          tip_en: step.tip_en,
          tip_fa: step.tip_fa,
          safety_note_en: step.safety_note_en,
          safety_note_fa: step.safety_note_fa,
          image_url: null,
        },
      );
      recorder.record('steps', stepResult);
    }

    for (const tagSlug of recipe.tags) {
      const tagId = requireId(tagIds, tagSlug, 'tag');
      const tagResult = upsertRow(
        db,
        'recipe_tags',
        { recipe_id: recipeId, tag_id: tagId },
        {},
      );
      recorder.record('recipe_tags', tagResult);
    }
  }

  return recorder.summary();
}

/* -------------------------------------------------------------------------- */
/* Runner                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Opens the database, applies pending migrations and seeds the catalogue.
 *
 * The seed data writes run inside one transaction. In dry-run mode that
 * transaction is rolled back after the summary is computed, leaving existing
 * rows untouched; migrations are still applied so a report can be produced
 * from a brand-new database.
 */
export function runSeed(options: SeedOptions = {}): SeedRunResult {
  const dbPath = options.dbPath ?? process.env.COOKELLA_DB ?? DEFAULT_DB_PATH;
  const dryRun = options.dryRun === true;

  if (dbPath !== ':memory:') {
    mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA busy_timeout = 5000');

    const migrationOptions: { migrationsDir?: string; now?: () => Date } = {};
    if (options.migrationsDir !== undefined) {
      migrationOptions.migrationsDir = options.migrationsDir;
    }
    if (options.now !== undefined) migrationOptions.now = options.now;
    const migrationResult = runMigrations(db, migrationOptions);

    let summary: SeedSummary;
    db.exec('BEGIN IMMEDIATE');
    try {
      summary = applySeed(db);
      db.exec(dryRun ? 'ROLLBACK' : 'COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // The transaction may already be closed by SQLite.
      }
      throw error;
    }

    return {
      database: dbPath,
      dryRun,
      migrations: {
        applied: migrationResult.applied.map((row) => row.filename),
        skipped: migrationResult.skipped,
      },
      seed: summary,
      entities: summary.entities,
      totals: summary.totals,
    };
  } finally {
    db.close();
  }
}

/* -------------------------------------------------------------------------- */
/* CLI                                                                        */
/* -------------------------------------------------------------------------- */

export interface SeedCliOptions {
  dbPath?: string;
  dryRun: boolean;
}

/** Parses seed CLI arguments. Throws on unknown or incomplete options. */
export function parseSeedArgs(argv: readonly string[]): SeedCliOptions {
  const parsed: SeedCliOptions = { dryRun: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === '--dry-run') {
      parsed.dryRun = true;
    } else if (arg === '--db') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error('Missing value for --db. Usage: seed [--db <path>] [--dry-run]');
      }
      parsed.dbPath = value;
      index += 1;
    } else if (arg.startsWith('--db=')) {
      const value = arg.slice('--db='.length);
      if (value.length === 0) {
        throw new Error('Missing value for --db. Usage: seed [--db <path>] [--dry-run]');
      }
      parsed.dbPath = value;
    } else {
      throw new Error(`Unknown argument: ${arg}. Usage: seed [--db <path>] [--dry-run]`);
    }
  }
  return parsed;
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

/** Runs the seed CLI and returns the process exit code. */
export function main(argv: readonly string[]): number {
  let options: SeedCliOptions;
  try {
    options = parseSeedArgs(argv);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  }

  try {
    const runOptions: SeedOptions =
      options.dbPath === undefined
        ? { dryRun: options.dryRun }
        : { dryRun: options.dryRun, dbPath: options.dbPath };
    const result = runSeed(runOptions);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(
      `seed failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
}

if (isMainModule()) {
  process.exitCode = main(process.argv.slice(2));
}
